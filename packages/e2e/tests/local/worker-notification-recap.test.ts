/**
 * Weekly recap (`weekly_recap`) through the real built `devintern worker`.
 *
 * Real tasks run at real time; then `ClockedNotifyWorker` moves the daemon's
 * clock to an upcoming Monday around 09:00, in a zone picked so those runs are
 * still inside the seven-day window. Retry delays are skipped the same way.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import {
  AUTOMATION_ID,
  DAY_MS,
  HOUR_MS,
  clockedNotifyWorker,
  disposeClockedNotifyWorker,
  upcomingMonday,
} from "../../helpers/clocked-notify-worker";
import type { ClockedNotifyWorker, MondaySchedule } from "../../helpers/clocked-notify-worker";
import { readQueueRows } from "../../helpers/dashboard";
import { NOTIFY_DASHBOARD_URL } from "../../helpers/notification-delivery";
import { cliPath } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";
import type { CliStats } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

const MINUTE_MS = 60_000;
/** Past `DIGEST_RETRY_MS` (15 minutes), the wait after a failed recap. */
const RETRY_GAP_MS = 16 * MINUTE_MS;
/** Keeps single notifications out, so every message is a recap. */
const RECAP_ONLY = 'kinds = ["internal_error"]';

/** The parts of a recap body the tests compute with; the rest is matched as JSON. */
interface RecapPayload {
  recap: { since: string; until: string; text: string; agentTimeMs: number };
}

afterEachCleanup(disposeClockedNotifyWorker);

const recapOf = (body: string) => JSON.parse(body) as RecapPayload;

function recapOnBothChannels({ timezone }: MondaySchedule): Promise<ClockedNotifyWorker> {
  const recap = [RECAP_ONLY, "weekly_recap = true"];
  return clockedNotifyWorker({
    top: [`timezone = "${timezone}"`],
    slack: recap,
    webhook: recap,
  });
}

/** `worker stats --json` at the worker's time, with agent time summed as the docs describe it. */
async function statsAtWorkerTime(h: ClockedNotifyWorker, window: string, timezone: string) {
  const result = await h.runCliAtWorkerTime([
    "worker",
    "stats",
    "--window",
    window,
    "--tz",
    timezone,
    "--json",
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  const { stats } = singleJson<CliStats>(result);
  let agentTimeMs = 0;
  let offlineTimeMs = 0;
  for (const { weekday, hour, busyMs } of stats?.activity?.cells ?? []) {
    agentTimeMs += busyMs;
    // Documented working hours: Monday to Friday, 09:00 to 18:00.
    if (weekday > 4 || hour < 9 || hour >= 18) offlineTimeMs += busyMs;
  }
  return { shipped: stats?.shipped, agentTimeMs, offlineTimeMs };
}

cliTest(
  "one weekly recap goes out on Monday after 09:00 with the totals of worker stats and no names",
  async () => {
    const monday = upcomingMonday(Date.now());
    const h = await clockedNotifyWorker(
      {
        top: [`timezone = "${monday.timezone}"`],
        slack: [RECAP_ONLY],
        webhook: [RECAP_ONLY, "weekly_recap = true"],
      },
      {
        autoMergeToml: [
          "auto_merge = true",
          "auto_merge_review = false",
          'auto_merge_safe_paths = ["src/**"]',
        ],
        env: { WORKER_AUTO_MERGE_QUIET_SECONDS: "1" },
      },
    );
    const { worker } = h;
    // Real work: a PR the worker merges itself, and one automation run.
    const task = await h.startWithFinishedRun();
    await worker.waitFor(
      "the merged PR in the registry",
      () =>
        readQueueRows(worker.dbPath, "agent_prs", "SELECT 1 FROM agent_prs WHERE merged_at > 0")[0],
      90_000,
    );
    await h.restart(() => {
      worker.setScheduleNextDue(AUTOMATION_ID, Date.now() - 1_000);
      const now = Date.now();
      worker.insertFinishedRuns([
        { startedAt: now - 3 * HOUR_MS, finishedAt: now - HOUR_MS },
        // Outside the window: must not be counted.
        { startedAt: now - 8 * DAY_MS, finishedAt: now - 8 * DAY_MS + 5 * HOUR_MS },
      ]);
    });
    const automation = await worker.waitForAutomationRun(AUTOMATION_ID);
    expect(automation.status, h.detail()).toBe("succeeded");

    // Monday 08:30: a whole tick runs and sends nothing.
    await h.moveClockTo(monday.nineAt - 30 * MINUTE_MS);
    expect(h.hooks(), h.detail()).toHaveLength(0);
    expect(h.channel("webhook")?.last_recap_day, h.detail()).toBeNull();

    // Monday 09:05.
    await h.moveClockTo(monday.nineAt + 5 * MINUTE_MS);
    expect(h.hooks(), h.detail()).toHaveLength(1);
    const { body } = h.hooks()[0]!;
    const { recap, ...envelope } = recapOf(body);
    expect(envelope).toEqual({ source: "devintern", version: 1, type: "weekly_recap" });

    const stats = await statsAtWorkerTime(h, "7d", monday.timezone);
    const { shipped, agentTimeMs, offlineTimeMs } = stats;
    expect(shipped, h.detail()).toMatchObject({
      mergedPrs: 1,
      autoMerged: 1,
      teamPrsAutoMerged: 0,
      automationRuns: 1,
    });
    expect(agentTimeMs, h.detail()).toBeGreaterThan(2 * HOUR_MS);
    // The older run is in the database and only the window leaves it out.
    const month = await statsAtWorkerTime(h, "30d", monday.timezone);
    expect(month.agentTimeMs - agentTimeMs, h.detail()).toBe(5 * HOUR_MS);
    const shareCard = offlineTimeMs / agentTimeMs > 0.5 ? "agent-time" : "shipped";
    expect(recap, h.detail()).toMatchObject({
      mergedPrs: shipped!.mergedPrs,
      autoMerged: shipped!.autoMerged,
      teamPrsAutoMerged: shipped!.teamPrsAutoMerged,
      automationRuns: shipped!.automationRuns,
      agentTimeMs,
      offlineTimeMs,
      offlineShare: Math.round((offlineTimeMs / agentTimeMs) * 100) / 100,
      shareCard,
      shareUrl: `${NOTIFY_DASHBOARD_URL}/#/stats?share=${shareCard}&window=7d`,
    });
    expect(recap.text).toStartWith(
      "Last week your AI intern got 1 PR merged (1 it merged itself) and ran 1 automation. 2h of agent time",
    );
    expect(Date.parse(recap.until) - Date.parse(recap.since)).toBe(7 * DAY_MS);
    expect(Date.parse(recap.until)).toBeGreaterThanOrEqual(monday.nineAt + 5 * MINUTE_MS);

    // Totals only: nothing that names the work.
    const runs = worker.runRecords();
    const names = [worker.repoName, task.task_key, task.title, AUTOMATION_ID].concat(
      runs.flatMap((run) =>
        [run.repo, run.task_key, run.branch, run.pr_url].filter((v) => !!v),
      ) as string[],
    );
    expect(names, h.detail()).toContain(`feature/${task.task_key}`);
    expect(names.filter((name) => body.toLowerCase().includes(name.toLowerCase()))).toEqual([]);

    // Later that day and after a restart: nothing more.
    await h.moveClockTo(monday.nineAt + 9 * HOUR_MS);
    await h.laterTicks(1);
    await h.restart();
    await h.laterTicks(1);
    expect(h.hooks(), h.detail()).toHaveLength(1);
    expect(h.channel("webhook")?.last_recap_day, h.detail()).toBe(monday.localDay);
    // Slack was served by the same ticks, without `weekly_recap`.
    expect(h.channel("slack"), h.detail()).toMatchObject({ last_recap_day: null });
    expect(h.slackTexts(), h.detail()).toEqual([]);
    expect(h.violations()).toEqual([]);
  },
  300_000,
);

cliTest(
  "a quiet week sends no recap and is not retried that day; the next week's recap goes out",
  async () => {
    const monday = upcomingMonday(Date.now());
    const h = await recapOnBothChannels(monday);
    // One short run and an open PR: nothing the recap reports.
    await h.startWithFinishedRun();
    await h.moveClockTo(monday.nineAt + 3 * HOUR_MS);
    for (const name of ["slack", "webhook"] as const) {
      expect(h.channel(name)?.last_recap_day, h.detail()).toBe(monday.localDay);
    }

    // That morning now has enough to report, but the week is closed.
    await h.restart(() =>
      h.worker.insertFinishedRuns([
        {
          startedAt: monday.nineAt + 30 * MINUTE_MS,
          finishedAt: monday.nineAt + 2.5 * HOUR_MS,
        },
      ]),
    );
    await h.moveClockTo(monday.nineAt + 4 * HOUR_MS);
    const { agentTimeMs } = await statsAtWorkerTime(h, "7d", monday.timezone);
    expect(agentTimeMs, h.detail()).toBeGreaterThanOrEqual(2 * HOUR_MS);
    expect(h.hooks(), h.detail()).toEqual([]);
    expect(h.slackTexts(), h.detail()).toEqual([]);

    // Control: the same run is reported the Monday after.
    await h.moveClockTo(monday.nineAt + 7 * DAY_MS + 5 * MINUTE_MS);
    await h.laterTicks(1);
    const text = "Last week your AI intern put in 2h of agent time.";
    const shareUrl = `${NOTIFY_DASHBOARD_URL}/#/stats?share=agent-time&window=7d`;
    expect(h.hooks(), h.detail()).toHaveLength(1);
    expect(recapOf(h.hooks()[0]!.body).recap, h.detail()).toMatchObject({
      text,
      agentTimeMs: 2 * HOUR_MS,
      offlineTimeMs: 0,
      shareUrl,
    });
    expect(h.slackTexts(), h.detail()).toEqual([
      `*DevIntern weekly recap*\n${text} <${shareUrl}|Share your week>`,
    ]);
    expect(h.violations()).toEqual([]);
  },
  240_000,
);

cliTest(
  "a recap whose send fails leaves the week open and arrives once after the receiver recovers",
  async () => {
    const monday = upcomingMonday(Date.now());
    const h = await recapOnBothChannels(monday);
    await h.startWithFinishedRun();
    await h.restart(() => {
      const now = Date.now();
      h.worker.insertFinishedRuns([{ startedAt: now - 3 * HOUR_MS, finishedAt: now - HOUR_MS }]);
    });
    h.respondToHook(500);
    await h.moveClockTo(monday.nineAt + 5 * MINUTE_MS);
    // One attempt and two quick retries, then the channel gives up for now.
    expect(
      h.hooks().map(({ status }) => status),
      h.detail(),
    ).toEqual([500, 500, 500]);
    expect(h.worker.logs).toContain(
      "webhook delivery of weekly recap failed: webhook answered HTTP 500",
    );
    expect(h.channel("webhook")?.last_recap_day, h.detail()).toBeNull();
    expect(h.channel("slack")?.last_recap_day, h.detail()).toBe(monday.localDay);

    h.respondToHook(200);
    await h.moveClockTo(monday.nineAt + 5 * MINUTE_MS + RETRY_GAP_MS);
    await h.moveClockTo(monday.nineAt + 9 * HOUR_MS);
    await h.laterTicks(1);
    expect(
      h.hooks().map(({ status }) => status),
      h.detail(),
    ).toEqual([500, 500, 500, 200]);
    const { recap: sent } = recapOf(h.hooks()[3]!.body);
    expect(sent.agentTimeMs, h.detail()).toBeGreaterThanOrEqual(2 * HOUR_MS);
    // Sent on the first try after the retry gap, not hours later.
    expect(Date.parse(sent.until), h.detail()).toBeLessThan(monday.nineAt + HOUR_MS);
    expect(h.channel("webhook")?.last_recap_day, h.detail()).toBe(monday.localDay);
    expect(h.slackTexts(), h.detail()).toHaveLength(1);
    expect(h.violations()).toEqual([]);
  },
  240_000,
);
