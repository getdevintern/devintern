/**
 * Include-list `kinds` filters, `kinds` combined with `exclude_kinds`, and
 * `pr_opened` delivery, driven through the real built `devintern worker`.
 *
 * `worker-notification-filters.test.ts` proves `exclude_kinds` and
 * `min_severity`. Here the same two notifications (a failed ad-hoc task gives
 * `retries_exhausted`, high; the fake agent's `E2EDELEGATEFOLLOWUP` marker
 * gives `work_spawned`, normal) go through channels that list kinds:
 *
 * - include-list: Slack takes only `work_spawned`, the webhook only
 *   `retries_exhausted`;
 * - include plus exclude: both channels list both kinds and each excludes a
 *   different one. `kindAllowed` in `delivery/policy.ts` applies the
 *   include-list first and the exclude-list second, so the exclusion wins.
 *
 * The third test opens real MRs on the offline GitLab forge
 * (`helpers/tracker-forge-pr.ts`) from ad-hoc tasks, so the agent PR registry
 * records them and emits `pr_opened` (normal severity, grouped per repo per
 * day). A second MR the same day joins the first row (count 2) and is held by
 * the default 60-minute per-group rate limit, so no second message is sent.
 *
 * A channel only delivers notifications created after its first tick, so the
 * tasks under test are enqueued after that tick. Every server is a loopback
 * fake owned by the test, and a refusing recording proxy proves nothing else
 * was contacted.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readQueueRows } from "../../helpers/dashboard";
import { FAKE_GITLAB_PROJECT_PATH } from "../../helpers/fake-gitlab-forge";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { NotificationReceiverFixture } from "../../helpers/notification-receiver";
import type { NotificationRequestRecord } from "../../helpers/notification-receiver";
import {
  FAST_TICK_BUN_ARGS,
  HOOK_PATH,
  containsSecret,
  deliveryRows,
  describeRequests,
  expectedSignature,
  lastDeliveryTickAt,
  notificationCredentials,
  notificationRows,
  notificationsToml,
  redactSecrets,
  writeNotificationEnv,
} from "../../helpers/notification-delivery";
import type {
  NotificationCredentials,
  NotificationRow,
  WebhookPayload,
} from "../../helpers/notification-delivery";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  agentPrs,
  releaseAll,
  startForgeRemote,
  tokenResidue,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Alphanumeric so Markdown escaping cannot hide it from the fake agent. */
const FAIL_MARKER = "E2ENOTIFYKINDSFAIL";
const GREETING = "Change the greeting to Hello, world! and run bun test.";

interface Harness {
  worker: WorkerFixture;
  receiver: NotificationReceiverFixture;
  proxy: RecordingProxy;
  credentials: NotificationCredentials;
  /** Redacted queue, receiver, and worker state for failure messages. */
  diagnostics: () => string;
  /** Delivery status of one notification on one channel. */
  status: (channel: string, id: number) => string | undefined;
}

/**
 * Start a proxy, a receiver, and a prepared worker with the given channel
 * filters, run `beforeStart` (forge wiring), then `body`; release everything.
 */
async function withNotifyWorker(
  options: {
    rootPrefix: string;
    slack: string[];
    webhook: string[];
    beforeStart?: (worker: WorkerFixture) => Promise<() => void>;
  },
  body: (harness: Harness) => Promise<void>,
): Promise<void> {
  const credentials = notificationCredentials();
  const secrets = [...credentials.secrets];
  let proxy: RecordingProxy | undefined;
  let receiver: NotificationReceiverFixture | undefined;
  let worker: WorkerFixture | undefined;
  let stopExtra: (() => void) | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    receiver = NotificationReceiverFixture.start();
    worker = new WorkerFixture({
      rootPrefix: options.rootPrefix,
      daemonBunArgs: FAST_TICK_BUN_ARGS,
      env: {
        E2E_FAIL_PROMPT_MARKER: FAIL_MARKER,
        E2E_DEVINTERN_CLI: cliPath,
        E2E_DELEGATE_REPO: "fixture",
        ...proxyEnvironment(proxy.url),
      },
      workspaceTomlExtra: notificationsToml({ slack: options.slack, webhook: options.webhook }),
    });
    const w = worker;
    const r = receiver;
    await w.prepare();
    writeNotificationEnv(w.workspaceDir, r, credentials);
    if (options.beforeStart) stopExtra = await options.beforeStart(w);
    await body({
      worker: w,
      receiver: r,
      proxy,
      credentials,
      diagnostics: () =>
        redactSecrets(
          [
            `notifications: ${JSON.stringify(notificationRows(w.dbPath))}`,
            `deliveries: ${JSON.stringify(deliveryRows(w.dbPath))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `receiver: ${describeRequests(r.requests)}`,
            w.tail(),
          ].join("\n"),
          credentials,
        ),
      status: (channel, id) =>
        deliveryRows(w.dbPath).find((row) => row.channel === channel && row.notification_id === id)
          ?.status,
    });
  } catch (error) {
    failure = error;
  }
  const outcome = await releaseAll(
    [
      ["worker fixture", () => worker?.dispose()],
      ["extra fixture", () => stopExtra?.()],
      ["notification receiver", () => receiver?.dispose()],
      ["recording proxy", () => proxy?.close()],
    ],
    failure,
    secrets,
  );
  if (outcome) throw outcome;
}

/** Start the worker on a warm-up task and return the first delivery tick time. */
async function startAndFirstTick(
  h: Harness,
  warmup: { title: string; body: string; status: "done" | "failed" },
): Promise<number> {
  const w = h.worker;
  const task = await w.addTask({ title: warmup.title, body: warmup.body });
  w.start();
  await w.waitForReady();
  await w.waitForOutput(/Notification delivery: slack, webhook/, 30_000, "delivery start");
  expect((await w.waitForSettled(task.id, 60_000)).task.status, h.diagnostics()).toBe(
    warmup.status,
  );
  return w.waitFor("the first delivery tick", () => lastDeliveryTickAt(w.dbPath), 60_000);
}

/** Wait for a delivery tick that started after now, then let it finish. */
async function waitForLaterTick(w: WorkerFixture): Promise<void> {
  const after = Date.now();
  await w.waitFor(
    "a delivery tick after the last handled notification",
    () => ((lastDeliveryTickAt(w.dbPath) ?? 0) > after ? true : undefined),
    60_000,
  );
  await Bun.sleep(1_000);
}

/**
 * Raise `retries_exhausted` (failed task) and `work_spawned` (delegated
 * follow-up) after the first tick, and wait until both channels recorded both.
 */
async function raiseExhaustedAndSpawned(
  h: Harness,
): Promise<{ exhausted: NotificationRow; spawned: NotificationRow }> {
  const w = h.worker;
  const firstTick = await startAndFirstTick(h, {
    title: "Change the greeting",
    body: GREETING,
    status: "done",
  });
  const failing = await w.addTask({
    title: "Break the greeting",
    body: `Change the greeting. ${FAIL_MARKER}`,
  });
  const failed = await w.waitForSettled(failing.id, 60_000);
  expect(failed.task.status, h.diagnostics()).toBe("failed");
  const failedRunId = failed.runs.at(-1)!.id;

  const delegating = await w.addTask({
    title: "Delegate a follow-up",
    body: `${GREETING} E2EDELEGATEFOLLOWUP`,
  });
  const delegated = await w.waitForSettled(delegating.id, 60_000);
  expect(delegated.task.status, h.diagnostics()).toBe("done");
  const parentRunId = delegated.runs.at(-1)!.id;
  await w.waitFor(
    "the delegated follow-up to settle",
    () =>
      readQueueRows<{ status: string }>(
        w.dbPath,
        "injected_tasks",
        `SELECT status FROM injected_tasks WHERE parent_run_id = ${parentRunId}`,
      ).find((row) => row.status === "done" || row.status === "failed"),
    90_000,
  );

  const exhausted = await w.waitFor(
    "the retries_exhausted notification",
    () => notificationRows(w.dbPath).find((row) => row.run_id === failedRunId),
    15_000,
  );
  expect(exhausted, h.diagnostics()).toMatchObject({ kind: "retries_exhausted", severity: "high" });
  const spawned = await w.waitFor(
    "the work_spawned notification",
    () => notificationRows(w.dbPath).find((row) => row.kind === "work_spawned"),
    15_000,
  );
  expect(spawned, h.diagnostics()).toMatchObject({ severity: "normal", run_id: parentRunId });
  expect(Math.min(exhausted.updated_at, spawned.updated_at)).toBeGreaterThan(firstTick);

  await w.waitFor(
    "both channels to handle both notifications",
    () =>
      deliveryRows(w.dbPath).filter((row) =>
        [exhausted.id, spawned.id].includes(row.notification_id),
      ).length === 4
        ? true
        : undefined,
    90_000,
  );
  await waitForLaterTick(w);
  return { exhausted, spawned };
}

/** Parsed body of each request, after checking it carries no credential. */
function bodies(h: Harness, requests: NotificationRequestRecord[]): string[] {
  for (const request of requests) {
    expect(containsSecret(request.body, h.credentials.secrets)).toBe(false);
  }
  return requests.map((request) => request.body);
}

/** Webhook payloads, each with its signature verified. */
function signedPayloads(
  h: Harness,
): Array<WebhookPayload & { notification: { links?: Array<{ url?: string }> } }> {
  const hooks = h.receiver.requestsTo(HOOK_PATH);
  for (const hook of hooks) {
    expect(
      hook.headers["x-devintern-signature"] ===
        expectedSignature(h.credentials.signingSecret, hook.body),
    ).toBe(true);
  }
  return bodies(h, hooks).map((body) => JSON.parse(body));
}

/** No credential in the worker log, and nothing reached the proxy. */
function expectNoLeakNoEgress(h: Harness): void {
  expect(containsSecret(h.worker.logs, h.credentials.secrets)).toBe(false);
  expect(h.worker.logs.includes(h.receiver.url)).toBe(false);
  expect(h.proxy.requests(), "no request may reach the proxy").toEqual([]);
}

cliTest(
  "an include-list kinds channel delivers only the listed kinds",
  () =>
    withNotifyWorker(
      {
        rootPrefix: "devintern-e2e-notify-kinds-",
        slack: ['kinds = ["work_spawned"]', 'min_severity = "normal"'],
        webhook: ['kinds = ["retries_exhausted"]'],
      },
      async (h) => {
        const { exhausted, spawned } = await raiseExhaustedAndSpawned(h);
        const slack = h.receiver.requestsTo(h.credentials.slackPath);
        expect(slack, h.diagnostics()).toHaveLength(1);
        expect(bodies(h, slack)[0], h.diagnostics()).toContain(spawned.title);
        expect(h.status("slack", spawned.id), h.diagnostics()).toBe("sent");
        expect(h.status("slack", exhausted.id), h.diagnostics()).toBe("skipped");

        const payloads = signedPayloads(h);
        expect(payloads, h.diagnostics()).toHaveLength(1);
        expect(payloads[0], h.diagnostics()).toMatchObject({
          event: "created",
          notification: { id: exhausted.id, kind: "retries_exhausted", severity: "high" },
        });
        expect(h.status("webhook", exhausted.id), h.diagnostics()).toBe("sent");
        expect(h.status("webhook", spawned.id), h.diagnostics()).toBe("skipped");
        expect(h.receiver.requests, h.diagnostics()).toHaveLength(2);
        expectNoLeakNoEgress(h);
      },
    ),
  240_000,
);

cliTest(
  "exclude_kinds wins over kinds on the same channel",
  () =>
    withNotifyWorker(
      {
        rootPrefix: "devintern-e2e-notify-kinds-excl-",
        slack: [
          'kinds = ["retries_exhausted", "work_spawned"]',
          'exclude_kinds = ["work_spawned"]',
          'min_severity = "normal"',
        ],
        webhook: [
          'kinds = ["retries_exhausted", "work_spawned"]',
          'exclude_kinds = ["retries_exhausted"]',
          'min_severity = "normal"',
        ],
      },
      async (h) => {
        // Config load accepts the combination: the worker starts and delivers.
        const { exhausted, spawned } = await raiseExhaustedAndSpawned(h);
        const slack = h.receiver.requestsTo(h.credentials.slackPath);
        expect(slack, h.diagnostics()).toHaveLength(1);
        expect(bodies(h, slack)[0], h.diagnostics()).toContain(exhausted.title);
        expect(h.status("slack", exhausted.id), h.diagnostics()).toBe("sent");
        expect(h.status("slack", spawned.id), h.diagnostics()).toBe("skipped");

        const payloads = signedPayloads(h);
        expect(payloads, h.diagnostics()).toHaveLength(1);
        expect(payloads[0], h.diagnostics()).toMatchObject({
          event: "created",
          notification: { id: spawned.id, kind: "work_spawned", severity: "normal" },
        });
        expect(h.status("webhook", spawned.id), h.diagnostics()).toBe("sent");
        expect(h.status("webhook", exhausted.id), h.diagnostics()).toBe("skipped");
        expect(h.receiver.requests, h.diagnostics()).toHaveLength(2);
        expectNoLeakNoEgress(h);
      },
    ),
  240_000,
);

cliTest(
  "pr_opened is delivered once per repo per day after a real MR opens",
  async () => {
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for the forge fixture");
    const forgeToken = randomToken("E2EGITLAB");
    let forge: FakeGitlabForge | undefined;
    await withNotifyWorker(
      {
        rootPrefix: "devintern-e2e-notify-pr-opened-",
        slack: ['kinds = ["pr_opened"]', 'min_severity = "normal"'],
        webhook: ['kinds = ["pr_opened"]', 'min_severity = "normal"'],
        beforeStart: async (w) => {
          forge = await startForgeRemote(w, {
            gitBin,
            // Only the CI routes read it; MRs are created from any branch.
            sourceBranch: "feature/unused",
            token: forgeToken,
          });
          const f = forge;
          return () => f.stop();
        },
      },
      async (h) => {
        const w = h.worker;
        const f = forge!;
        const detail = () =>
          [
            h.diagnostics(),
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => mr.webUrl))}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
          ].join("\n");
        // The warm-up fails, so it opens no MR; its retries_exhausted is
        // outside both channels' kinds.
        await startAndFirstTick(h, {
          title: "Break the greeting",
          body: `Change the greeting. ${FAIL_MARKER}`,
          status: "failed",
        });
        expect(f.mergeRequests, detail()).toHaveLength(0);

        const first = await w.addTask({ title: "Expand the greeting", body: GREETING });
        expect((await w.waitForSettled(first.id, 90_000)).task.status, detail()).toBe("done");
        expect(f.mergeRequests, detail()).toHaveLength(1);
        const mr = f.mergeRequests[0]!;
        expect(mr.sourceBranch, detail()).toBe(`feature/${first.task_key}`);
        const opened = await w.waitFor(
          "the pr_opened notification",
          () => notificationRows(w.dbPath).find((row) => row.kind === "pr_opened"),
          15_000,
        );
        expect(opened, detail()).toMatchObject({
          severity: "normal",
          repo: FAKE_GITLAB_PROJECT_PATH,
          title: `Opened ${FAKE_GITLAB_PROJECT_PATH}#1`,
          count: 1,
        });
        expect(opened.group_key, detail()).toStartWith(`pr_opened:${FAKE_GITLAB_PROJECT_PATH}:`);
        await w.waitFor(
          "both channels to send pr_opened",
          () =>
            h.status("slack", opened.id) === "sent" && h.status("webhook", opened.id) === "sent"
              ? true
              : undefined,
          60_000,
        );

        const payloads = signedPayloads(h);
        expect(payloads, detail()).toHaveLength(1);
        expect(payloads[0], detail()).toMatchObject({
          event: "created",
          notification: {
            id: opened.id,
            kind: "pr_opened",
            severity: "normal",
            repo: FAKE_GITLAB_PROJECT_PATH,
            groupKey: opened.group_key,
            count: 1,
          },
        });
        expect(
          payloads[0]!.notification.links?.map((link) => link.url),
          detail(),
        ).toContain(mr.webUrl);
        const slack = bodies(h, h.receiver.requestsTo(h.credentials.slackPath));
        expect(slack, detail()).toHaveLength(1);
        // Slack text carries the title, repo, and a dashboard link; the MR URL
        // travels only in the webhook's `links` (see the coverage notes).
        expect(slack[0], detail()).toContain(`*Opened ${FAKE_GITLAB_PROJECT_PATH}#1*`);
        expect(slack[0], detail()).toContain(`repo ${FAKE_GITLAB_PROJECT_PATH}`);

        // A second MR the same day joins the group; the rate limit holds it.
        const second = await w.addTask({ title: "Rename the greeting", body: GREETING });
        expect((await w.waitForSettled(second.id, 90_000)).task.status, detail()).toBe("done");
        expect(f.mergeRequests, detail()).toHaveLength(2);
        await w.waitFor(
          "the second PR to join the group",
          () =>
            notificationRows(w.dbPath).find((row) => row.id === opened.id)?.count === 2
              ? true
              : undefined,
          15_000,
        );
        await waitForLaterTick(w);
        await waitForLaterTick(w);
        const rows = notificationRows(w.dbPath).filter((row) => row.kind === "pr_opened");
        expect(rows, detail()).toHaveLength(1);
        expect(rows[0], detail()).toMatchObject({
          id: opened.id,
          count: 2,
          title: expect.stringMatching(
            new RegExp(`^Opened 2 PRs in ${FAKE_GITLAB_PROJECT_PATH} on [A-Z][a-z]{2} \\d{1,2}$`),
          ),
        });
        expect(
          agentPrs(w.dbPath).map((pr) => pr.web_url),
          detail(),
        ).toEqual(f.mergeRequests.map((entry) => entry.webUrl));
        expect(h.receiver.requests, detail()).toHaveLength(2);
        for (const channel of ["slack", "webhook"]) {
          expect(
            deliveryRows(w.dbPath).find(
              (row) => row.channel === channel && row.notification_id === opened.id,
            ),
            detail(),
          ).toMatchObject({ status: "sent", delivered_count: 1 });
        }

        expect(f.unexpected, detail()).toEqual([]);
        expect(f.authFailures, detail()).toEqual([]);
        const posted = f.mergeRequests.flatMap((entry) => [entry.title, entry.description]);
        expect(tokenResidue(w, [forgeToken], posted), "forge token residue").toEqual([]);
        expectNoLeakNoEgress(h);
      },
    );
  },
  // prepare + failing warm-up + first tick + two PR runs + two confirming ticks.
  300_000,
);
