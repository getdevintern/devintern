/**
 * `[workspace.execution]` daily caps hold new jobs, fully offline.
 *
 * A real `devintern worker` runs with `max_runs_per_day = 1`. The first
 * injected task runs; the second is claimed but never reaches the agent, the
 * worker log says why, `GET /api/queue` lists it as waiting on the cap, and
 * `worker status --json` reports the day's count.
 * Raising the cap in `workspace.toml` (no restart) releases the held task. A
 * second case proves the cap also holds a scheduled automation's run and that
 * `GET /api/queue` then reports `waitingOn: "daily-cap"`, and that the count
 * survives a worker restart (it comes from run history). A third cancels a held
 * task from the dashboard API, which settles it without raising the cap. A
 * fourth does the hold and release for `max_agent_minutes_per_day`, with the
 * day's earlier run records inserted while the worker is stopped.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  dashboardBaseUrl,
  dashboardWriteHeaders,
  waitForDashboardHealth,
} from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const CAP_LOG = /pausing new jobs: daily cap reached: 1\/1 runs \(max_runs_per_day\)/;
const RELEASE_LOG = /no jobs are waiting on the daily cap any more/;
/** Long enough that a held task would have started if the cap did not hold it. */
const QUIET_MS = 4_000;

type CapKey = "max_runs_per_day" | "max_agent_minutes_per_day";

/** Set a daily cap in the generated `[workspace.execution]` table. */
function setCap(worker: WorkerFixture, key: CapKey, value: number): void {
  const file = join(worker.workspaceDir, "workspace.toml");
  const toml = readFileSync(file, "utf8").replace(new RegExp(`^${key} = .*\n`, "m"), "");
  writeFileSync(
    file,
    toml.replace('isolation = "best_effort_host"\n', (line) => `${line}${key} = ${value}\n`),
  );
}

interface DailyCapReport {
  maxRunsPerDay?: number;
  maxAgentMinutesPerDay?: number;
  runs: number;
  agentMinutes: number;
  reached?: string;
}

async function dailyCap(worker: WorkerFixture): Promise<DailyCapReport> {
  const result = await worker.runCli(["worker", "status", "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  const body = JSON.parse(result.stdout) as { dailyCap?: DailyCapReport };
  expect(body.dailyCap, result.stdout).toBeDefined();
  return body.dailyCap!;
}

interface QueueEntry {
  taskKey?: string;
  waitingOn?: string;
  blockReason?: string;
  automationId?: string;
}

async function queueItems(baseUrl: string): Promise<QueueEntry[]> {
  const response = await fetch(`${baseUrl}/api/queue`);
  return ((await response.json()) as { items: QueueEntry[] }).items;
}

function diagnostics(worker: WorkerFixture): string {
  return [
    `runs: ${JSON.stringify(worker.runRecords())}`,
    `agent: ${JSON.stringify(worker.agentInvocations())}`,
    `tasks: ${JSON.stringify(worker.injectedRows())}`,
    worker.tail(),
  ].join("\n");
}

cliTest(
  "max_runs_per_day holds the next injected task until the cap is raised on reload",
  async () => {
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-daily-cap-",
      dashboard: { port, tailscaleAutodetect: false },
    });
    try {
      await worker.prepare();
      setCap(worker, "max_runs_per_day", 1);
      const first = await worker.addTask({
        title: "Daily cap first",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, {
        assertAlive: () => {
          if (!worker.running) throw new Error(`worker exited\n${worker.tail()}`);
        },
        describe: () => worker.tail(),
      });

      const firstSettled = await worker.waitForSettled(first.id);
      expect(firstSettled.task.status, diagnostics(worker)).toBe("done");
      expect(firstSettled.runs, diagnostics(worker)).toHaveLength(1);
      expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(1);

      const second = await worker.addTask({
        title: "Daily cap second",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      await worker.waitForOutput(CAP_LOG, 30_000, "the daily cap pause line");

      // Held: still in flight, no run record, and the agent never started.
      const quietUntil = Date.now() + QUIET_MS;
      while (Date.now() < quietUntil) {
        const row = worker.injectedTask(second.id);
        expect(row?.status, diagnostics(worker)).not.toBe("done");
        expect(row?.status, diagnostics(worker)).not.toBe("failed");
        expect(worker.runRecords(second.task_key), diagnostics(worker)).toHaveLength(0);
        expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(1);
        expect(worker.running, diagnostics(worker)).toBe(true);
        await Bun.sleep(200);
      }
      const held = await dailyCap(worker);
      expect(held.maxRunsPerDay).toBe(1);
      expect(held.runs).toBe(1);
      expect(worker.logs).not.toMatch(RELEASE_LOG);
      const listed = (await queueItems(baseUrl)).filter((item) => item.taskKey === second.task_key);
      expect(listed, diagnostics(worker)).toHaveLength(1);
      expect(listed[0]?.waitingOn).toBe("daily-cap");
      expect(listed[0]?.blockReason).toMatch(/daily cap reached: 1\/1 runs \(max_runs_per_day\)/);

      // Raising the cap applies on reload, without a restart.
      setCap(worker, "max_runs_per_day", 5);
      await worker.waitForOutput(RELEASE_LOG, 30_000, "the daily cap release line");
      const secondSettled = await worker.waitForSettled(second.id);
      expect(secondSettled.task.status, diagnostics(worker)).toBe("done");
      expect(secondSettled.runs, diagnostics(worker)).toHaveLength(1);
      expect(secondSettled.runs[0]?.status).toBe("succeeded");
      expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(2);
      expect(await dailyCap(worker)).toMatchObject({ maxRunsPerDay: 5, runs: 2 });
      expect((await queueItems(baseUrl)).map((item) => item.taskKey)).not.toContain(
        second.task_key,
      );
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "max_runs_per_day holds an automation run, lists it as waitingOn daily-cap, and survives a restart",
  async () => {
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-daily-cap-auto-",
      dashboard: { port, tailscaleAutodetect: false },
      automations: [
        {
          id: "capped",
          cron: "0 0 1 1 *",
          prompt: "Change the greeting to Hello, world! and run bun test.",
          repo: "fixture",
        },
      ],
    });
    try {
      await worker.prepare();
      setCap(worker, "max_runs_per_day", 1);
      const first = await worker.addTask({
        title: "Daily cap uses the budget",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, {
        assertAlive: () => {
          if (!worker.running) throw new Error(`worker exited\n${worker.tail()}`);
        },
        describe: () => worker.tail(),
      });
      expect((await worker.waitForSettled(first.id)).task.status, diagnostics(worker)).toBe("done");

      // The route answers only once the run is admitted, which the cap
      // prevents, so the request is left pending and dropped with the worker.
      void fetch(`${baseUrl}/api/automations/capped/run`, {
        method: "POST",
        headers: dashboardWriteHeaders(baseUrl),
        body: "{}",
      }).catch(() => undefined);
      await worker.waitForOutput(CAP_LOG, 30_000, "the daily cap pause line");

      let queued: QueueEntry | undefined;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && queued === undefined) {
        queued = (await queueItems(baseUrl)).find((entry) => entry.automationId === "capped");
        if (queued === undefined) await Bun.sleep(250);
      }
      expect(queued, diagnostics(worker)).toBeDefined();
      expect(queued?.waitingOn).toBe("daily-cap");
      expect(queued?.blockReason).toMatch(/daily cap reached: 1\/1 runs \(max_runs_per_day\)/);
      expect(worker.runRecords().filter((run) => run.automation_id === "capped")).toHaveLength(0);
      expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(1);

      // The count comes from run history, so a restart keeps holding.
      await worker.stop();
      worker.start();
      await worker.waitForReady();
      expect((await dailyCap(worker)).runs).toBe(1);
      expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(1);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "cancelling a task held by max_runs_per_day settles it cancelled without raising the cap",
  async () => {
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-daily-cap-cancel-",
      dashboard: { port, tailscaleAutodetect: false },
    });
    try {
      await worker.prepare();
      setCap(worker, "max_runs_per_day", 1);
      const first = await worker.addTask({
        title: "Daily cap uses the budget",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, {
        assertAlive: () => {
          if (!worker.running) throw new Error(`worker exited\n${worker.tail()}`);
        },
        describe: () => worker.tail(),
      });
      expect((await worker.waitForSettled(first.id)).task.status, diagnostics(worker)).toBe("done");

      const held = await worker.addTask({
        title: "Daily cap cancelled",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      await worker.waitForOutput(CAP_LOG, 30_000, "the daily cap pause line");

      const response = await fetch(`${baseUrl}/api/tasks/${held.task_key}/cancel`, {
        method: "POST",
        headers: dashboardWriteHeaders(baseUrl),
        body: "{}",
      });
      expect([200, 202], await response.text()).toContain(response.status);
      await worker.waitForOutput(RELEASE_LOG, 30_000, "the daily cap release line");
      const deadline = Date.now() + 30_000;
      while (worker.injectedTask(held.id)?.status === "running" && Date.now() < deadline) {
        await Bun.sleep(200);
      }

      expect(worker.injectedTask(held.id)?.status, diagnostics(worker)).toBe("cancelled");
      expect(worker.runRecords(held.task_key), diagnostics(worker)).toHaveLength(0);
      expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(1);
      expect(await dailyCap(worker)).toMatchObject({ maxRunsPerDay: 1, runs: 1 });
      expect((await queueItems(baseUrl)).map((item) => item.taskKey)).not.toContain(held.task_key);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * A fixed-offset zone in which it is about noon now, and the last local
 * midnight there. The day's budget is counted from the worker's local
 * midnight, so pinning the zone means a run started around the host's midnight
 * neither lacks room for today's records nor sees the count reset mid-test.
 */
function noonZone(now: number): { timeZone: string; midnight: number } {
  const offsetHours = 12 - new Date(now).getUTCHours();
  const offsetMs = offsetHours * HOUR_MS;
  // `Etc/GMT` names invert the sign: `Etc/GMT-3` is UTC+3.
  const timeZone = offsetHours > 0 ? `Etc/GMT-${offsetHours}` : `Etc/GMT+${-offsetHours}`;
  const day = 24 * HOUR_MS;
  return { timeZone, midnight: Math.floor((now + offsetMs) / day) * day - offsetMs };
}

cliTest(
  "max_agent_minutes_per_day holds a task once today's recorded run time has used the budget",
  async () => {
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-daily-minutes-",
      dashboard: { port, tailscaleAutodetect: false },
    });
    const { timeZone, midnight } = noonZone(Date.now());
    worker.env.TZ = timeZone;
    const waitUntilReady = async (): Promise<void> => {
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, {
        assertAlive: () => {
          if (!worker.running) throw new Error(`worker exited\n${worker.tail()}`);
        },
        describe: () => worker.tail(),
      });
    };
    try {
      await worker.prepare();
      setCap(worker, "max_agent_minutes_per_day", 60);
      // With the budget unused the cap admits work.
      const first = await worker.addTask({
        title: "Agent minutes unused",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      await waitUntilReady();
      expect((await worker.waitForSettled(first.id)).task.status, diagnostics(worker)).toBe("done");
      await worker.stop();

      // 10 minutes of the run across midnight and the 50 after it make 60.
      // The 10 hours before midnight must not count.
      worker.insertFinishedRuns([
        { startedAt: midnight - 11 * HOUR_MS, finishedAt: midnight - HOUR_MS },
        { startedAt: midnight - 30 * MINUTE_MS, finishedAt: midnight + 10 * MINUTE_MS },
        { startedAt: midnight + HOUR_MS, finishedAt: midnight + HOUR_MS + 50 * MINUTE_MS },
      ]);
      const held = await worker.addTask({
        title: "Agent minutes held",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      await waitUntilReady();

      const reason =
        /daily cap reached: 60\/60 agent minutes \(max_agent_minutes_per_day\); new jobs wait until 00:00 local time/;
      await worker.waitForOutput(reason, 30_000, "the agent-minutes pause line");
      const quietUntil = Date.now() + QUIET_MS;
      while (Date.now() < quietUntil) {
        expect(worker.runRecords(held.task_key), diagnostics(worker)).toHaveLength(0);
        expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(1);
        expect(worker.running, diagnostics(worker)).toBe(true);
        await Bun.sleep(200);
      }
      const status = await dailyCap(worker);
      expect(status).toMatchObject({ maxAgentMinutesPerDay: 60, agentMinutes: 60 });
      expect(status.reached).toMatch(reason);
      const listed = (await queueItems(baseUrl)).filter((item) => item.taskKey === held.task_key);
      expect(listed, diagnostics(worker)).toHaveLength(1);
      expect(listed[0]?.waitingOn).toBe("daily-cap");
      expect(listed[0]?.blockReason).toMatch(reason);

      // Raising the cap applies on reload, without a restart.
      setCap(worker, "max_agent_minutes_per_day", 120);
      await worker.waitForOutput(RELEASE_LOG, 30_000, "the daily cap release line");
      const settled = await worker.waitForSettled(held.id);
      expect(settled.task.status, diagnostics(worker)).toBe("done");
      expect(settled.runs, diagnostics(worker)).toHaveLength(1);
      expect(settled.runs[0]?.status).toBe("succeeded");
      expect(worker.agentInvocations(), diagnostics(worker)).toHaveLength(2);
      expect(await dailyCap(worker)).toMatchObject({ maxAgentMinutesPerDay: 120 });
      expect((await queueItems(baseUrl)).map((item) => item.taskKey)).not.toContain(held.task_key);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
