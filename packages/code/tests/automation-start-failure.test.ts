import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { scheduleMissed } from "../src/lib/advisor/checks/schedule-missed";
import { AdvisorData } from "../src/lib/advisor/data";
import { AutomationAcquirer, spawnAutomationProcess } from "../src/lib/automation/acquirer";
import type { AutomationConfig } from "../src/lib/automation/config";
import { AutomationStateStore } from "../src/lib/automation/state";
import { START_RETRY_DELAY_MS } from "../src/lib/automation/start-failure";
import { catchUpJitterMs } from "../src/lib/automation/usage-limit-catch-up";
import { RunStore } from "../src/lib/state/run-recorder";
import { JobNotStartedError } from "../src/lib/worker/supervisor";

const HOUR = 3_600_000;

describe("automation start failures", () => {
  const cleanup: string[] = [];
  afterEach(() => {
    for (const path of cleanup.splice(0)) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    }
  });

  function dbPath(): string {
    const path = join(tmpdir(), `acq-start-failure-${Date.now()}-${Math.random()}.db`);
    cleanup.push(path);
    return path;
  }

  const daily = (): AutomationConfig => ({
    id: "log-triage",
    enabled: true,
    prompt: "p",
    interval: "24h",
    intervalMs: 24 * HOUR,
  });

  function build(path: string, now: { value: number }, resolve: () => Promise<never>) {
    return new AutomationAcquirer({
      automations: [daily()],
      dbPath: path,
      now: () => now.value,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      harnessBlockedUntil: () => null,
      resolveContext: resolve,
    });
  }

  function readState(path: string) {
    const store = new AutomationStateStore(path);
    try {
      return store.get("log-triage");
    } finally {
      store.close();
    }
  }

  function readRuns(path: string) {
    const store = new RunStore(path);
    try {
      return store.listRuns({ automationId: "log-triage" });
    } finally {
      store.close();
    }
  }

  test("a fetch failure records a failed run and queues one catch-up", async () => {
    const path = dbPath();
    const now = { value: Date.now() };
    let attempts = 0;
    const acquirer = build(path, now, async () => {
      attempts++;
      throw new Error('Failed to fetch repo "devintern": Failed to connect to github.com:443');
    });
    const error = spyOn(console, "error").mockImplementation(() => {});
    spyOn(console, "log").mockImplementation(() => {});
    try {
      await acquirer.start();
      const firstDue = readState(path)!.nextDueAt;
      now.value = firstDue;
      await acquirer.tick();
      expect(attempts).toBe(1);

      const runs = readRuns(path);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "failed", origin: "scheduled" });
      expect(runs[0]!.outcomeReason).toContain("could not start");
      expect(runs[0]!.outcomeReason).toContain("Failed to fetch repo");

      const retryAt = firstDue + START_RETRY_DELAY_MS + catchUpJitterMs("log-triage");
      const state = readState(path)!;
      expect(state.nextDueAt).toBe(retryAt);
      expect(state.nextDueAt).toBeLessThan(firstDue + 24 * HOUR);
      expect(state.leaseOwner).toBeUndefined();
      expect(error.mock.calls.flat().join("\n")).toContain("retrying at");

      // The catch-up fails too: no further retry before the next occurrence.
      now.value = retryAt;
      await acquirer.tick();
      expect(attempts).toBe(2);
      expect(readRuns(path)).toHaveLength(2);
      const after = readState(path)!;
      expect(after.nextDueAt).toBeGreaterThan(retryAt + 12 * HOUR);
      expect(after.catchUpPending).toBe(false);

      now.value = retryAt + HOUR;
      await acquirer.tick();
      expect(attempts).toBe(2);
    } finally {
      await acquirer.stop();
      error.mockRestore();
    }
  });

  /** What the advisor says about the schedule at `at`. */
  function missed(path: string, at: number) {
    const db = new Database(path, { readonly: true });
    try {
      const { id, interval, intervalMs } = daily();
      const schedule = { id, runKey: id, kind: "automation" as const };
      const data = new AdvisorData(db, at, [{ ...schedule, schedule: { interval, intervalMs } }]);
      const result = scheduleMissed.run(data);
      return "findings" in result ? result.findings[0] : undefined;
    } finally {
      db.close();
    }
  }

  test("the advisor counts a failed occurrence and its failed catch-up once", async () => {
    const path = dbPath();
    // Runs are recorded at the real time, so the schedule starts in the past.
    const now = { value: Date.now() - 4 * 24 * HOUR };
    const acquirer = build(path, now, async () => {
      throw new Error("cannot fetch");
    });
    const error = spyOn(console, "error").mockImplementation(() => {});
    spyOn(console, "log").mockImplementation(() => {});
    try {
      await acquirer.start();
      for (const occurrence of [1, 2]) {
        for (const attempt of [1, 2]) {
          now.value = readState(path)!.nextDueAt;
          await acquirer.tick();
          expect(readRuns(path)).toHaveLength((occurrence - 1) * 2 + attempt);
        }
        const finding = missed(path, Date.now());
        expect(finding?.metric.value).toBe(occurrence);
        expect(finding?.detail).toStartWith(`${occurrence} occurrence`);
      }
      expect(readRuns(path).map((run) => run.attempt)).toEqual([2, undefined, 2, undefined]);
    } finally {
      await acquirer.stop();
      error.mockRestore();
    }
  });

  test("a failed usage-limit catch-up is the first attempt at its occurrence", async () => {
    const path = dbPath();
    const now = { value: Date.now() - 4 * 24 * HOUR };
    let blockedUntil: number | null = null;
    const acquirer = new AutomationAcquirer({
      automations: [daily()],
      dbPath: path,
      now: () => now.value,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      harnessBlockedUntil: () => blockedUntil,
      resolveContext: async () => {
        throw new Error("cannot fetch");
      },
    });
    for (const method of ["error", "log", "warn"] as const) {
      spyOn(console, method).mockImplementation(() => {});
    }
    try {
      await acquirer.start();
      now.value = readState(path)!.nextDueAt;
      blockedUntil = now.value + HOUR;
      await acquirer.tick();
      expect(readState(path)).toMatchObject({ catchUpPending: true, deferredUntil: blockedUntil });
      blockedUntil = null;
      now.value = readState(path)!.nextDueAt;
      await acquirer.tick();
      expect(readRuns(path).map((run) => run.attempt)).toEqual([undefined]);
    } finally {
      await acquirer.stop();
    }
  });

  test("no catch-up is queued when it would not come before the next occurrence", async () => {
    const path = dbPath();
    const now = { value: Date.now() };
    const span = START_RETRY_DELAY_MS + catchUpJitterMs("log-triage");
    const acquirer = new AutomationAcquirer({
      automations: [{ ...daily(), interval: "10m", intervalMs: span }],
      dbPath: path,
      now: () => now.value,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      harnessBlockedUntil: () => null,
      resolveContext: async () => {
        throw new Error("ENOSPC");
      },
    });
    spyOn(console, "error").mockImplementation(() => {});
    spyOn(console, "log").mockImplementation(() => {});
    try {
      await acquirer.start();
      now.value = readState(path)!.nextDueAt;
      await acquirer.tick();
      expect(readRuns(path)).toHaveLength(1);
      expect(readState(path)!.catchUpPending).toBe(false);
      expect(readState(path)!.nextDueAt).toBe(now.value + span);
    } finally {
      await acquirer.stop();
    }
  });

  test("JobNotStartedError restores the occurrence and records no run", async () => {
    const path = dbPath();
    const now = { value: Date.now() };
    const acquirer = build(path, now, async () => {
      throw new JobNotStartedError("held");
    });
    spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "warn").mockImplementation(() => {});
    try {
      await acquirer.start();
      const due = readState(path)!.nextDueAt;
      now.value = due;
      await acquirer.tick();
      expect(readState(path)!.nextDueAt).toBe(due);
      expect(readRuns(path)).toHaveLength(0);
    } finally {
      await acquirer.stop();
    }
  });

  test("a child that exits before recording its run still yields a failed run", async () => {
    const path = dbPath();
    // Create the queue database (and its runs table) without any run.
    new RunStore(path).close();
    const run = spawnAutomationProcess(process.execPath, ["-e", "process.exit(1)"], {
      cwd: tmpdir(),
      env: {
        ...process.env,
        WEBHOOK_QUEUE_DB: path,
        DEVINTERN_AUTOMATION_ID: "log-triage",
        DEVINTERN_RUN_ORIGIN: "scheduled",
      },
    });
    expect(await run.completion).toBe(false);
    const runs = readRuns(path);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "failed", origin: "scheduled" });
    expect(runs[0]!.outcomeReason).toContain("exit code 1");
  });

  test("a child that exits cleanly without a run records nothing", async () => {
    const path = dbPath();
    new RunStore(path).close();
    const run = spawnAutomationProcess(process.execPath, ["-e", "process.exit(0)"], {
      cwd: tmpdir(),
      env: { ...process.env, WEBHOOK_QUEUE_DB: path, DEVINTERN_AUTOMATION_ID: "log-triage" },
    });
    expect(await run.completion).toBe(true);
    expect(readRuns(path)).toHaveLength(0);
  });
});
