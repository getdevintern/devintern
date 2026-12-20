/**
 * Sentry source health from a real `devintern worker`
 * (`packages/code/src/lib/acquirers/error-monitor.ts`,
 * `automation/state.ts` `recordSourceStatus`, and
 * `notifications/event-rules.ts` `notifySourceHealth`).
 *
 * A failed issue-list read is classified `auth-failed` (401/403),
 * `unreadable` (5xx after the client's in-poll retries), or `rate-limited`
 * (429). The dashboard shows the status, an unhealthy source raises one
 * high-severity `source_unhealthy` notification on the transition only
 * (auth at once, unreadable at the third poll in a row, rate limits never),
 * and the next `ok` read resolves it. A `Retry-After` window is honored and
 * survives a worker restart.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  MIN_OCCURRENCES,
  SOURCE_GROUP_KEY,
  SOURCE_ID,
  errorMonitorRuns,
  expectCleanTrail,
  expectSignedHookMessage,
  hookRequests,
  getJson,
  sourceNotifications,
  sourceStatusRow,
  sourceView,
  startWorker,
  waitForAsync,
  waitForDeliveryTickAfter,
  withSourceHealthHarness,
} from "../../helpers/sentry-source-health";
import type {
  NotificationView,
  SourceHealthHarness,
  SourceView,
} from "../../helpers/sentry-source-health";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Issue-list requests per unreadable poll: one try plus the client's two 5xx retries. */
const REQUESTS_PER_UNREADABLE_POLL = 3;
/** Long enough to restart the worker inside it, short enough to wait out. */
const RETRY_AFTER_SECONDS = 20;

async function waitForStatus(
  harness: SourceHealthHarness,
  status: string,
  minFailures = 0,
): Promise<SourceView> {
  return waitForAsync(harness, `source status ${status}`, async () => {
    const view = await sourceView(harness);
    return view?.status === status && view.consecutiveFailures >= minFailures ? view : undefined;
  });
}

async function waitForOneOpenNotification(harness: SourceHealthHarness): Promise<NotificationView> {
  return waitForAsync(harness, "the source_unhealthy notification", async () => {
    const rows = await sourceNotifications(harness);
    return rows.length === 1 && rows[0]!.resolvedAt === undefined ? rows[0] : undefined;
  });
}

/** Assert a resolve message and a resolved row after the source reads ok again. */
async function expectRecoveryResolves(
  harness: SourceHealthHarness,
  notification: NotificationView,
): Promise<void> {
  const ok = await waitForStatus(harness, "ok");
  expect(ok.consecutiveFailures, harness.diagnostics()).toBe(0);
  expect(ok.message, harness.diagnostics()).toBeNull();
  expect(ok.retryAfterAt, harness.diagnostics()).toBeNull();
  const resolved = await waitForAsync(harness, "the notification to resolve", async () => {
    const rows = await sourceNotifications(harness);
    return rows.length === 1 && rows[0]!.resolvedAt !== undefined ? rows[0] : undefined;
  });
  expect(resolved.id).toBe(notification.id);
  await waitForAsync(
    harness,
    "the resolve message on the webhook",
    () => (hookRequests(harness).length >= 2 ? true : undefined),
    20_000,
  );
  const payload = expectSignedHookMessage(
    harness,
    hookRequests(harness)[1]!,
    "resolved",
    notification,
  );
  expect((payload.notification as { resolvedAt?: number }).resolvedAt).toBe(resolved.resolvedAt!);
  // A later tick does not resend either message.
  await waitForDeliveryTickAfter(harness, hookRequests(harness)[1]!.at);
  expect(hookRequests(harness), harness.diagnostics()).toHaveLength(2);
}

// 401 is a revoked token; 403 is a token without the needed scopes (the most
// common real misconfiguration). Both classify the same way.
for (const rejection of [401, 403] as const) {
  cliTest(
    `a token rejected with ${rejection} is auth-failed, raises one source_unhealthy notification, and resolves on recovery`,
    async () => {
      await withSourceHealthHarness(`devintern-e2e-sentry-auth-failed-${rejection}-`, async (h) => {
        const { sentry, worker, diagnostics } = h;
        // The token is right, but Sentry now rejects it (revoked). The issue
        // becomes eligible at the same moment, so any read that got through
        // would start a run.
        sentry.setIssueListFailure({ status: rejection });
        sentry.setIssueCount(sentry.issueId, MIN_OCCURRENCES + 7);

        const failed = await waitForStatus(h, "auth-failed", 1);
        expect(failed.message, diagnostics()).toBe(
          `Sentry rejected the auth token (HTTP ${rejection})`,
        );
        expect(failed.lastSuccessAt, diagnostics()).not.toBeNull();
        const worker1 = await getJson<{ sources: SourceView[] }>(h, "/api/worker");
        expect(
          worker1.sources.find((source) => source.sourceId === SOURCE_ID)?.status,
          diagnostics(),
        ).toBe("auth-failed");

        const notification = await waitForOneOpenNotification(h);
        expect(notification, diagnostics()).toMatchObject({
          kind: "source_unhealthy",
          severity: "high",
          groupKey: SOURCE_GROUP_KEY,
          subject: `source:sentry:${SOURCE_ID}`,
          title: `sentry source ${SOURCE_ID}: authentication failed`,
          body: `Sentry rejected the auth token (HTTP ${rejection})`,
          count: 1,
        });
        await waitForAsync(
          h,
          "the created message on the webhook",
          () => (hookRequests(h).length >= 1 ? true : undefined),
          20_000,
        );
        expectSignedHookMessage(h, hookRequests(h)[0]!, "created", notification);

        // More failed polls (one request each: auth is not retried in a poll)
        // and a later delivery tick add nothing: transition only.
        await waitForStatus(h, "auth-failed", failed.consecutiveFailures + 3);
        await waitForDeliveryTickAfter(h, Date.now());
        const rows = await sourceNotifications(h);
        expect(
          rows.map((row) => [row.id, row.count, row.resolvedAt]),
          diagnostics(),
        ).toEqual([[notification.id, 1, undefined]]);
        expect(hookRequests(h), diagnostics()).toHaveLength(1);
        expect(errorMonitorRuns(worker), diagnostics()).toEqual([]);
        const rejected = sentry.issueListRequests.filter((request) => request.status === rejection);
        expect(rejected.length, diagnostics()).toBeGreaterThanOrEqual(4);

        // Sentry accepts the token again: the source recovers, the notification
        // resolves with one resolve message, and the issue that became eligible
        // during the outage is actioned exactly once.
        sentry.setIssueListFailure(undefined);
        await expectRecoveryResolves(h, notification);
        const run = await worker.waitFor(
          "the error-monitor run to finish",
          () => errorMonitorRuns(worker).find((record) => record.status !== "in_progress"),
          60_000,
        );
        expect(run.status, diagnostics()).toBe("succeeded");
        const readsAfterRun = sentry.issueReadCount;
        await worker.waitFor(
          "two more successful polls",
          () => (sentry.issueReadCount >= readsAfterRun + 2 ? true : undefined),
          15_000,
        );
        expect(errorMonitorRuns(worker), diagnostics()).toHaveLength(1);
        expect(worker.logs, diagnostics()).toContain(
          "source is readable again (was auth-failed); polling resumed.",
        );

        await expectCleanTrail(h);
      });
    },
    120_000,
  );
}

cliTest(
  "unreadable reads notify only at the third poll in a row, once per transition",
  async () => {
    await withSourceHealthHarness("devintern-e2e-sentry-unreadable-", async (h) => {
      const { sentry, worker, diagnostics } = h;
      sentry.setIssueListFailure({ status: 503 });
      const unreadableRequests = () =>
        sentry.issueListRequests.filter((request) => request.status === 503).length;

      // Each poll retries a 5xx twice before it records one unreadable read.
      // A poll takes over a second of backoff, so 100 ms sampling sees every
      // streak value.
      for (const streak of [1, 2]) {
        const row = await worker.waitFor(
          `unreadable streak ${streak}`,
          () => {
            const current = sourceStatusRow(worker);
            return current && current.unreadable_streak >= streak ? current : undefined;
          },
          15_000,
        );
        expect(row.unreadable_streak, diagnostics()).toBe(streak);
        expect(row.status, diagnostics()).toBe("unreadable");
        expect(row.consecutive_failures, diagnostics()).toBe(streak);
        const requests = unreadableRequests();
        expect(requests, diagnostics()).toBeGreaterThanOrEqual(
          REQUESTS_PER_UNREADABLE_POLL * streak,
        );
        expect(requests, diagnostics()).toBeLessThanOrEqual(
          REQUESTS_PER_UNREADABLE_POLL * (streak + 1),
        );
        const view = await sourceView(h);
        expect(view?.status, diagnostics()).toBe("unreadable");
        expect(view?.message ?? "", diagnostics()).toContain("Sentry API error (HTTP 503)");
        expect(await sourceNotifications(h), diagnostics()).toEqual([]);
      }

      const notification = await waitForOneOpenNotification(h);
      const third = sourceStatusRow(worker);
      expect(third?.unreadable_streak, diagnostics()).toBe(3);
      expect(notification, diagnostics()).toMatchObject({
        kind: "source_unhealthy",
        severity: "high",
        groupKey: SOURCE_GROUP_KEY,
        title: `sentry source ${SOURCE_ID}: cannot be read`,
        count: 1,
      });
      expect(notification.body ?? "", diagnostics()).toContain("Sentry API error (HTTP 503)");
      await waitForAsync(
        h,
        "the created message on the webhook",
        () => (hookRequests(h).length >= 1 ? true : undefined),
        20_000,
      );
      expectSignedHookMessage(h, hookRequests(h)[0]!, "created", notification);

      // Polls four and five, and a later delivery tick, add nothing.
      await worker.waitFor(
        "unreadable streak 5",
        () => ((sourceStatusRow(worker)?.unreadable_streak ?? 0) >= 5 ? true : undefined),
        20_000,
      );
      await waitForDeliveryTickAfter(h, Date.now());
      const rows = await sourceNotifications(h);
      expect(
        rows.map((row) => [row.id, row.count, row.resolvedAt]),
        diagnostics(),
      ).toEqual([[notification.id, 1, undefined]]);
      expect(hookRequests(h), diagnostics()).toHaveLength(1);

      sentry.setIssueListFailure(undefined);
      await expectRecoveryResolves(h, notification);
      expect(sourceStatusRow(worker)?.unreadable_streak, diagnostics()).toBe(0);
      // The seeded issue stays below `min_occurrences`; nothing runs.
      expect(errorMonitorRuns(worker), diagnostics()).toEqual([]);

      await expectCleanTrail(h);
    });
  },
  120_000,
);

cliTest(
  "a 429 Retry-After is rate-limited, never notifies, and the wait survives a restart",
  async () => {
    await withSourceHealthHarness("devintern-e2e-sentry-rate-limited-", async (h) => {
      const { sentry, worker, diagnostics } = h;
      const requestsBefore = sentry.issueListRequests.length;
      sentry.setIssueListFailure({ status: 429, retryAfterSeconds: RETRY_AFTER_SECONDS });
      const limited = await worker.waitFor(
        "the 429 answer",
        () => sentry.issueListRequests.slice(requestsBefore).find((r) => r.status === 429),
        15_000,
      );
      // Sentry would answer normally from here on: only the honored window
      // keeps the worker from reading.
      sentry.setIssueListFailure(undefined);

      const view = await waitForStatus(h, "rate-limited", 1);
      expect(view.retryAfterAt, diagnostics()).toBe(view.checkedAt + RETRY_AFTER_SECONDS * 1000);
      expect(Math.abs(view.checkedAt - limited.receivedAt), diagnostics()).toBeLessThan(2_000);
      expect(view.message ?? "", diagnostics()).toContain(
        "Sentry rate-limited the request (HTTP 429)",
      );
      const retryAfterAt = view.retryAfterAt!;
      expect(sourceStatusRow(worker)?.retry_after_at, diagnostics()).toBe(retryAfterAt);
      // A 429 is never retried inside the poll.
      expect(
        sentry.issueListRequests.slice(requestsBefore).map((r) => r.status),
        diagnostics(),
      ).toEqual([429]);
      await worker.waitForOutput(/rate-limited; skipping reads until/, 10_000, "window skip log");

      // Restart inside the window. The new process restores the persisted
      // `retry_after_at` and makes no read before it.
      const firstLogs = worker.logs;
      await worker.stop();
      await startWorker(h);
      await worker.waitForOutput(
        /rate-limited; skipping reads until/,
        10_000,
        "window skip log after restart",
      );
      expect(Date.now(), "restart finished inside the window").toBeLessThan(retryAfterAt);
      expect(
        sentry.issueListRequests.slice(requestsBefore).map((r) => r.status),
        diagnostics(),
      ).toEqual([429]);

      const resumed = await worker.waitFor(
        "the first read after the window",
        () => sentry.issueListRequests.slice(requestsBefore + 1)[0],
        retryAfterAt - Date.now() + 15_000,
      );
      expect(resumed.status, diagnostics()).toBe(200);
      expect(resumed.receivedAt, diagnostics()).toBeGreaterThanOrEqual(retryAfterAt);
      const ok = await waitForStatus(h, "ok");
      expect(ok.retryAfterAt, diagnostics()).toBeNull();

      // Rate limits never notify, on any channel.
      await waitForDeliveryTickAfter(h, Date.now());
      expect(await sourceNotifications(h), diagnostics()).toEqual([]);
      expect(h.receiver.requests, diagnostics()).toEqual([]);

      // An absurd Retry-After is clamped to the cap: max(10 polls, 1 hour).
      sentry.setIssueListFailure({ status: 429, retryAfterSeconds: 10 * 24 * 3600 });
      await worker.waitForOutput(
        /clamping the retry window to 3600s/,
        15_000,
        "the retry-window clamp",
      );
      const clamped = await waitForAsync(h, "the clamped window", async () => {
        const current = await sourceView(h);
        return current?.status === "rate-limited" ? current : undefined;
      });
      expect(clamped.retryAfterAt! - clamped.checkedAt, diagnostics()).toBe(3600 * 1000);

      await expectCleanTrail(h, [firstLogs]);
    });
  },
  120_000,
);
