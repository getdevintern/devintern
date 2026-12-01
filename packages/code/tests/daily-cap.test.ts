import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { RunStore } from "../src/lib/state/run-recorder";
import {
  createDailyCapAdmission,
  dailyCapReason,
  localDayStart,
  nextLocalMidnight,
  readDailyCapStatus,
  readDailyUsage,
  staleRunAfterMs,
} from "../src/lib/worker/daily-cap";
import { AUTO_MERGE_WAITING_STEP } from "../src/lib/acquirers/auto-merge-watcher";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const MINUTE = 60_000;
/** 2026-03-10 15:00 local time. */
const NOW = new Date(2026, 2, 10, 15, 0).getTime();
const MIDNIGHT = new Date(2026, 2, 10).getTime();

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "daily-cap-"));
  dbPath = join(dir, "queue.db");
  new RunStore(dbPath);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function insertRun(startedAt: number, finishedAt: number | null, status: string): void {
  const db = new Database(dbPath);
  db.run("INSERT INTO runs (origin, status, started_at, finished_at) VALUES ('task', ?, ?, ?)", [
    status,
    startedAt,
    finishedAt,
  ]);
  db.close();
}

function usage(now = NOW, running: number[] = []) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return readDailyUsage(db, now, running);
  } finally {
    db.close();
  }
}

describe("local day boundaries", () => {
  test("day start and next midnight are local calendar midnights", () => {
    expect(localDayStart(NOW)).toBe(MIDNIGHT);
    expect(nextLocalMidnight(NOW)).toBe(new Date(2026, 2, 11).getTime());
    expect(localDayStart(MIDNIGHT)).toBe(MIDNIGHT);
    expect(nextLocalMidnight(MIDNIGHT - 1)).toBe(MIDNIGHT);
  });
});

describe("readDailyUsage", () => {
  test("counts today's settled runs except deferred ones, plus running jobs", () => {
    insertRun(MIDNIGHT + 60 * MINUTE, MIDNIGHT + 90 * MINUTE, "succeeded");
    insertRun(MIDNIGHT + 100 * MINUTE, MIDNIGHT + 110 * MINUTE, "failed");
    insertRun(MIDNIGHT + 120 * MINUTE, MIDNIGHT + 125 * MINUTE, "deferred");
    // Yesterday: not counted.
    insertRun(MIDNIGHT - 120 * MINUTE, MIDNIGHT - 60 * MINUTE, "succeeded");
    // In progress rows come from the caller's running list instead.
    insertRun(NOW - 10 * MINUTE, null, "in_progress");

    const result = usage(NOW, [NOW - 10 * MINUTE]);
    expect(result.runs).toBe(3);
    // 30 + 10 + 5 (deferred time was spent) + 10 running.
    expect(result.agentMinutes).toBe(55);
    expect(result.dayStart).toBe(MIDNIGHT);
    expect(result.resetsAt).toBe(new Date(2026, 2, 11).getTime());
  });

  test("a run spanning midnight counts only its minutes after midnight, and is not a run today", () => {
    insertRun(MIDNIGHT - 30 * MINUTE, MIDNIGHT + 20 * MINUTE, "succeeded");
    const result = usage();
    expect(result.runs).toBe(0);
    expect(result.agentMinutes).toBe(20);
  });

  test("a job running since before midnight counts its minutes since midnight only", () => {
    const result = usage(MIDNIGHT + 15 * MINUTE, [MIDNIGHT - 45 * MINUTE]);
    expect(result.runs).toBe(0);
    expect(result.agentMinutes).toBe(15);
  });

  test("the counts roll over at local midnight", () => {
    insertRun(NOW - 60 * MINUTE, NOW - 30 * MINUTE, "succeeded");
    expect(usage(NOW).runs).toBe(1);
    const tomorrow = new Date(2026, 2, 11, 0, 1).getTime();
    expect(usage(tomorrow)).toMatchObject({ runs: 0, agentMinutes: 0 });
  });
});

describe("dailyCapReason", () => {
  const base = { dayStart: MIDNIGHT, resetsAt: new Date(2026, 2, 11).getTime() };

  test("null without caps or while both have room", () => {
    expect(dailyCapReason({}, { ...base, runs: 100, agentMinutes: 1000 })).toBeNull();
    expect(
      dailyCapReason(
        { maxRunsPerDay: 5, maxAgentMinutesPerDay: 60 },
        { ...base, runs: 4, agentMinutes: 59 },
      ),
    ).toBeNull();
  });

  test("names every reached cap and the reset time", () => {
    expect(
      dailyCapReason(
        { maxRunsPerDay: 5, maxAgentMinutesPerDay: 60 },
        { ...base, runs: 5, agentMinutes: 61 },
      ),
    ).toBe(
      "daily cap reached: 5/5 runs (max_runs_per_day), 61/60 agent minutes (max_agent_minutes_per_day); new jobs wait until 00:00 local time",
    );
  });
});

describe("createDailyCapAdmission", () => {
  test("holds once today's runs reach the cap and releases after midnight", () => {
    insertRun(NOW - 60 * MINUTE, NOW - 50 * MINUTE, "succeeded");
    let now = NOW;
    let caps: { maxRunsPerDay?: number } = { maxRunsPerDay: 2 };
    const probe = createDailyCapAdmission({ dbPath, caps: () => caps, now: () => now });

    expect(probe([])).toBeNull();
    // A running job counts before its run record is written.
    expect(probe([NOW - MINUTE])).toContain("2/2 runs");
    // Raising the cap (config reload) frees admission at once.
    caps = { maxRunsPerDay: 3 };
    expect(probe([NOW - MINUTE])).toBeNull();
    caps = { maxRunsPerDay: 1 };
    expect(probe([])).toContain("1/1 runs");
    now = new Date(2026, 2, 11, 0, 0, 1).getTime();
    expect(probe([])).toBeNull();
  });

  test("never reads the database without caps", () => {
    const probe = createDailyCapAdmission({ dbPath: join(dir, "missing.db"), caps: () => ({}) });
    expect(probe([])).toBeNull();
  });
});

describe("readDailyCapStatus", () => {
  test("reads caps from workspace.toml and in-progress runs from the DB", () => {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[workspace.execution]
max_runs_per_day = 2

[defaults]
tracker = "markdown"
`,
    );
    insertRun(NOW - 60 * MINUTE, NOW - 50 * MINUTE, "succeeded");
    insertRun(NOW - 5 * MINUTE, null, "in_progress");
    expect(readDailyCapStatus(dir, dbPath, NOW)).toMatchObject({
      maxRunsPerDay: 2,
      runs: 2,
      agentMinutes: 15,
      reached: expect.stringContaining("2/2 runs"),
    });
  });

  test("skips in-progress records with no recent activity (crashed runs)", () => {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[workspace.execution]\nmax_agent_minutes_per_day = 60\n\n[defaults]\ntracker = "markdown"\n`,
    );
    // Left by a crash three days ago, and by a hand run that died this morning.
    insertRun(NOW - 3 * 24 * 60 * MINUTE, null, "in_progress");
    insertRun(NOW - staleRunAfterMs() - MINUTE, null, "in_progress");
    const status = readDailyCapStatus(dir, dbPath, NOW);
    expect(status).toMatchObject({ runs: 0, agentMinutes: 0 });
    expect(status?.reached).toBeUndefined();
  });

  test("a long run with a recent step still counts as running", () => {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[workspace.execution]\nmax_runs_per_day = 5\n\n[defaults]\ntracker = "markdown"\n`,
    );
    const startedAt = NOW - staleRunAfterMs() - 10 * MINUTE;
    const db = new Database(dbPath);
    db.run(
      `INSERT INTO runs (origin, status, started_at, step, step_started_at, step_active)
       VALUES ('task', 'in_progress', ?, 'review', ?, 1)`,
      [startedAt, NOW - 5 * MINUTE],
    );
    db.close();
    expect(readDailyCapStatus(dir, dbPath, NOW)).toMatchObject({
      runs: 1,
      agentMinutes: Math.floor((NOW - startedAt) / MINUTE),
    });
  });

  test("auto-merge checks still waiting for a slot are not running", () => {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[workspace.execution]\nmax_runs_per_day = 1\n\n[defaults]\ntracker = "markdown"\n`,
    );
    insertRun(NOW - 60 * MINUTE, NOW - 50 * MINUTE, "succeeded");
    const db = new Database(dbPath);
    db.run(
      `INSERT INTO runs (origin, status, started_at, step, step_started_at, step_active)
       VALUES ('auto_merge', 'in_progress', ?1, ?2, ?1, 1)`,
      [NOW - 5 * MINUTE, AUTO_MERGE_WAITING_STEP],
    );
    db.close();
    expect(readDailyCapStatus(dir, dbPath, NOW)).toMatchObject({ runs: 1, agentMinutes: 10 });
  });

  test("null when no cap is configured", () => {
    writeFileSync(join(dir, "workspace.toml"), `[defaults]\ntracker = "markdown"\n`);
    expect(readDailyCapStatus(dir, dbPath, NOW)).toBeNull();
  });
});

describe("supervisor daily cap", () => {
  function request(id: string, run: () => Promise<void>) {
    return {
      id,
      source: "test",
      repo: "web",
      kind: "task" as const,
      checkoutClass: "task_worktree" as const,
      run,
    };
  }

  test("holds queued jobs with waitingOn daily-cap and starts them once the cap clears", async () => {
    let capped = true;
    const changes: (string | null)[] = [];
    const supervisor = createTaskSupervisor(
      { maxConcurrency: 2, maxConcurrencyPerRepo: 2 },
      {
        dailyCap: () => (capped ? "daily cap reached: 5/5 runs" : null),
        onDailyCapChange: (reason) => changes.push(reason),
        backpressureRetryMs: 5,
      },
    );
    let started = false;
    const job = supervisor.schedule(
      request("held", async () => {
        started = true;
      }),
    );
    expect(started).toBe(false);
    expect(supervisor.queuedJobs?.()).toMatchObject([
      { id: "held", waitingOn: "daily-cap", blockReason: "daily cap reached: 5/5 runs" },
    ]);
    expect(changes).toEqual(["daily cap reached: 5/5 runs"]);
    capped = false;
    await Promise.race([
      job,
      Bun.sleep(500).then(() => {
        throw new Error("the queued job did not start after the cap cleared");
      }),
    ]);
    expect(started).toBe(true);
    expect(changes).toEqual(["daily cap reached: 5/5 runs", null]);
  });

  test("re-checks the cap after each admission within one pump", async () => {
    const releases: Array<() => void> = [];
    const started: string[] = [];
    const supervisor = createTaskSupervisor(
      { maxConcurrency: 4, maxConcurrencyPerRepo: 4 },
      // Cap of two jobs, counting only the running ones.
      { dailyCap: (running) => (running.length >= 2 ? "daily cap reached" : null) },
    );
    const jobs = ["a", "b", "c"].map((id) =>
      supervisor.schedule(
        request(id, () => {
          started.push(id);
          return new Promise<void>((resolve) => releases.push(resolve));
        }),
      ),
    );
    expect(started).toEqual(["a", "b"]);
    expect(supervisor.queuedJobs?.()).toMatchObject([{ id: "c", waitingOn: "daily-cap" }]);
    // Running jobs are never interrupted; c starts once one finishes.
    releases[0]!();
    await jobs[0];
    expect(started).toEqual(["a", "b", "c"]);
    releases[1]!();
    releases[2]!();
    await Promise.all(jobs);
  });

  test("a throwing probe fails open", async () => {
    const supervisor = createTaskSupervisor(
      { maxConcurrency: 1, maxConcurrencyPerRepo: 1 },
      {
        dailyCap: () => {
          throw new Error("broken reader");
        },
      },
    );
    let started = false;
    await supervisor.schedule(
      request("runs", async () => {
        started = true;
      }),
    );
    expect(started).toBe(true);
  });
});

describe("config", () => {
  test("parses the caps and leaves them unset by default", () => {
    const config = parseWorkspaceConfig(`
[workspace.execution]
max_runs_per_day = 20
max_agent_minutes_per_day = 480

[defaults]
tracker = "markdown"
`);
    expect(config.workspace.execution).toMatchObject({
      maxRunsPerDay: 20,
      maxAgentMinutesPerDay: 480,
    });
    const defaults = parseWorkspaceConfig(`[defaults]\ntracker = "markdown"\n`);
    expect(defaults.workspace.execution.maxRunsPerDay).toBeUndefined();
    expect(defaults.workspace.execution.maxAgentMinutesPerDay).toBeUndefined();
  });

  test("rejects non-positive or non-integer caps", () => {
    for (const [key, value] of [
      ["max_runs_per_day", "0"],
      ["max_runs_per_day", "1.5"],
      ["max_agent_minutes_per_day", "-3"],
      ["max_agent_minutes_per_day", '"60"'],
    ]) {
      expect(() =>
        parseWorkspaceConfig(`
[workspace.execution]
${key} = ${value}

[defaults]
tracker = "markdown"
`),
      ).toThrow(new RegExp(`${key} must be a positive integer`));
    }
  });
});
