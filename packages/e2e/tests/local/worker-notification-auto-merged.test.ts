/**
 * `pr_auto_merged` delivery after the worker really merges its own PR, fully
 * offline (GitHub wiring as in `worker-github-auto-merge.test.ts`, channels as
 * in `worker-notification-kinds.test.ts`).
 *
 * The fake agent is held until the first delivery tick, because a channel only
 * delivers notifications created after it. The daemon loads two preloads: the
 * GitHub redirect (`BUN_OPTIONS`; the run opens a PR on the fake) and the 2 s
 * delivery tick (`FAST_TICK_BUN_ARGS`).
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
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
import type { WebhookPayload } from "../../helpers/notification-delivery";
import { NotificationReceiverFixture } from "../../helpers/notification-receiver";

const cliTest = test.skipIf(!existsSync(cliPath));

const FILTER = ['kinds = ["pr_auto_merged"]', 'min_severity = "normal"'];

const cleanups: Array<{ label: string; run: () => unknown }> = [];
afterEachCleanup(async () => {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup.run();
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) throw new Error(`Cleanup left residue:\n${residue.join("\n")}`);
});

/**
 * Run one task to PR #7 with auto-merge on and both channels configured.
 * Returns once the PR is open and recorded, with the first tick before it.
 */
async function openPrWithChannels(
  webhookFilter: string[],
  prepareFake: (fixture: GitHubOfflineWorker) => void = () => {},
) {
  const credentials = notificationCredentials();
  const receiver = NotificationReceiverFixture.start();
  cleanups.push({ label: "notification receiver", run: () => receiver.dispose() });
  const fixture = new GitHubOfflineWorker({
    autoMergeToml: [
      "auto_merge = true",
      "auto_merge_review = false",
      'auto_merge_safe_paths = ["src/**"]',
    ],
    env: { WORKER_AUTO_MERGE_QUIET_SECONDS: "1" },
    workspaceTomlTables: notificationsToml({ slack: FILTER, webhook: webhookFilter }),
    daemonBunArgs: FAST_TICK_BUN_ARGS,
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  prepareFake(fixture);
  const { worker, github } = fixture;
  writeNotificationEnv(worker.workspaceDir, receiver, credentials);
  const gate = join(worker.root, "agent-gate");
  worker.env.E2E_AGENT_GATE = gate;

  const secrets = [...credentials.secrets, github.token];
  const detail = () =>
    redactSecrets(
      [
        `notifications: ${JSON.stringify(notificationRows(worker.dbPath))}`,
        `deliveries: ${JSON.stringify(deliveryRows(worker.dbPath))}`,
        `receiver: ${describeRequests(receiver.requests)}`,
        fixture.detail(),
      ].join("\n"),
      credentials,
    );

  const task = await worker.addTask({
    title: "Expand the greeting",
    body: "Change the greeting to Hello, world! and run bun test.",
  });
  worker.start();
  await worker.waitForReady();
  await worker.waitForOutput(/Notification delivery: slack, webhook/, 30_000, "delivery start");
  await worker.waitFor("the first delivery tick", () => lastDeliveryTickAt(worker.dbPath), 30_000);
  writeFileSync(gate, "");
  expect((await worker.waitForSettled(task.id, 90_000)).task.status, detail()).toBe("done");
  expect(github.created?.head, detail()).toBe(`feature/${task.task_key}`);

  /** Delivery status of the one notification of `kind`, per channel. */
  const statuses = (kind: string) => {
    const id = notificationRows(worker.dbPath).find((row) => row.kind === kind)?.id;
    return Object.fromEntries(
      deliveryRows(worker.dbPath)
        .filter((row) => row.notification_id === id)
        .map((row) => [row.channel, row.status]),
    );
  };
  /** Wait until both channels have recorded a decision about `kind`. */
  const handled = (kind: string) =>
    worker.waitFor(
      `both channels to handle ${kind}`,
      () => (Object.keys(statuses(kind)).length === 2 ? true : undefined),
      90_000,
    );
  /** Two more ticks, so a late or repeated send would have happened. */
  const laterTicks = async () => {
    for (let tick = 0; tick < 2; tick++) {
      const after = Date.now();
      await worker.waitFor(
        "a later delivery tick",
        () => ((lastDeliveryTickAt(worker.dbPath) ?? 0) > after ? true : undefined),
        30_000,
      );
    }
    await Bun.sleep(1_000);
  };
  /** No secret in worker output or payloads, and no route the fake lacks. */
  const expectNoLeak = () => {
    expect(containsSecret(worker.logs, secrets)).toBe(false);
    expect(worker.logs.includes(receiver.url)).toBe(false);
    for (const request of receiver.requests) {
      expect(containsSecret(request.body, secrets)).toBe(false);
      expect(request.body.includes(receiver.url)).toBe(false);
    }
    expect(github.unexpectedRequests, detail()).toEqual([]);
  };
  return {
    worker,
    github,
    receiver,
    credentials,
    detail,
    statuses,
    handled,
    laterTicks,
    expectNoLeak,
  };
}

cliTest(
  "a worker auto-merge records one pr_auto_merged and delivers it to Slack and the signed webhook",
  async () => {
    const h = await openPrWithChannels(FILTER);
    const { worker, github, receiver, credentials, detail } = h;
    await worker.waitFor("the merge", () => (github.merged ? true : undefined), 90_000);
    await h.handled("pr_auto_merged");
    await h.handled("pr_opened");
    await h.laterTicks();

    const rows = notificationRows(worker.dbPath).filter((row) => row.kind === "pr_auto_merged");
    expect(rows, detail()).toHaveLength(1);
    const merged = rows[0]!;
    const title = `Auto-merged ${merged.repo}#7`;
    expect(merged, detail()).toMatchObject({ severity: "normal", title, count: 1 });
    expect(merged.repo, detail()).toBeTruthy();
    expect(merged.group_key, detail()).toStartWith(`pr_auto_merged:${merged.repo}:`);

    expect(h.statuses("pr_auto_merged"), detail()).toEqual({ slack: "sent", webhook: "sent" });
    // Same run, same channels: pr_opened is outside their include-lists.
    expect(h.statuses("pr_opened"), detail()).toEqual({ slack: "skipped", webhook: "skipped" });
    expect(receiver.requests, detail()).toHaveLength(2);

    const [hook] = receiver.requestsTo(HOOK_PATH);
    expect(
      hook?.headers["x-devintern-signature"] ===
        expectedSignature(credentials.signingSecret, hook?.body ?? ""),
    ).toBe(true);
    const payload = JSON.parse(hook!.body) as WebhookPayload & {
      notification: { links?: Array<{ url?: string }> };
    };
    expect(payload, detail()).toMatchObject({
      source: "devintern",
      event: "created",
      notification: {
        id: merged.id,
        kind: "pr_auto_merged",
        severity: "normal",
        repo: merged.repo,
        title,
        groupKey: merged.group_key,
        count: 1,
      },
    });
    expect(
      payload.notification.links?.map((link) => link.url),
      detail(),
    ).toContain(`https://github.com/${github.slug}/pull/7`);

    const slack = receiver.requestsTo(credentials.slackPath);
    expect(slack, detail()).toHaveLength(1);
    expect(slack[0]!.body, detail()).toContain(title);
    h.expectNoLeak();
  },
  240_000,
);

cliTest(
  "a channel at the default min_severity skips the normal-severity pr_auto_merged",
  async () => {
    const h = await openPrWithChannels(['kinds = ["pr_auto_merged"]']);
    const { worker, github, receiver, credentials, detail } = h;
    await worker.waitFor("the merge", () => (github.merged ? true : undefined), 90_000);
    await h.handled("pr_auto_merged");
    await h.laterTicks();

    expect(h.statuses("pr_auto_merged"), detail()).toEqual({ slack: "sent", webhook: "skipped" });
    expect(receiver.requestsTo(credentials.slackPath), detail()).toHaveLength(1);
    expect(receiver.requests, detail()).toHaveLength(1);
    h.expectNoLeak();
  },
  240_000,
);

cliTest(
  "a PR held by a failing check raises no pr_auto_merged and sends nothing",
  async () => {
    const h = await openPrWithChannels(FILTER, ({ github }) => {
      github.pr.checkRuns = [{ name: "ci", status: "completed", conclusion: "failure" }];
      github.pr.mergeableState = "unstable";
    });
    const { worker, github, receiver, detail } = h;
    await worker.waitFor(
      "the review label",
      () => (github.labels.includes("needs-human-review") ? true : undefined),
      90_000,
    );
    // The delivery loop is alive and saw this run's pr_opened.
    await h.handled("pr_opened");
    await h.laterTicks();

    expect(github.writes("PUT", "/merge"), detail()).toEqual([]);
    expect(github.merged).toBe(false);
    expect(
      notificationRows(worker.dbPath).filter((row) => row.kind === "pr_auto_merged"),
      detail(),
    ).toEqual([]);
    expect(
      deliveryRows(worker.dbPath).filter((row) => row.status !== "skipped"),
      detail(),
    ).toEqual([]);
    expect(receiver.requests, detail()).toEqual([]);
    h.expectNoLeak();
  },
  240_000,
);
