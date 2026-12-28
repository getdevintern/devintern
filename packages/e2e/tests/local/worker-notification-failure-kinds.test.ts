/**
 * `escalated`, `internal_error` and `automation_broke` notifications from real
 * runs of the built `devintern worker`, delivered to Slack and a signed webhook
 * (rules: `packages/code/src/lib/notifications/run-rules.ts`).
 *
 * `ClockedNotifyWorker` supplies the offline GitHub, both channels, and the
 * refusing proxy; the clock is never moved here. A channel delivers only what
 * was raised after its first tick, so every scenario starts after one.
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import {
  AUTOMATION_ID,
  clockedNotifyWorker,
  disposeClockedNotifyWorker,
} from "../../helpers/clocked-notify-worker";
import type { ClockedNotifyWorker } from "../../helpers/clocked-notify-worker";
import {
  NOTIFY_DASHBOARD_URL,
  deliveryRows,
  notificationRows,
} from "../../helpers/notification-delivery";
import type { WebhookPayload } from "../../helpers/notification-delivery";
import { tokenResidue } from "../../helpers/tracker-forge-pr";
import { cliPath } from "../../helpers/worker";
import type { WorkerRunRecord } from "../../helpers/worker";
import { FakeGitHubWorkerPulls } from "../../providers/fake-github-worker-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

/** The example filter in `docs/code/notifications.md`. */
const DOCUMENTED_KINDS = 'kinds = ["internal_error", "escalated"]';
const GREETING = "Change the greeting to Hello, world! and run bun test.";
/** Alphanumeric so Markdown escaping cannot hide it from the fake agent. */
const HAND_BACK_MARKER = "E2ENOTIFYHANDBACK";

afterEachCleanup(disposeClockedNotifyWorker);

/** A started worker with one finished run, one delivery tick, and nothing sent yet. */
async function startedWorker(
  channels: Parameters<typeof clockedNotifyWorker>[0],
  env: Record<string, string> = {},
): Promise<{ h: ClockedNotifyWorker; github: FakeGitHubWorkerPulls }> {
  let github: FakeGitHubWorkerPulls | undefined;
  const h = await clockedNotifyWorker(channels, {
    env,
    createFake: (bare, base) => (github = new FakeGitHubWorkerPulls(bare, base)),
  });
  await h.startWithFinishedRun();
  expect([h.slackTexts(), h.hooks()], detail(h)).toEqual([[], []]);
  return { h, github: github! };
}

/** No leak, unknown route, or egress; only the workspace `.env` holds a credential. */
function expectClean(h: ClockedNotifyWorker, github: FakeGitHubWorkerPulls): void {
  expect(h.violations()).toEqual([]);
  expect(tokenResidue(h.worker, [...h.credentials.secrets, github.token], [])).toEqual([
    "workspace/.env",
  ]);
}

/** Webhook payloads so far; `hooks()` checks every signature. */
function payloads(
  h: ClockedNotifyWorker,
): Array<WebhookPayload & { notification: { body?: string } }> {
  return h.hooks().map(({ body }) => JSON.parse(body));
}

/** Notification rows and state, redacted, for failure messages. */
function detail(h: ClockedNotifyWorker): string {
  const { dbPath } = h.worker;
  const rows = notificationRows(dbPath).map(({ body: _body, ...row }) => row);
  return `notifications: ${JSON.stringify(rows)}\ndeliveries: ${JSON.stringify(deliveryRows(dbPath))}\n${h.detail()}`;
}

/** Kinds raised for one run, oldest first. */
function kindsOf(h: ClockedNotifyWorker, runId: number): string[] {
  return notificationRows(h.worker.dbPath)
    .filter((row) => row.run_id === runId)
    .map((row) => row.kind);
}

/** Run one ad-hoc task that must fail, and return its only run. */
async function failedTaskRun(h: ClockedNotifyWorker, title: string): Promise<WorkerRunRecord> {
  const task = await h.worker.addTask({ title, body: GREETING });
  const { runs } = await h.worker.waitForSettled(task.id, 90_000);
  expect(runs, detail(h)).toHaveLength(1);
  expect(runs[0]!.status, detail(h)).toBe("failed");
  return runs[0]!;
}

cliTest(
  "a task the agent hands back sends one escalated message per channel and resolves when it is re-queued",
  async () => {
    const { h, github } = await startedWorker(
      { slack: [DOCUMENTED_KINDS, "notify_resolved = true"] },
      { E2E_INCOMPLETE_PROMPT_MARKER: HAND_BACK_MARKER },
    );
    const { worker } = h;

    const task = await worker.addTask({
      title: "Hand the greeting back",
      body: `${GREETING} ${HAND_BACK_MARKER}`,
    });
    const run = (await worker.waitForSettled(task.id, 90_000)).runs.at(-1)!;
    expect(run, detail(h)).toMatchObject({ status: "escalated", outcome_class: "agent" });
    await h.laterTicks(2);

    const title = `Run #${run.id} (${task.task_key}) escalated and needs a human`;
    const reason = "implementation incomplete; handed back to a human";
    expect(kindsOf(h, run.id), detail(h)).toEqual(["escalated"]);
    expect(payloads(h), detail(h)).toHaveLength(1);
    const { notification, ...envelope } = payloads(h)[0]!;
    expect(envelope, detail(h)).toMatchObject({
      type: "notification",
      event: "created",
      cause: expect.stringContaining(reason),
      dashboardUrl: `${NOTIFY_DASHBOARD_URL}/#/runs/${run.id}`,
    });
    expect(notification, detail(h)).toMatchObject({
      kind: "escalated",
      severity: "high",
      title,
      count: 1,
    });
    const branch = `feature/${task.task_key}`;
    expect(await worker.remoteBranches(), detail(h)).toContain(branch);
    const body = notification.body?.split("\n") ?? [];
    expect(body[0], detail(h)).toContain(reason);
    expect(body, detail(h)).toContain(`Work saved on branch ${branch}`);
    expect(body.at(-1), detail(h)).toContain(
      `\`devintern worker add --resume ${task.task_key} --message "<your reply>"\``,
    );
    const slack = h.slackTexts();
    expect(slack, detail(h)).toHaveLength(1);
    expect(slack[0], detail(h)).toContain(`*${title}*`);
    for (const part of [reason, branch, `devintern worker add --resume ${task.task_key}`]) {
      expect(slack[0], detail(h)).toContain(part);
    }

    // Follow the hint. The agent stops handing the task back after a restart.
    await h.restart(async () => {
      delete worker.env.E2E_INCOMPLETE_PROMPT_MARKER;
      const resumed = await worker.runAdd([
        "--resume",
        task.task_key,
        "--message",
        "Go ahead.",
        "--json",
      ]);
      expect(resumed.exitCode, resumed.stderr).toBe(0);
    });
    const settled = await worker.waitForSettled(task.id, 90_000);
    expect(
      settled.runs.map(({ status }) => status),
      detail(h),
    ).toEqual(["escalated", "succeeded"]);
    await h.laterTicks(2);

    const row = notificationRows(worker.dbPath).find(({ id }) => id === notification.id);
    expect(row?.resolved_at, detail(h)).toBeNumber();
    expect(h.slackTexts(), detail(h)).toHaveLength(2);
    expect(h.slackTexts()[1], detail(h)).toContain(`*Resolved: ${title}*`);
    expect(payloads(h), detail(h)).toHaveLength(1);
    expectClean(h, github);
  },
  300_000,
);

cliTest(
  "a failed DevIntern step sends one internal_error, and a rejected credential is not reported as a bug",
  async () => {
    // The webhook has no kind filter, so a second kind for one run would show.
    const { h, github } = await startedWorker(
      { slack: [DOCUMENTED_KINDS] },
      { DEVINTERN_FETCH_MAX_RETRIES: "0" },
    );
    const { worker } = h;

    // The branch is pushed, then GitHub answers the PR creation with a plain 500.
    github.createResponse = { status: 500, message: "Server Error" };
    const first = await failedTaskRun(h, "Break the publish step");
    expect(first.outcome_class, detail(h)).toBe("internal");
    expect(await worker.remoteBranches(), detail(h)).toContain(`feature/${first.task_key}`);
    await h.laterTicks(2);

    const title = "Likely DevIntern bug: publish failed";
    expect(kindsOf(h, first.id), detail(h)).toEqual(["internal_error"]);
    expect(payloads(h), detail(h)).toHaveLength(1);
    expect(payloads(h)[0], detail(h)).toMatchObject({
      event: "created",
      notification: { kind: "internal_error", severity: "high", title, count: 1 },
      cause: expect.stringContaining("Server Error"),
      dashboardUrl: `${NOTIFY_DASHBOARD_URL}/#/runs/${first.id}`,
    });
    expect(h.slackTexts(), detail(h)).toHaveLength(1);
    expect(h.slackTexts()[0], detail(h)).toContain(`*${title}*`);

    // Another task, same failure: one row, and the rate limit holds the repeat.
    const second = await failedTaskRun(h, "Break the publish step again");
    expect(second.outcome_class, detail(h)).toBe("internal");
    await h.laterTicks(2);
    const internal = () =>
      notificationRows(worker.dbPath).filter(({ kind }) => kind === "internal_error");
    expect(internal(), detail(h)).toMatchObject([
      { run_id: second.id, count: 2, title: `${title} (×2)` },
    ]);
    expect([h.slackTexts().length, h.hooks().length], detail(h)).toEqual([1, 1]);

    // The same step stopped by a rejected token is the environment's problem.
    github.createResponse = { status: 401, message: "Bad credentials" };
    const denied = await failedTaskRun(h, "Publish with a rejected token");
    expect(denied.outcome_class, detail(h)).toBe("environment");
    await h.laterTicks(2);
    expect(kindsOf(h, denied.id), detail(h)).toEqual(["source_unhealthy"]);
    expect(internal(), detail(h)).toMatchObject([{ run_id: second.id, count: 2 }]);
    expect(
      payloads(h).map(({ notification }) => notification.kind),
      detail(h),
    ).toEqual(["internal_error", "source_unhealthy"]);
    expect(h.slackTexts(), detail(h)).toHaveLength(1);
    expectClean(h, github);
  },
  300_000,
);

cliTest(
  "an automation that fails after a success sends one automation_broke until its next success",
  async () => {
    const { h, github } = await startedWorker({ webhook: ["notify_resolved = true"] });
    const { worker } = h;
    // Read by the daemon from its first restart on.
    const failOnce = join(worker.root, "fail-once");
    worker.env.E2E_FAIL_ONCE_FILE = failOnce;

    let runs = 0;
    /** Make the automation due, wait for its run, and let two delivery ticks pass. */
    const occurrence = async (status: "succeeded" | "failed") => {
      await h.restart(() => {
        if (status === "failed") writeFileSync(failOnce, "1");
        worker.setScheduleNextDue(AUTOMATION_ID, Date.now() - 1_000);
      });
      runs += 1;
      const run = await worker.waitFor(
        `automation run ${runs} to settle`,
        () => {
          const settled = worker.automationRuns(AUTOMATION_ID)[runs - 1];
          return settled && settled.status !== "in_progress" ? settled : undefined;
        },
        90_000,
      );
      expect(run.status, detail(h)).toBe(status);
      await h.laterTicks(2);
      return run;
    };
    const broke = () =>
      notificationRows(worker.dbPath).filter(({ kind }) => kind === "automation_broke");

    await occurrence("succeeded");
    expect([broke(), h.slackTexts(), h.hooks()], detail(h)).toEqual([[], [], []]);

    const failed = await occurrence("failed");
    const title = `Automation ${AUTOMATION_ID} broke: run #${failed.id} failed after a successful run`;
    const open = { run_id: failed.id, count: 1, resolved_at: null };
    expect(kindsOf(h, failed.id), detail(h)).toEqual(["automation_broke"]);
    expect(broke(), detail(h)).toMatchObject([open]);
    expect(payloads(h), detail(h)).toHaveLength(1);
    expect(payloads(h)[0], detail(h)).toMatchObject({
      event: "created",
      notification: { kind: "automation_broke", severity: "high", title, count: 1 },
      dashboardUrl: `${NOTIFY_DASHBOARD_URL}/#/runs/${failed.id}`,
    });
    expect(h.slackTexts(), detail(h)).toHaveLength(1);
    expect(h.slackTexts()[0], detail(h)).toContain(`*${title}*`);

    const again = await occurrence("failed");
    expect(kindsOf(h, again.id), detail(h)).toEqual([]);
    expect(broke(), detail(h)).toMatchObject([open]);
    expect([h.slackTexts().length, h.hooks().length], detail(h)).toEqual([1, 1]);

    await occurrence("succeeded");
    expect(broke(), detail(h)).toMatchObject([{ ...open, resolved_at: expect.any(Number) }]);
    expect(
      payloads(h).map(({ event }) => event),
      detail(h),
    ).toEqual(["created", "resolved"]);
    expect(h.slackTexts(), detail(h)).toHaveLength(1);
    expectClean(h, github);
  },
  300_000,
);
