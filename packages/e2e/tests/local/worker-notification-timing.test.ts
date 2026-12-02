/**
 * Time-based notification delivery through the real built `devintern worker`:
 * the daily digest (`digest_time`) combined with kind filters, and the release
 * of a repeat held by `rate_limit_minutes` once the window ends.
 *
 * Digest: `[notifications] timezone` is a fixed-offset `Etc/GMT±N` zone picked
 * so the local time is near noon (far from midnight), and `digest_time` is the
 * first whole local minute at least {@link DIGEST_LEAD_MS} after the worker is
 * configured, so the first delivery tick opens the digest window before
 * `digest_time` and the digest goes out the same day. Nothing depends on the
 * machine's TZ. Notifications come from three sources: a failed task
 * (`retries_exhausted`, high), a delegated follow-up (`work_spawned`, normal),
 * and MRs opened on the offline GitLab forge (`pr_opened`, normal). The
 * webhook excludes `pr_opened`; Slack lists only `pr_opened`. So the webhook
 * sends `retries_exhausted` at once and puts only `work_spawned` in its digest;
 * Slack sends nothing immediately and puts only `pr_opened` in its digest.
 *
 * Rate limit: with `rate_limit_minutes = 1`, a failed task is sent once, two
 * `worker add --resume` repeats of it (count 3) are held, and once the
 * 60-second window ends each channel gets one `resurfaced` message with the
 * latest count.
 *
 * The daemon's 30 s delivery interval is shortened to 2 s by a preload
 * (`FAST_TICK_BUN_ARGS`). Every server is a loopback fake owned by the test,
 * and a refusing recording proxy proves nothing else was contacted.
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
  NOTIFY_DASHBOARD_URL,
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
import type { NotificationCredentials, WebhookPayload } from "../../helpers/notification-delivery";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { releaseAll, startForgeRemote, tokenResidue } from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Alphanumeric so Markdown escaping cannot hide it from the fake agent. */
const FAIL_MARKER = "E2ENOTIFYTIMINGFAIL";
const GREETING = "Change the greeting to Hello, world! and run bun test.";
/**
 * Minimum time from configuring the worker to `digest_time`: room for
 * prepare, a warm-up, the first tick, and four short runs before the digest
 * is due. Rounding up to a whole minute makes the wait 80 to 140 s.
 */
const DIGEST_LEAD_MS = 80_000;
const RATE_LIMIT_WINDOW_MS = 60_000;

/** The webhook's digest body (`webhookPayload` for a digest message). */
interface DigestPayload {
  source: string;
  version: number;
  type: string;
  digest: {
    since: string;
    until: string;
    total: number;
    countsByKind: Array<{ kind: string; count: number }>;
    top: Array<{ kind: string; title: string; count: number; dashboardUrl: string }>;
    dashboardUrl: string;
  };
}

/** A fixed-offset zone near local noon, and the digest time in it. */
interface DigestSchedule {
  timezone: string;
  /** `HH:MM` in {@link timezone}. */
  digestTime: string;
  /** Epoch ms at which `digestTime` starts. */
  dueAt: number;
  /** `YYYY-MM-DD` in {@link timezone} on {@link dueAt}. */
  localDay: string;
}

/**
 * Pick an `Etc/GMT±N` zone whose local hour is about 12 now, and the first
 * whole local minute at least `leadMs` ahead in it.
 */
function digestSchedule(now: number, leadMs: number): DigestSchedule {
  // -11..12; `Etc/GMT-N` is UTC+N (the sign is inverted in the IANA names).
  const offsetHours = 12 - new Date(now).getUTCHours();
  const timezone =
    offsetHours === 0
      ? "Etc/GMT"
      : offsetHours > 0
        ? `Etc/GMT-${offsetHours}`
        : `Etc/GMT+${-offsetHours}`;
  const offsetMs = offsetHours * 3_600_000;
  const localMinute = Math.ceil((now + leadMs + offsetMs) / 60_000);
  const dueAt = localMinute * 60_000 - offsetMs;
  const local = new Date(localMinute * 60_000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    timezone,
    digestTime: `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`,
    dueAt,
    localDay: `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`,
  };
}

interface ChannelDigestState {
  channel: string;
  last_digest_day: string | null;
  last_digest_at: number | null;
}

function channelDigestState(dbPath: string): ChannelDigestState[] {
  return readQueueRows<ChannelDigestState>(
    dbPath,
    "notification_delivery_channels",
    "SELECT channel, last_digest_day, last_digest_at FROM notification_delivery_channels ORDER BY channel",
  );
}

function groupSentAt(
  dbPath: string,
): Array<{ channel: string; group_key: string; last_sent_at: number }> {
  return readQueueRows(
    dbPath,
    "notification_delivery_groups",
    "SELECT channel, group_key, last_sent_at FROM notification_delivery_groups ORDER BY channel, group_key",
  );
}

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
 * Start a proxy, a receiver, and a prepared worker with the given
 * `[notifications]` lines, run `beforeStart` (forge wiring), then `body`;
 * release everything, each step independently.
 */
async function withNotifyWorker(
  options: {
    rootPrefix: string;
    top?: string[];
    slack: string[];
    webhook: string[];
    beforeStart?: (worker: WorkerFixture) => Promise<() => void>;
    extraSecrets?: string[];
  },
  body: (harness: Harness) => Promise<void>,
): Promise<void> {
  const credentials = notificationCredentials();
  const secrets = [...credentials.secrets, ...(options.extraSecrets ?? [])];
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
      workspaceTomlExtra: notificationsToml({
        top: options.top,
        slack: options.slack,
        webhook: options.webhook,
      }),
    });
    const w = worker;
    const r = receiver;
    await w.prepare();
    writeNotificationEnv(w.workspaceDir, r, credentials);
    if (options.beforeStart) stopExtra = await options.beforeStart(w);
    const redact = (text: string) => {
      let out = redactSecrets(text, credentials);
      for (const secret of options.extraSecrets ?? []) {
        out = out.replaceAll(secret, "<token>").replaceAll(encodeURIComponent(secret), "<token>");
      }
      return out;
    };
    await body({
      worker: w,
      receiver: r,
      proxy,
      credentials,
      diagnostics: () =>
        redact(
          [
            `notifications: ${JSON.stringify(notificationRows(w.dbPath))}`,
            `deliveries: ${JSON.stringify(deliveryRows(w.dbPath))}`,
            `channels: ${JSON.stringify(channelDigestState(w.dbPath))}`,
            `groups: ${JSON.stringify(groupSentAt(w.dbPath))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `receiver: ${describeRequests(r.requests)}`,
            w.tail(),
          ].join("\n"),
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
  expect((await w.waitForSettled(task.id, 90_000)).task.status, h.diagnostics()).toBe(
    warmup.status,
  );
  return w.waitFor("the first delivery tick", () => lastDeliveryTickAt(w.dbPath), 60_000);
}

/** Wait for a delivery tick that started after now, then let it finish. */
async function waitForLaterTick(w: WorkerFixture): Promise<void> {
  const after = Date.now();
  await w.waitFor(
    "a delivery tick after the last check",
    () => ((lastDeliveryTickAt(w.dbPath) ?? 0) > after ? true : undefined),
    60_000,
  );
  await Bun.sleep(1_000);
}

/** Bodies of `requests`, after checking each carries no credential. */
function bodies(h: Harness, requests: NotificationRequestRecord[]): string[] {
  for (const request of requests) {
    expect(containsSecret(request.body, h.credentials.secrets)).toBe(false);
  }
  return requests.map((request) => request.body);
}

/** Webhook requests, each with its HMAC signature verified. */
function signedHooks(h: Harness): NotificationRequestRecord[] {
  const hooks = h.receiver.requestsTo(HOOK_PATH);
  for (const hook of hooks) {
    expect(
      hook.headers["x-devintern-signature"] ===
        expectedSignature(h.credentials.signingSecret, hook.body),
    ).toBe(true);
    expect(hook.headers["content-type"] ?? "").toContain("application/json");
  }
  bodies(h, hooks);
  return hooks;
}

/** No credential in the worker log, and nothing reached the proxy. */
function expectNoLeakNoEgress(h: Harness): void {
  expect(containsSecret(h.worker.logs, h.credentials.secrets)).toBe(false);
  expect(h.worker.logs.includes(h.receiver.url)).toBe(false);
  expect(h.proxy.requests(), "no request may reach the proxy").toEqual([]);
}

cliTest(
  "digest_time collects normal-severity items per channel kind filters into one daily digest",
  async () => {
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for the forge fixture");
    const forgeToken = randomToken("E2EGITLAB");
    const schedule = digestSchedule(Date.now(), DIGEST_LEAD_MS);
    let forge: FakeGitlabForge | undefined;
    await withNotifyWorker(
      {
        rootPrefix: "devintern-e2e-notify-digest-",
        top: [`timezone = "${schedule.timezone}"`],
        // Slack: only pr_opened, so its immediate high item is filtered too.
        slack: ['kinds = ["pr_opened"]', `digest_time = "${schedule.digestTime}"`],
        // Webhook: everything but pr_opened, default min_severity "high".
        webhook: ['exclude_kinds = ["pr_opened"]', `digest_time = "${schedule.digestTime}"`],
        extraSecrets: [forgeToken],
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
            `schedule: ${JSON.stringify(schedule)} now=${Date.now()}`,
            h.diagnostics(),
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => mr.webUrl))}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
          ].join("\n");

        // The warm-up succeeds and opens MR #1 (pr_opened may predate the
        // digest window; later MRs fold into the same row after it).
        const firstTick = await startAndFirstTick(h, {
          title: "Change the greeting",
          body: GREETING,
          status: "done",
        });
        expect(firstTick, detail()).toBeLessThan(schedule.dueAt);
        // The first digest-enabled tick opened each channel's window for today.
        await w.waitFor(
          "both channels to open a digest window",
          () =>
            channelDigestState(w.dbPath).filter((row) => row.last_digest_at !== null).length === 2
              ? true
              : undefined,
          15_000,
        );
        const opening = channelDigestState(w.dbPath);
        for (const row of opening) {
          expect(row.last_digest_day ?? "", detail()).toBe("");
        }
        // The digest window opened at the first digest-enabled tick, which can
        // precede `firstTick` (the tick row holds only the latest tick).
        const windowOpenedAt = Math.min(...opening.map((row) => row.last_digest_at!));
        const webhookWindowAt = opening.find((row) => row.channel === "webhook")?.last_digest_at;
        expect(webhookWindowAt, detail()).toBeNumber();

        // High severity, retries_exhausted: sent immediately by the webhook.
        const failing = await w.addTask({
          title: "Break the greeting",
          body: `Change the greeting. ${FAIL_MARKER}`,
        });
        const failed = await w.waitForSettled(failing.id, 60_000);
        expect(failed.task.status, detail()).toBe("failed");
        const failedRunId = failed.runs.at(-1)!.id;

        // Normal severity, work_spawned (and pr_opened for both MRs).
        const delegating = await w.addTask({
          title: "Delegate a follow-up",
          body: `${GREETING} E2EDELEGATEFOLLOWUP`,
        });
        const delegated = await w.waitForSettled(delegating.id, 90_000);
        expect(delegated.task.status, detail()).toBe("done");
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
        expect(exhausted, detail()).toMatchObject({ kind: "retries_exhausted", severity: "high" });
        const spawned = await w.waitFor(
          "the work_spawned notification",
          () => notificationRows(w.dbPath).find((row) => row.kind === "work_spawned"),
          15_000,
        );
        expect(spawned, detail()).toMatchObject({ severity: "normal", run_id: parentRunId });
        expect(f.mergeRequests.length, detail()).toBeGreaterThanOrEqual(2);
        const opened = await w.waitFor(
          "pr_opened updated after the digest window opened",
          () =>
            notificationRows(w.dbPath).find(
              (row) => row.kind === "pr_opened" && row.updated_at > windowOpenedAt,
            ),
          15_000,
        );
        expect(opened, detail()).toMatchObject({
          severity: "normal",
          repo: FAKE_GITLAB_PROJECT_PATH,
        });
        expect(exhausted.updated_at, detail()).toBeGreaterThan(windowOpenedAt);
        expect(spawned.updated_at, detail()).toBeGreaterThan(windowOpenedAt);

        // Every channel handled every row at its current count.
        await w.waitFor(
          "both channels to handle all three notifications",
          () => {
            const rows = notificationRows(w.dbPath);
            const ids = [exhausted.id, spawned.id, opened.id];
            const handled = deliveryRows(w.dbPath).filter(
              (row) =>
                ids.includes(row.notification_id) &&
                row.delivered_count === rows.find((n) => n.id === row.notification_id)?.count,
            );
            return handled.length === 6 ? true : undefined;
          },
          60_000,
        );
        await waitForLaterTick(w);
        const beforeDigest = Date.now();
        expect(
          beforeDigest,
          `digest time passed before the items were handled\n${detail()}`,
        ).toBeLessThan(schedule.dueAt);

        // Immediate decisions, before digest_time.
        expect(h.status("webhook", exhausted.id), detail()).toBe("sent");
        expect(h.status("webhook", spawned.id), detail()).toBe("digest");
        expect(h.status("webhook", opened.id), detail()).toBe("skipped");
        expect(h.status("slack", exhausted.id), detail()).toBe("skipped");
        expect(h.status("slack", spawned.id), detail()).toBe("skipped");
        expect(h.status("slack", opened.id), detail()).toBe("digest");
        expect(h.receiver.requestsTo(h.credentials.slackPath), detail()).toHaveLength(0);
        const immediate = signedHooks(h);
        expect(immediate, detail()).toHaveLength(1);
        const immediatePayload = JSON.parse(immediate[0]!.body) as WebhookPayload;
        expect(immediatePayload, detail()).toMatchObject({
          source: "devintern",
          version: 1,
          type: "notification",
          event: "created",
          notification: { id: exhausted.id, kind: "retries_exhausted", severity: "high" },
        });
        expect(immediate[0]!.at, detail()).toBeLessThan(schedule.dueAt);

        // At digest_time: one digest per channel.
        await w.waitFor(
          "a digest on both channels",
          () => (h.receiver.requests.length >= 3 ? true : undefined),
          schedule.dueAt - Date.now() + 45_000,
        );
        // Later ticks the same day send no second digest.
        await waitForLaterTick(w);
        await waitForLaterTick(w);
        await waitForLaterTick(w);

        const hooks = signedHooks(h);
        expect(hooks, detail()).toHaveLength(2);
        const digestHook = hooks[1]!;
        expect(digestHook.at, detail()).toBeGreaterThanOrEqual(schedule.dueAt);
        const digest = JSON.parse(digestHook.body) as DigestPayload;
        expect(digest, detail()).toMatchObject({
          source: "devintern",
          version: 1,
          type: "digest",
          digest: {
            total: 1,
            countsByKind: [{ kind: "work_spawned", count: 1 }],
            dashboardUrl: `${NOTIFY_DASHBOARD_URL}/#/inbox`,
          },
        });
        expect(digest.digest.top, detail()).toHaveLength(1);
        expect(digest.digest.top[0], detail()).toMatchObject({
          kind: "work_spawned",
          dashboardUrl: `${NOTIFY_DASHBOARD_URL}/#/runs/${parentRunId}`,
        });
        expect(Date.parse(digest.digest.since), detail()).toBe(webhookWindowAt!);
        expect(Date.parse(digest.digest.since), detail()).toBeLessThan(spawned.updated_at);
        expect(Date.parse(digest.digest.until), detail()).toBeGreaterThanOrEqual(schedule.dueAt);
        // Neither the excluded kind nor the immediately sent item is listed.
        expect(digestHook.body.includes("pr_opened"), detail()).toBe(false);
        expect(digestHook.body.includes("retries_exhausted"), detail()).toBe(false);

        const slack = h.receiver.requestsTo(h.credentials.slackPath);
        expect(slack, detail()).toHaveLength(1);
        expect(slack[0]!.at, detail()).toBeGreaterThanOrEqual(schedule.dueAt);
        const slackText = (JSON.parse(bodies(h, slack)[0]!) as { text: string }).text;
        expect(slackText, detail()).toContain("*DevIntern daily digest: 1 item*");
        expect(slackText, detail()).toContain("pr opened: 1");
        const openedNow = notificationRows(w.dbPath).find((row) => row.id === opened.id)!;
        expect(slackText, detail()).toContain(openedNow.title);
        expect(slackText, detail()).toContain(`[${FAKE_GITLAB_PROJECT_PATH}]`);
        expect(slackText, detail()).toContain(`<${NOTIFY_DASHBOARD_URL}/#/inbox|Open the inbox>`);
        expect(slackText.includes("work spawned"), detail()).toBe(false);
        expect(slackText.includes(spawned.title), detail()).toBe(false);
        expect(slackText.includes("retries exhausted"), detail()).toBe(false);
        expect(h.receiver.requests, detail()).toHaveLength(3);

        // Both channels recorded today's digest in the configured timezone.
        for (const row of channelDigestState(w.dbPath)) {
          expect(row.last_digest_day, detail()).toBe(schedule.localDay);
        }

        expect(f.unexpected, detail()).toEqual([]);
        expect(f.authFailures, detail()).toEqual([]);
        const posted = f.mergeRequests.flatMap((entry) => [entry.title, entry.description]);
        expect(tokenResidue(w, [forgeToken], posted), "forge token residue").toEqual([]);
        expect(
          h.receiver.requests.some((request) => request.body.includes(forgeToken)),
          "forge token in a notification body",
        ).toBe(false);
        expectNoLeakNoEgress(h);
      },
    );
  },
  // prepare + warm-up + four runs, then the wait to digest_time (at most
  // DIGEST_LEAD_MS + 60 s from setup) and three confirming ticks.
  300_000,
);

cliTest(
  "a repeat held by rate_limit_minutes is released with the latest count when the window ends",
  () =>
    withNotifyWorker(
      {
        rootPrefix: "devintern-e2e-notify-ratelimit-",
        slack: ["rate_limit_minutes = 1"],
        webhook: ["rate_limit_minutes = 1"],
      },
      async (h) => {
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
        const row = await w.waitFor(
          "the retries_exhausted notification",
          () => notificationRows(w.dbPath).find((entry) => entry.kind === "retries_exhausted"),
          15_000,
        );
        expect(row.updated_at, h.diagnostics()).toBeGreaterThan(firstTick);
        expect(row.group_key, h.diagnostics()).toBe(`retries_exhausted:task:${failing.task_key}`);
        await w.waitFor(
          "the first message on both channels",
          () =>
            h.status("slack", row.id) === "sent" && h.status("webhook", row.id) === "sent"
              ? true
              : undefined,
          30_000,
        );
        const windowStart = Math.min(
          ...groupSentAt(w.dbPath)
            .filter((group) => group.group_key === row.group_key)
            .map((group) => group.last_sent_at),
        );

        // Two repeats of the same group inside the window.
        for (const attempt of [2, 3]) {
          const resumed = await w.runAdd(["--resume", failing.task_key, "--json"]);
          expect(resumed.exitCode, resumed.stderr).toBe(0);
          await w.waitFor(
            `the repeat to fold into the group (count ${attempt})`,
            () =>
              notificationRows(w.dbPath).find((entry) => entry.id === row.id)?.count === attempt
                ? true
                : undefined,
            60_000,
          );
        }
        expect(
          notificationRows(w.dbPath).filter((entry) => entry.kind === "retries_exhausted"),
          h.diagnostics(),
        ).toHaveLength(1);
        // Held: at least one tick after the last repeat sends nothing.
        await waitForLaterTick(w);
        expect(
          Date.now() - windowStart,
          `repeats outlived the window\n${h.diagnostics()}`,
        ).toBeLessThan(RATE_LIMIT_WINDOW_MS);
        expect(h.receiver.requests, h.diagnostics()).toHaveLength(2);
        for (const channel of ["slack", "webhook"]) {
          expect(
            deliveryRows(w.dbPath).find(
              (entry) => entry.channel === channel && entry.notification_id === row.id,
            ),
            h.diagnostics(),
          ).toMatchObject({ status: "sent", delivered_count: 1 });
        }

        // The window ends: one follow-up per channel with the latest count.
        await w.waitFor(
          "the held repeat to be released on both channels",
          () => (h.receiver.requests.length >= 4 ? true : undefined),
          RATE_LIMIT_WINDOW_MS + 30_000,
        );
        await waitForLaterTick(w);
        await waitForLaterTick(w);
        expect(h.receiver.requests, h.diagnostics()).toHaveLength(4);

        const hooks = signedHooks(h);
        expect(hooks, h.diagnostics()).toHaveLength(2);
        const [firstHook, releasedHook] = hooks.map(
          (hook) => JSON.parse(hook.body) as WebhookPayload,
        );
        expect(firstHook, h.diagnostics()).toMatchObject({
          type: "notification",
          event: "created",
          notification: { id: row.id, groupKey: row.group_key, count: 1 },
        });
        expect(releasedHook, h.diagnostics()).toMatchObject({
          source: "devintern",
          version: 1,
          type: "notification",
          event: "resurfaced",
          notification: {
            id: row.id,
            kind: "retries_exhausted",
            severity: "high",
            groupKey: row.group_key,
            count: 3,
          },
        });
        expect(hooks[1]!.at - hooks[0]!.at, h.diagnostics()).toBeGreaterThanOrEqual(
          RATE_LIMIT_WINDOW_MS,
        );

        const slack = h.receiver.requestsTo(h.credentials.slackPath);
        expect(slack, h.diagnostics()).toHaveLength(2);
        const [firstSlack, releasedSlack] = bodies(h, slack).map(
          (body) => (JSON.parse(body) as { text: string }).text,
        );
        expect(firstSlack!.includes("(×"), h.diagnostics()).toBe(false);
        expect(releasedSlack, h.diagnostics()).toContain("(×3)");
        expect(slack[1]!.at - slack[0]!.at, h.diagnostics()).toBeGreaterThanOrEqual(
          RATE_LIMIT_WINDOW_MS,
        );
        for (const channel of ["slack", "webhook"]) {
          expect(
            deliveryRows(w.dbPath).find(
              (entry) => entry.channel === channel && entry.notification_id === row.id,
            ),
            h.diagnostics(),
          ).toMatchObject({ status: "sent", delivered_count: 3 });
        }
        expectNoLeakNoEgress(h);
      },
    ),
  // prepare + warm-up + three runs + the 60 s window + confirming ticks.
  240_000,
);
