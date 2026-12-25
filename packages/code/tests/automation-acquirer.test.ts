import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  statSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  AUTOMATION_ID_ENV,
  AUTOMATION_ORIGIN_ENV,
  AutomationAcquirer,
  MANUAL_ORIGIN_ENV_VALUE,
  MAX_TIMER_DELAY_MS,
  automationRunEnv,
  defaultHarnessBlockedUntil,
  nextAutomationDue,
  resolveAutomationRunArgs,
  spawnAutomationProcess,
} from "../src/lib/automation/acquirer";
import { writeAutomationTaskFile } from "../src/lib/automation/task-file";
import { automationTaskArgs } from "../src/lib/automation/config";
import { spawnEstimationSweep } from "../src/lib/automation/estimation-acquirer";
import { AutomationStateStore } from "../src/lib/automation/state";
import type { AutomationConfig } from "../src/lib/automation/config";
import { ADMISSION_HOLD_RECHECK_MS } from "../src/lib/automation/admission-hold";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import type { TaskSupervisor } from "../src/lib/worker/supervisor";
import { withSupervisorSlot } from "../src/lib/workspace/worker-scheduled-acquirers";
import { resetWorkerFailover, startWorkerFailover } from "../src/lib/worker/failover";
import { harnessBlockedReason } from "../src/lib/worker/harness-block";
import { RUN_OUTCOME_FILE_ENV, runCompletionMessage } from "../src/lib/worker/run-outcome-protocol";
import {
  HARNESS_UNAVAILABLE_EXIT_CODE,
  USAGE_LIMIT_FILE_ENV,
  WORKER_CHILD_ENV,
} from "../src/lib/worker/usage-limit-protocol";

describe("AutomationAcquirer", () => {
  describe("resolveAutomationRunArgs", () => {
    const automation = (openPr: boolean): AutomationConfig => ({
      id: "x",
      enabled: true,
      prompt: "p",
      interval: "1h",
      intervalMs: 3_600_000,
      openPr,
    });

    test("the per-automation policy resolver wins over the shared defaults", () => {
      const automationOn = automation(true);
      const automationOff = automation(false);
      const options = {
        extraArgs: ["--create-pr"],
        automationArgs: (a: AutomationConfig) => automationTaskArgs(a, ["--create-pr"]),
      };
      expect(resolveAutomationRunArgs(automationOn, options)).toEqual([
        "--create-pr",
        "--skip-clarity-check",
      ]);
      expect(resolveAutomationRunArgs(automationOff, options)).toEqual([
        "--no-git",
        "--skip-clarity-check",
      ]);
    });

    test("falls back to the shared flags with the open_pr policy applied", () => {
      expect(
        resolveAutomationRunArgs(automation(true), { extraArgs: () => ["--auto-review"] }),
      ).toEqual(["--auto-review", "--create-pr", "--skip-clarity-check"]);
      expect(resolveAutomationRunArgs(automation(false), {})).toEqual([
        "--no-git",
        "--skip-clarity-check",
      ]);
    });

    test("the fallback strips PR flags from custom extraArgs when open_pr is off", () => {
      expect(
        resolveAutomationRunArgs(automation(false), {
          extraArgs: () => ["--create-pr", "--auto-review"],
        }),
      ).toEqual(["--no-git", "--skip-clarity-check"]);
    });
  });

  const dbPaths: string[] = [];
  afterEach(() => {
    resetWorkerFailover();
    for (const path of dbPaths.splice(0)) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    }
  });

  test("calculates future cron and interval due times", () => {
    const after = new Date("2026-08-21T12:34:00Z").getTime();
    const interval: AutomationConfig = {
      id: "i",
      enabled: true,
      prompt: "p",
      interval: "15m",
      intervalMs: 900_000,
    };
    const cron: AutomationConfig = {
      id: "c",
      enabled: true,
      prompt: "p",
      cron: "*/5 * * * *",
    };
    expect(nextAutomationDue(interval, after)).toBe(after + 900_000);
    expect(nextAutomationDue(cron, after)).toBeGreaterThan(after);
  });

  describe("harness usage-limit gate", () => {
    const hourly = (extra: Partial<AutomationConfig> = {}): AutomationConfig => ({
      id: "hourly",
      enabled: true,
      prompt: "p",
      interval: "1h",
      intervalMs: 3_600_000,
      ...extra,
    });

    function build(blockedUntil: number | null, now: { value: number }) {
      const dbPath = join(tmpdir(), `acquirer-gate-${Date.now()}-${Math.random()}.db`);
      dbPaths.push(dbPath);
      let spawned = 0;
      let resolved = 0;
      const acquirer = new AutomationAcquirer({
        automations: [hourly()],
        dbPath,
        now: () => now.value,
        setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimer: () => {},
        harnessBlockedUntil: () => blockedUntil,
        resolveContext: async () => {
          resolved++;
          return { cwd: tmpdir(), env: {}, release: () => {} };
        },
        spawnRun: () => {
          spawned++;
          return { completion: Promise.resolve(true), terminate: () => {} };
        },
        spawnManualRun: () => {
          spawned++;
          return { completion: Promise.resolve(true), terminate: () => {} };
        },
      });
      return { acquirer, dbPath, counts: () => ({ spawned, resolved }) };
    }

    test("skips due occurrences and advances the cursor while the chain is exhausted", async () => {
      const now = { value: 0 };
      const { acquirer, dbPath, counts } = build(10 * 3_600_000, now);
      await acquirer.start();
      now.value = 3_600_000;
      await acquirer.tick();
      expect(counts()).toEqual({ spawned: 0, resolved: 0 });
      const store = new AutomationStateStore(dbPath);
      expect(store.get("hourly")?.nextDueAt).toBe(2 * 3_600_000);
      expect(store.get("hourly")?.leaseOwner).toBeUndefined();
      store.close();
      await acquirer.stop();
    });

    test("rejects manual runs while the chain is exhausted", async () => {
      const now = { value: 0 };
      const { acquirer, counts } = build(10 * 3_600_000, now);
      await acquirer.start();
      const outcome = await acquirer.triggerManual("hourly");
      expect(outcome.ok).toBe(false);
      expect(!outcome.ok && outcome.reason).toContain("no agent harness is available");
      expect(counts().spawned).toBe(0);
      await acquirer.stop();
    });

    test("runs normally when a harness is available", async () => {
      const now = { value: 0 };
      const { acquirer, dbPath, counts } = build(null, now);
      await acquirer.start();
      now.value = 3_600_000;
      await acquirer.tick();
      expect(counts()).toEqual({ spawned: 1, resolved: 1 });
      const db = new Database(dbPath, { readonly: true });
      expect(
        db.query("SELECT registered_at, last_started_at FROM automation_schedules").get(),
      ).toEqual({ registered_at: 0, last_started_at: 3_600_000 });
      db.close();
      await acquirer.stop();
    });

    test("default gate reads the worker failover chain and pinned-harness windows", async () => {
      const { defaultHarnessBlockedUntil } = await import("../src/lib/automation/acquirer");
      await startWorkerFailover({ raw: "codex", checkInstalled: false, log: () => {} });
      expect(defaultHarnessBlockedUntil(hourly())).toBeNull();
      const { getWorkerFailover } = await import("../src/lib/worker/failover");
      const until = Date.now() + 3_600_000;
      getWorkerFailover()?.reportFromHint({ untilMs: until, source: "event" });
      expect(defaultHarnessBlockedUntil(hourly())).toBe(until);
      expect(defaultHarnessBlockedUntil(hourly({ harness: "codex" }))).toBe(until);
      expect(defaultHarnessBlockedUntil(hourly({ harness: "grok" }))).toBeNull();
    });
  });

  test.each([
    {
      label: "interval",
      now: 0,
      schedule: { interval: "30d", intervalMs: 30 * 86_400_000 },
    },
    {
      label: "cron",
      now: new Date(2026, 0, 2).getTime(),
      schedule: { cron: "0 0 1 1 *" },
    },
  ])("caps long $label timer delays to the runtime maximum", async ({ now, schedule }) => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    const delays: number[] = [];
    const setTimer = (_callback: () => void, delay: number) => {
      delays.push(delay);
      return 1 as unknown as ReturnType<typeof setTimeout>;
    };
    const acquirer = new AutomationAcquirer({
      automations: [
        {
          id: `long-${schedule.cron ? "cron" : "interval"}`,
          enabled: true,
          prompt: "p",
          ...schedule,
        },
      ],
      dbPath,
      resolveContext: async () => null,
      now: () => now,
      setTimer,
      clearTimer: () => {},
    });

    await acquirer.start();
    expect(delays.at(-1)).toBe(MAX_TIMER_DELAY_MS);
    await acquirer.stop();
  });

  test("materializes the prompt as a markdown task file with attribution env", () => {
    const baseDir = join(tmpdir(), `acquirer-task-${Date.now()}-${Math.random()}`);
    const context = { cwd: baseDir, env: {}, repo: "api", release() {} };
    const filePath = writeAutomationTaskFile(
      {
        id: "dependency-health",
        enabled: true,
        prompt: "Inspect dependency health.\nApply one improvement.",
        interval: "1d",
        intervalMs: 86_400_000,
      },
      context,
    );

    expect(filePath).toContain(
      join(process.env.DEVINTERN_WORKSPACE_DIR!, "automations", "dependency-health"),
    );
    expect(filePath.endsWith(".md")).toBe(true);
    const content = readFileSync(filePath, "utf8");
    expect(content).toContain("# dependency-health");
    expect(content).toContain("Apply one improvement.");
    rmSync(baseDir, { recursive: true, force: true });
  });

  test.skipIf(process.platform === "win32")("writes owner-only task files and directories", () => {
    const home = join(tmpdir(), `acquirer-mode-${Date.now()}-${Math.random()}`);
    const taskFileDir = join(home, "automations");

    const filePath = writeAutomationTaskFile(
      { id: "private", enabled: true, prompt: "work", interval: "1d", intervalMs: 86_400_000 },
      { cwd: home, env: {}, taskFileDir, release() {} },
    );

    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(statSync(taskFileDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(taskFileDir, "private")).mode & 0o777).toBe(0o700);
    rmSync(home, { recursive: true, force: true });
  });

  test("defaults to the workspace automations dir, never the run cwd", () => {
    const worktree = join(tmpdir(), `acquirer-fallback-${Date.now()}-${Math.random()}`);
    mkdirSync(join(worktree, ".devintern-code"), { recursive: true });

    const filePath = writeAutomationTaskFile(
      {
        id: "fallback",
        enabled: true,
        prompt: "work",
        interval: "1d",
        intervalMs: 86_400_000,
      },
      { cwd: worktree, env: {}, release() {} },
    );

    expect(filePath.startsWith(join(process.env.DEVINTERN_WORKSPACE_DIR!, "automations"))).toBe(
      true,
    );
    expect(filePath.startsWith(worktree)).toBe(false);
    rmSync(worktree, { recursive: true, force: true });
  });

  test("honors an explicit task file directory from the run context", () => {
    const worktree = join(tmpdir(), `acquirer-explicit-${Date.now()}-${Math.random()}`);
    const workspaceHome = join(tmpdir(), `acquirer-home-${Date.now()}-${Math.random()}`);
    mkdirSync(worktree, { recursive: true });

    const filePath = writeAutomationTaskFile(
      {
        id: "explicit",
        enabled: true,
        prompt: "work",
        interval: "1d",
        intervalMs: 86_400_000,
      },
      { cwd: worktree, env: {}, taskFileDir: join(workspaceHome, "automations"), release() {} },
    );

    expect(filePath.startsWith(join(workspaceHome, "automations", "explicit"))).toBe(true);
    expect(existsSync(join(worktree, ".devintern-code"))).toBe(false);
    rmSync(worktree, { recursive: true, force: true });
    rmSync(workspaceHome, { recursive: true, force: true });
  });

  test("escalates to SIGKILL when an automation ignores SIGTERM", async () => {
    const run = spawnAutomationProcess(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      { cwd: process.cwd(), env: process.env, terminationGraceMs: 50 },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const startedAt = Date.now();
    run.terminate();

    expect(await run.completion).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  test("completes cleanly when the spawned pipeline exits zero", async () => {
    const run = spawnAutomationProcess(process.execPath, ["-e", "process.exit(0)"], {
      cwd: process.cwd(),
      env: process.env,
    });

    expect(await run.completion).toBe(true);
    expect(run.outcome?.()).toBeUndefined();
  });

  test("reads the run status the child recorded after a clean exit", async () => {
    const hint = JSON.stringify({ status: "escalated", reason: "blocked: test gate failed" });
    const run = spawnAutomationProcess(
      process.execPath,
      [
        "-e",
        `require("fs").writeFileSync(process.env.${RUN_OUTCOME_FILE_ENV}, ${JSON.stringify(hint)})`,
      ],
      { cwd: process.cwd(), env: process.env },
    );

    expect(await run.completion).toBe(true);
    expect(run.outcome?.()).toEqual({ status: "escalated", reason: "blocked: test gate failed" });
  });

  test("a failover re-spawn does not inherit the previous attempt's status", async () => {
    await startWorkerFailover({
      raw: "opencode,codex",
      checkInstalled: false,
      sandboxName: "none",
    });
    const hint = JSON.stringify({ status: "deferred", reason: "harness unavailable" });
    const run = spawnAutomationProcess(
      process.execPath,
      [
        "-e",
        `if (process.env.AGENT_HARNESS === "opencode") {
          require("fs").writeFileSync(process.env.${RUN_OUTCOME_FILE_ENV}, ${JSON.stringify(hint)});
          process.exit(${HARNESS_UNAVAILABLE_EXIT_CODE});
        }`,
      ],
      { cwd: process.cwd(), env: process.env },
    );

    expect(await run.completion).toBe(true);
    expect(run.outcome?.()).toBeUndefined();
  });

  test("logs a clean exit recorded as failed as a failure, not as completed", () => {
    expect(
      runCompletionMessage("automation:release", true, {
        status: "failed",
        reason: "pushed but PR creation failed: GitHub PR creation failed: Not Found",
      }),
    ).toBe(
      "❌ [automation:release] failed: pushed but PR creation failed: GitHub PR creation failed: Not Found",
    );
  });

  test("logs an escalated clean exit with the escalation wording, not as completed", () => {
    expect(
      runCompletionMessage("automation:release", true, {
        status: "escalated",
        reason: "blocked: push to main was refused",
      }),
    ).toBe("🛑 [automation:release] escalated: blocked: push to main was refused");
    expect(
      runCompletionMessage("automation:release", true, { status: "escalated" }, "manual run "),
    ).toBe("🛑 [automation:release] manual run escalated: handed back to a human");
    expect(
      runCompletionMessage("automation:release", true, {
        status: "succeeded",
        reason: "partial: one of two tickets created",
      }),
    ).toBe("✅ [automation:release] completed");
    expect(runCompletionMessage("automation:release", true, undefined)).toBe(
      "✅ [automation:release] completed",
    );
    expect(runCompletionMessage("automation:release", false, undefined)).toBe(
      "⚠️  [automation:release] did not complete cleanly",
    );
  });

  test("tries Codex when the scheduled harness cannot start", async () => {
    await startWorkerFailover({
      raw: "opencode,codex",
      checkInstalled: false,
      sandboxName: "none",
    });
    const run = spawnAutomationProcess(
      process.execPath,
      [
        "-e",
        `process.exit(process.env.AGENT_HARNESS === "opencode" ? ${HARNESS_UNAVAILABLE_EXIT_CODE} : 0)`,
      ],
      { cwd: process.cwd(), env: process.env },
    );

    expect(await run.completion).toBe(true);
  });

  test("disabled entries never receive schedule state", async () => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    const automation: AutomationConfig = {
      id: "off",
      enabled: false,
      prompt: "p",
      interval: "1h",
      intervalMs: 3_600_000,
    };
    const acquirer = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      resolveContext: async () => null,
      now: () => 100,
    });
    await acquirer.start();
    await acquirer.stop();
    const store = new AutomationStateStore(dbPath);
    expect(store.get("off")).toBeNull();
    store.close();
  });

  test("coalesces a missed occurrence to one run through the task pipeline", async () => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let runs = 0;
    let resolveRun!: (ok: boolean) => void;
    const automation: AutomationConfig = {
      id: "due",
      enabled: true,
      prompt: "p",
      interval: "15m",
      intervalMs: 900_000,
    };
    const acquirer = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      now: () => now,
      resolveContext: async () => ({ cwd: "/tmp", env: {}, release() {} }),
      spawnRun: () => {
        runs += 1;
        return { completion: new Promise((resolve) => (resolveRun = resolve)), terminate() {} };
      },
    });
    await acquirer.start();
    now = 10_000_000;
    await acquirer.tick();
    expect(runs).toBe(1);
    await acquirer.tick();
    expect(runs).toBe(1);
    resolveRun(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await acquirer.stop();
  });

  test("pauses new runs while an active run finishes, then resumes", async () => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let runs = 0;
    let terminations = 0;
    let resolveFirst!: (ok: boolean) => void;
    const acquirer = new AutomationAcquirer({
      automations: [{ id: "pilot", enabled: true, prompt: "p", interval: "10ms", intervalMs: 10 }],
      dbPath,
      now: () => now,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      resolveContext: async () => ({ cwd: "/tmp", env: {}, release() {} }),
      spawnRun: () => {
        runs++;
        return {
          completion:
            runs === 1
              ? new Promise<boolean>((resolve) => (resolveFirst = resolve))
              : Promise.resolve(true),
          terminate: () => {
            terminations++;
          },
        };
      },
    });

    await acquirer.start();
    now = 10;
    await acquirer.tick();
    expect(runs).toBe(1);
    acquirer.pause();
    expect(await acquirer.triggerManual("pilot")).toEqual({
      ok: false,
      reason: "automation access is paused; try again after it is restored",
    });
    now = 20;
    await acquirer.tick();
    expect(runs).toBe(1);
    expect(terminations).toBe(0);

    resolveFirst(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await acquirer.resume();
    expect(runs).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await acquirer.stop();
    expect(terminations).toBe(0);
  });

  test("heartbeats a claim while context resolution exceeds the lease", async () => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let firstRuns = 0;
    let secondContexts = 0;
    // Injected heartbeat interval so beats fire on a manual clock — real
    // timers made this test flaky under CI load (a single delayed beat let
    // the 40ms lease expire and the second acquirer steal the claim).
    const heartbeatTimers: Array<{ callback: () => void }> = [];
    const timerHandles = {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      setInterval: (callback: () => void) => {
        const timer = { callback };
        heartbeatTimers.push(timer);
        return timer as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: (timer: ReturnType<typeof setInterval>) => {
        const index = heartbeatTimers.indexOf(timer as unknown as { callback: () => void });
        if (index >= 0) heartbeatTimers.splice(index, 1);
      },
    };
    let releaseContext!: () => void;
    const contextGate = new Promise<void>((resolve) => (releaseContext = resolve));
    const automation: AutomationConfig = {
      id: "slow-context",
      enabled: true,
      prompt: "p",
      interval: "10ms",
      intervalMs: 10,
    };
    const first = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      leaseMs: 40,
      heartbeatMs: 10,
      now: () => now,
      ...timerHandles,
      resolveContext: async () => {
        await contextGate;
        return { cwd: "/tmp", env: {}, release() {} };
      },
      spawnRun: () => {
        firstRuns += 1;
        return { completion: Promise.resolve(true), terminate() {} };
      },
    });
    const second = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      leaseMs: 40,
      heartbeatMs: 10,
      now: () => now,
      ...timerHandles,
      resolveContext: async () => {
        secondContexts += 1;
        return { cwd: "/tmp", env: {}, release() {} };
      },
      spawnRun: () => ({ completion: Promise.resolve(true), terminate() {} }),
    });

    await first.start();
    // Advance past the initial cursor and let the first occurrence claim.
    // Registration of the heartbeat interval happens synchronously before
    // resolveContext suspends on the gate, so it exists right after the call.
    now += 10;
    const claiming = first.tick();
    expect(heartbeatTimers).toHaveLength(1);
    // The claimed occurrence has no run row yet; the dashboard sees it as waiting.
    expect(first.listSchedules()[0]?.activity).toEqual({
      state: "waiting",
      since: 10,
      trigger: "scheduled",
      reason: "waiting for a free worker slot",
    });

    // Advance past the original lease expiry (t=40), firing every scheduled
    // heartbeat. Each beat renews the lease to now + 40ms, so it never lapses.
    for (let beat = 0; beat < 5; beat++) {
      now += 10;
      for (const timer of heartbeatTimers) timer.callback();
    }

    await second.start();
    expect(secondContexts).toBe(0);
    await second.stop();

    releaseContext();
    await claiming;
    expect(firstRuns).toBe(1);
    expect(heartbeatTimers).toHaveLength(0);
    await first.stop();
  });

  test("uses the actual claim time for later automations after slow preparation", async () => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    const finishRuns: Array<(ok: boolean) => void> = [];
    const automations: AutomationConfig[] = ["first", "second"].map((id) => ({
      id,
      enabled: true,
      prompt: "p",
      interval: "10ms",
      intervalMs: 10,
    }));
    const acquirer = new AutomationAcquirer({
      automations,
      dbPath,
      now: () => now,
      leaseMs: 40,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      resolveContext: async (automation) => {
        if (automation.id === "first") now = 100;
        return { cwd: "/tmp", env: {}, release() {} };
      },
      spawnRun: () => {
        let finish!: (ok: boolean) => void;
        const completion = new Promise<boolean>((resolve) => (finish = resolve));
        finishRuns.push(finish);
        return { completion, terminate: () => finish(false) };
      },
    });

    await acquirer.start();
    now = 10;
    await acquirer.tick();

    const store = new AutomationStateStore(dbPath);
    expect(store.get("second")?.heartbeatAt).toBe(100);
    expect(store.get("second")?.leaseExpiresAt).toBe(140);
    store.close();
    for (const finish of finishRuns) finish(true);
    await acquirer.stop();
  });

  test("terminates and cleans up an active run after lease ownership changes", async () => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let finishFirst!: (ok: boolean) => void;
    let finishSecond!: (ok: boolean) => void;
    let terminated = false;
    let released = false;
    const automation: AutomationConfig = {
      id: "lost-lease",
      enabled: true,
      prompt: "p",
      interval: "10ms",
      intervalMs: 10,
    };
    const timerOptions = {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    };
    const first = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      now: () => now,
      leaseMs: 40,
      ...timerOptions,
      resolveContext: async () => ({
        cwd: "/tmp",
        env: {},
        release: () => {
          released = true;
        },
      }),
      spawnRun: () => ({
        completion: new Promise((resolve) => (finishFirst = resolve)),
        terminate: () => {
          terminated = true;
          finishFirst(false);
        },
      }),
    });
    const second = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      now: () => now,
      leaseMs: 40,
      ...timerOptions,
      resolveContext: async () => ({ cwd: "/tmp", env: {}, release() {} }),
      spawnRun: () => ({
        completion: new Promise((resolve) => (finishSecond = resolve)),
        terminate: () => finishSecond(false),
      }),
    });

    await first.start();
    now = 10;
    await first.tick();
    now = 100;
    await second.start();
    await first.tick();

    expect(terminated).toBe(true);
    expect(released).toBe(true);
    await first.stop();
    await second.stop();
  });

  test("stop waits for active run cleanup before closing state", async () => {
    const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let resolveRun!: (ok: boolean) => void;
    let finishRelease!: () => void;
    let releaseStarted = false;
    let stopFinished = false;
    const acquirer = new AutomationAcquirer({
      automations: [
        {
          id: "shutdown",
          enabled: true,
          prompt: "p",
          interval: "1m",
          intervalMs: 60_000,
        },
      ],
      dbPath,
      now: () => now,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      resolveContext: async () => ({
        cwd: "/tmp",
        env: {},
        release: async () => {
          releaseStarted = true;
          await new Promise<void>((resolve) => (finishRelease = resolve));
        },
      }),
      spawnRun: () => ({
        completion: new Promise((resolve) => (resolveRun = resolve)),
        terminate: () => resolveRun(false),
      }),
    });
    await acquirer.start();
    now = 60_000;
    await acquirer.tick();

    const stopping = acquirer.stop().then(() => {
      stopFinished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releaseStarted).toBe(true);
    expect(stopFinished).toBe(false);
    finishRelease();
    await stopping;
    expect(stopFinished).toBe(true);
  });

  describe("applyAutomations (live config reload)", () => {
    const newDb = () => {
      const dbPath = join(tmpdir(), `acquirer-${Date.now()}-${Math.random()}.db`);
      dbPaths.push(dbPath);
      return dbPath;
    };

    test("schedules an automation added at runtime", async () => {
      const dbPath = newDb();
      let now = 0;
      const acquirer = new AutomationAcquirer({
        automations: [],
        dbPath,
        now: () => now,
        setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimer: () => {},
        resolveContext: async () => null,
      });
      await acquirer.start();
      const added: AutomationConfig = {
        id: "added",
        enabled: true,
        prompt: "p",
        interval: "15m",
        intervalMs: 900_000,
      };
      acquirer.applyAutomations([added]);

      const store = new AutomationStateStore(dbPath);
      expect(store.get("added")?.nextDueAt).toBe(900_000);
      store.close();
      await acquirer.stop();
    });

    test("drops schedule state for a fully removed automation and forgets its timer", async () => {
      const dbPath = newDb();
      let now = 0;
      let timerCleared = false;
      const automation: AutomationConfig = {
        id: "retired",
        enabled: true,
        prompt: "p",
        interval: "1h",
        intervalMs: 3_600_000,
      };
      const acquirer = new AutomationAcquirer({
        automations: [automation],
        dbPath,
        now: () => now,
        setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimer: () => {
          timerCleared = true;
        },
        resolveContext: async () => null,
      });
      await acquirer.start();

      acquirer.applyAutomations([]);
      const store = new AutomationStateStore(dbPath);
      expect(store.get("retired")).toBeNull();
      store.close();
      expect(timerCleared).toBe(true);
      await acquirer.stop();
    });

    test("lets an active run of a removed automation finish before dropping state", async () => {
      const dbPath = newDb();
      let now = 0;
      let resolveRun!: (ok: boolean) => void;
      const automation: AutomationConfig = {
        id: "in-flight",
        enabled: true,
        prompt: "p",
        interval: "10ms",
        intervalMs: 10,
      };
      const acquirer = new AutomationAcquirer({
        automations: [automation],
        dbPath,
        now: () => now,
        setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimer: () => {},
        resolveContext: async () => ({ cwd: "/tmp", env: {}, release() {} }),
        spawnRun: () => ({
          completion: new Promise((resolve) => (resolveRun = resolve)),
          terminate() {},
        }),
      });
      await acquirer.start();
      now = 100;
      await acquirer.tick();

      // Removed from the config mid-run: the occurrence finishes naturally.
      acquirer.applyAutomations([]);
      const storeWhileRunning = new AutomationStateStore(dbPath);
      expect(storeWhileRunning.get("in-flight")).not.toBeNull();
      storeWhileRunning.close();

      resolveRun(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const storeAfterFinish = new AutomationStateStore(dbPath);
      expect(storeAfterFinish.get("in-flight")).toBeNull();
      storeAfterFinish.close();
      await acquirer.stop();
    });

    test("resets the cursor when the schedule spec changes; keeps it when unchanged", async () => {
      const dbPath = newDb();
      const fixedNow = 50_000;
      const hourly: AutomationConfig = {
        id: "resched",
        enabled: true,
        prompt: "p",
        interval: "1h",
        intervalMs: 3_600_000,
      };
      const halfHourly: AutomationConfig = { ...hourly, interval: "30m", intervalMs: 1_800_000 };
      const acquirer = new AutomationAcquirer({
        automations: [hourly],
        dbPath,
        now: () => fixedNow,
        setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimer: () => {},
        resolveContext: async () => null,
      });
      await acquirer.start();

      const store = new AutomationStateStore(dbPath);
      const anchoredAt = store.get("resched")?.nextDueAt;
      expect(anchoredAt).toBe(fixedNow + 3_600_000);

      // Unchanged spec (same definition object shape) keeps the anchor.
      acquirer.applyAutomations([hourly]);
      expect(store.get("resched")?.nextDueAt).toBe(anchoredAt);

      // Changed spec resets the interval anchor.
      acquirer.applyAutomations([halfHourly]);
      expect(store.get("resched")?.nextDueAt).toBe(fixedNow + 1_800_000);
      store.close();
      await acquirer.stop();
    });
  });

  test("exports the scheduled-run attribution env marker names", () => {
    expect(AUTOMATION_ORIGIN_ENV).toBe("DEVINTERN_RUN_ORIGIN");
    expect(AUTOMATION_ID_ENV).toBe("DEVINTERN_AUTOMATION_ID");
  });

  test("builds attribution env per run origin", () => {
    const automation: AutomationConfig = {
      id: "dependency-health",
      enabled: true,
      prompt: "p",
      interval: "1d",
      intervalMs: 86_400_000,
    };
    expect(automationRunEnv(automation, { REPO_ENV: "x" })).toEqual({
      REPO_ENV: "x",
      [AUTOMATION_ORIGIN_ENV]: "scheduled",
      [AUTOMATION_ID_ENV]: "dependency-health",
    });
    expect(automationRunEnv(automation, { REPO_ENV: "x" }, MANUAL_ORIGIN_ENV_VALUE)).toEqual({
      REPO_ENV: "x",
      [AUTOMATION_ORIGIN_ENV]: "manual",
      [AUTOMATION_ID_ENV]: "dependency-health",
    });
    expect(MANUAL_ORIGIN_ENV_VALUE).toBe("manual");
  });
});

describe("AutomationAcquirer triggerManual (dashboard Run now)", () => {
  const dbPaths: string[] = [];
  afterEach(() => {
    for (const path of dbPaths.splice(0)) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    }
  });

  function makeAutomation(id = "dependency-health"): AutomationConfig {
    return { id, enabled: true, prompt: "p", interval: "15m", intervalMs: 900_000 };
  }

  test("runs the manual path through the same pipeline and releases the lease after completion", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let releases = 0;
    let spawnedCwd: string | undefined;
    let resolveRun!: (ok: boolean) => void;
    const automation = makeAutomation();
    const acquirer = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      now: () => now,
      resolveContext: async () => {
        return {
          cwd: "/base-worktree",
          env: {},
          release: () => {
            releases += 1;
          },
        };
      },
      spawnManualRun: (target, context) => {
        expect(target.id).toBe("dependency-health");
        spawnedCwd = context.cwd;
        return {
          completion: new Promise<boolean>((resolve) => (resolveRun = resolve)),
          terminate() {},
        };
      },
    });
    await acquirer.start();

    const outcome = await acquirer.triggerManual("dependency-health");
    expect(outcome).toEqual({ ok: true });
    expect(spawnedCwd).toBe("/base-worktree");

    // The manual run holds the automation's overlap lease while active.
    const store = new AutomationStateStore(dbPath);
    expect(store.get("dependency-health")?.leaseOwner).toBeDefined();

    resolveRun(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.get("dependency-health")?.leaseOwner).toBeUndefined();
    expect(releases).toBe(1);
    store.close();
    await acquirer.stop();
  });

  test("releases the context and lease when spawning a manual run throws", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let releases = 0;
    const acquirer = new AutomationAcquirer({
      automations: [makeAutomation()],
      dbPath,
      now: () => 0,
      resolveContext: async () => ({
        cwd: "/tmp",
        env: {},
        release: () => {
          releases += 1;
        },
      }),
      spawnManualRun: () => {
        throw new Error("spawn failed");
      },
    });
    await acquirer.start();

    await expect(acquirer.triggerManual("dependency-health")).rejects.toThrow("spawn failed");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const store = new AutomationStateStore(dbPath);
    expect(store.get("dependency-health")?.leaseOwner).toBeUndefined();
    expect(releases).toBe(1);
    store.close();
    await acquirer.stop();
  });

  test("rejects unknown, disabled, and duplicate triggers", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    const disabled: AutomationConfig = {
      id: "off",
      enabled: false,
      prompt: "p",
      interval: "15m",
      intervalMs: 900_000,
    };
    let spawnCount = 0;
    const acquirer = new AutomationAcquirer({
      automations: [makeAutomation(), disabled],
      dbPath,
      now: () => 0,
      resolveContext: async () => ({ cwd: "/tmp", env: {}, release() {} }),
      spawnManualRun: () => {
        spawnCount += 1;
        return { completion: Promise.resolve(true), terminate() {} };
      },
    });
    await acquirer.start();

    expect(await acquirer.triggerManual("nope")).toEqual({
      ok: false,
      reason: 'automation "nope" is not configured',
    });
    expect(await acquirer.triggerManual("off")).toMatchObject({ ok: false });
    expect(spawnCount).toBe(0);

    expect((await acquirer.triggerManual("dependency-health")).ok).toBe(true);
    const duplicate = await acquirer.triggerManual("dependency-health");
    expect(duplicate).toMatchObject({ ok: false });
    expect((duplicate as { reason: string }).reason).toContain("already running");
    expect(spawnCount).toBe(1);
    await acquirer.stop();
  });

  test("rejects while a scheduled run is active", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let resolveRun!: (ok: boolean) => void;
    let scheduledSpawns = 0;
    const acquirer = new AutomationAcquirer({
      automations: [makeAutomation()],
      dbPath,
      now: () => now,
      resolveContext: async () => ({ cwd: "/tmp", env: {}, release() {} }),
      spawnRun: () => {
        scheduledSpawns += 1;
        return {
          completion: new Promise<boolean>((resolve) => (resolveRun = resolve)),
          terminate() {},
        };
      },
      spawnManualRun: () => ({ completion: Promise.resolve(true), terminate() {} }),
    });
    await acquirer.start();
    now = 900_000;
    await acquirer.tick();
    expect(scheduledSpawns).toBe(1);

    const outcome = await acquirer.triggerManual("dependency-health");
    expect(outcome).toMatchObject({ ok: false });
    expect(scheduledSpawns).toBe(1);

    resolveRun(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await acquirer.stop();
  });

  test("surfaces a busy repository and gives the lease back", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    const acquirer = new AutomationAcquirer({
      automations: [makeAutomation()],
      dbPath,
      now: () => 0,
      resolveContext: async () => null,
      spawnManualRun: () => ({ completion: Promise.resolve(true), terminate() {} }),
    });
    await acquirer.start();

    const outcome = await acquirer.triggerManual("dependency-health");
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { reason: string }).reason).toContain("busy");

    const store = new AutomationStateStore(dbPath);
    expect(store.get("dependency-health")?.leaseOwner).toBeUndefined();
    store.close();
    await acquirer.stop();
  });

  test("lists a manual run as waiting while it waits for a slot, then running, then idle", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 1_000;
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => (admit = resolve));
    let resolveRun!: (ok: boolean) => void;
    const acquirer = new AutomationAcquirer({
      automations: [{ ...makeAutomation(), repo: "web" }],
      dbPath,
      now: () => now,
      resolveContext: async () => {
        await admitted;
        return { cwd: "/base-worktree", env: {}, release() {} };
      },
      spawnManualRun: () => ({
        completion: new Promise<boolean>((resolve) => (resolveRun = resolve)),
        terminate() {},
      }),
    });
    await acquirer.start();
    expect(acquirer.listSchedules()[0]?.activity).toBeUndefined();

    const outcome = acquirer.triggerManual("dependency-health");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(acquirer.listSchedules()[0]?.activity).toEqual({
      state: "waiting",
      since: 1_000,
      trigger: "manual",
      reason: "waiting for the web checkout, which another run is using",
    });

    now = 5_000;
    admit();
    expect(await outcome).toEqual({ ok: true });
    expect(acquirer.listSchedules()[0]?.activity).toEqual({
      state: "running",
      since: 5_000,
      trigger: "manual",
    });

    resolveRun(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(acquirer.listSchedules()[0]?.activity).toBeUndefined();
    await acquirer.stop();
  });

  test("clears the waiting state when a busy repository declines the manual run", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    const acquirer = new AutomationAcquirer({
      automations: [makeAutomation()],
      dbPath,
      resolveContext: async () => null,
    });
    await acquirer.start();
    expect((await acquirer.triggerManual("dependency-health")).ok).toBe(false);
    expect(acquirer.listSchedules()[0]?.activity).toBeUndefined();
    await acquirer.stop();
  });

  test("a scheduled occurrence coming due mid-manual-run is skipped, not run concurrently", async () => {
    const dbPath = join(tmpdir(), `acq-manual-${Date.now()}-${Math.random()}.db`);
    dbPaths.push(dbPath);
    let now = 0;
    let scheduledSpawns = 0;
    let resolveManual!: (ok: boolean) => void;
    const automation: AutomationConfig = {
      id: "overlap",
      enabled: true,
      prompt: "p",
      interval: "10ms",
      intervalMs: 10,
    };
    const acquirer = new AutomationAcquirer({
      automations: [automation],
      dbPath,
      now: () => now,
      resolveContext: async () => ({ cwd: "/tmp", env: {}, release() {} }),
      spawnRun: () => {
        scheduledSpawns += 1;
        return { completion: Promise.resolve(true), terminate() {} };
      },
      spawnManualRun: () => ({
        completion: new Promise<boolean>((resolve) => (resolveManual = resolve)),
        terminate() {},
      }),
    });
    await acquirer.start();

    expect((await acquirer.triggerManual("overlap")).ok).toBe(true);
    now = 1000;
    await acquirer.tick();
    // The scheduled pipeline never ran while the manual run held the lease.
    expect(scheduledSpawns).toBe(0);

    const store = new AutomationStateStore(dbPath);
    expect(store.get("overlap")?.nextDueAt).toBeGreaterThan(now);
    store.close();
    resolveManual(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await acquirer.stop();
  });
});

describe("AutomationAcquirer held entries (license)", () => {
  const HOUR = 3_600_000;
  const RECHECK = 30_000;
  const dirs: string[] = [];
  const acquirers: AutomationAcquirer[] = [];
  afterEach(async () => {
    for (const acquirer of acquirers.splice(0)) await acquirer.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function build() {
    const dir = mkdtempSync(join(tmpdir(), "acquirer-license-hold-"));
    dirs.push(dir);
    const state = { now: 0, held: true, runs: 0, delays: [] as number[] };
    let finish: (ok: boolean) => void = () => {};
    const acquirer = new AutomationAcquirer({
      automations: [{ id: "daily", enabled: true, prompt: "p", interval: "1h", intervalMs: HOUR }],
      dbPath: join(dir, "queue.db"),
      now: () => state.now,
      setTimer: (_callback, delay) => {
        state.delays.push(delay);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
      harnessBlockedUntil: () => null,
      isHeld: () => state.held,
      resolveContext: async () => ({ cwd: tmpdir(), env: {}, release() {} }),
      spawnRun: () => {
        state.runs++;
        const completion = new Promise<boolean>((resolve) => (finish = resolve));
        return { completion, terminate: () => finish(false) };
      },
    });
    acquirers.push(acquirer);
    return { acquirer, state, finish: () => finish(true) };
  }

  test("an overdue held entry is re-checked, never at 0 ms, and runs once the hold lifts", async () => {
    const { acquirer, state, finish } = build();
    await acquirer.start();
    state.now = HOUR * 2;
    await acquirer.tick();
    await acquirer.tick();

    expect(state.runs).toBe(0);
    expect(state.delays).toEqual([RECHECK, RECHECK, RECHECK]);

    state.held = false;
    await acquirer.tick();
    expect(state.runs).toBe(1);
    finish();
  });

  test("a run that becomes held keeps its lease", async () => {
    const { acquirer, state, finish } = build();
    state.held = false;
    await acquirer.start();
    state.now = HOUR;
    await acquirer.tick();
    expect(state.runs).toBe(1);

    state.held = true;
    const warn = spyOn(console, "warn");
    // Past the two-minute lease, one heartbeat at a time.
    for (let beat = 0; beat < 8; beat++) {
      state.now += RECHECK;
      await acquirer.tick();
    }
    expect(acquirer.listSchedules()[0]?.activity?.state).toBe("running");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("lease was lost");
    warn.mockRestore();
    const store = new AutomationStateStore(join(dirs.at(-1) as string, "queue.db"));
    expect(store.get("daily")?.leaseExpiresAt).toBeGreaterThan(state.now);
    store.close();
    finish();
  });
});

describe("AutomationAcquirer admission hold (restart / self-update)", () => {
  const HOUR = 3_600_000;
  const dirs: string[] = [];
  const acquirers: AutomationAcquirer[] = [];
  afterEach(async () => {
    for (const acquirer of acquirers.splice(0)) await acquirer.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function newDb(): string {
    const dir = mkdtempSync(join(tmpdir(), "acquirer-hold-"));
    dirs.push(dir);
    return join(dir, "queue.db");
  }

  function build(
    dbPath: string,
    now: { value: number },
    supervisor: TaskSupervisor,
    options: { busy?: boolean; beforeAdmission?: () => void; gate?: Promise<void> } = {},
  ) {
    let runs = 0;
    const delays: number[] = [];
    const acquirer = new AutomationAcquirer({
      automations: [{ id: "daily", enabled: true, prompt: "p", interval: "1h", intervalMs: HOUR }],
      dbPath,
      now: () => now.value,
      setTimer: (_callback, delay) => {
        delays.push(delay);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
      harnessBlockedUntil: () => null,
      admissionsBlocked: () => supervisor.admissionsBlocked(),
      resolveContext: () => {
        options.beforeAdmission?.();
        return withSupervisorSlot(
          async () => {
            await options.gate;
            return options.busy ? null : { cwd: tmpdir(), env: {}, release() {} };
          },
          supervisor,
          { source: "automation:daily", kind: "automation", checkoutClass: "workspace" },
        );
      },
      spawnRun: () => {
        runs++;
        return { completion: Promise.resolve(true), terminate() {} };
      },
    });
    acquirers.push(acquirer);
    return { acquirer, delays, runs: () => runs };
  }

  const newSupervisor = () => createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 1 });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  function row(dbPath: string) {
    const store = new AutomationStateStore(dbPath);
    const state = store.get("daily");
    store.close();
    return state;
  }

  async function captureWarnings(body: () => Promise<void>): Promise<string[]> {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    try {
      await body();
    } finally {
      console.warn = original;
    }
    return warnings;
  }

  test("an occurrence due during a hold is not claimed, and is logged once per hold", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const supervisor = newSupervisor();
    const { acquirer, delays, runs } = build(dbPath, now, supervisor);
    await acquirer.start();
    const before = row(dbPath);

    supervisor.holdAdmissions();
    now.value = HOUR;
    const warnings = await captureWarnings(async () => {
      await acquirer.tick();
      await acquirer.tick();
      await acquirer.tick();
    });

    expect(runs()).toBe(0);
    expect(row(dbPath)).toEqual(before);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[automation:daily] occurrence held");
    expect(warnings[0]).not.toContain("busy");
    // The past-due cursor must not re-arm the timer in a tight loop.
    expect(delays.at(-1)).toBe(ADMISSION_HOLD_RECHECK_MS);
  });

  test("the held occurrence starts once the hold is released, and a later hold logs again", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const supervisor = newSupervisor();
    const { acquirer, runs } = build(dbPath, now, supervisor);
    await acquirer.start();

    supervisor.holdAdmissions();
    now.value = HOUR;
    await captureWarnings(() => acquirer.tick());
    supervisor.resume();
    now.value = HOUR + 5_000;
    await acquirer.tick();
    expect(runs()).toBe(1);
    expect(row(dbPath)?.nextDueAt).toBe(2 * HOUR + 5_000);
    await settle();

    supervisor.holdAdmissions();
    now.value = 3 * HOUR;
    const warnings = await captureWarnings(() => acquirer.tick());
    expect(warnings).toHaveLength(1);
  });

  test("a new acquirer runs the held occurrence from persisted state after a restart", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const supervisor = newSupervisor();
    const old = build(dbPath, now, supervisor);
    await old.acquirer.start();
    supervisor.holdAdmissions();
    now.value = HOUR;
    await captureWarnings(() => old.acquirer.tick());

    const successor = build(dbPath, now, newSupervisor());
    await successor.acquirer.start();
    expect(successor.runs()).toBe(1);
    await settle();

    // The old worker is still around, and its hold ends: nothing is left to run.
    supervisor.resume();
    await old.acquirer.tick();
    expect(old.runs()).toBe(0);
    expect(successor.runs()).toBe(1);
  });

  test("several occurrences missed during one hold give one run", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const supervisor = newSupervisor();
    const { acquirer, runs } = build(dbPath, now, supervisor);
    await acquirer.start();

    supervisor.holdAdmissions();
    await captureWarnings(async () => {
      for (const hour of [1, 2, 3, 4]) {
        now.value = hour * HOUR;
        await acquirer.tick();
      }
    });
    supervisor.resume();
    now.value = 4 * HOUR + 1;
    await acquirer.tick();
    await settle();
    await acquirer.tick();
    expect(runs()).toBe(1);
    expect(row(dbPath)?.nextDueAt).toBe(5 * HOUR + 1);
  });

  test("a hold starting between claim and admission makes the occurrence due again", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const supervisor = newSupervisor();
    let claimedDue: number | undefined;
    const { acquirer, runs } = build(dbPath, now, supervisor, {
      beforeAdmission: () => {
        if (claimedDue !== undefined) return;
        claimedDue = row(dbPath)?.nextDueAt;
        supervisor.holdAdmissions();
      },
    });
    await acquirer.start();
    const before = row(dbPath);

    now.value = HOUR;
    const warnings = await captureWarnings(() => acquirer.tick());

    expect(claimedDue).toBe(2 * HOUR);
    expect(runs()).toBe(0);
    expect(row(dbPath)).toEqual(before);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("occurrence held");

    supervisor.resume();
    await acquirer.tick();
    expect(runs()).toBe(1);
  });

  const rescheduled: AutomationConfig = {
    id: "daily",
    enabled: true,
    prompt: "p",
    interval: "2h",
    intervalMs: 2 * HOUR,
  };

  test("a reschedule while queued does not leak the lease when a hold rejects the job", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const { acquirer, runs } = build(dbPath, now, supervisor);
    await acquirer.start();
    const blocker = await withSupervisorSlot(
      async () => ({ cwd: tmpdir(), env: {}, release() {} }),
      supervisor,
      { source: "blocker", kind: "automation", checkoutClass: "workspace" },
    );

    now.value = HOUR;
    const ticking = acquirer.tick();
    await settle();
    expect(row(dbPath)?.leaseOwner).toBeDefined();

    acquirer.applyAutomations([rescheduled]);
    supervisor.holdAdmissions();
    await ticking;

    expect(runs()).toBe(0);
    expect(row(dbPath)?.leaseOwner).toBeUndefined();
    // The reload's cursor wins over the pre-claim one.
    expect(row(dbPath)?.scheduleSpec).toBe("interval:2h");
    expect(row(dbPath)?.nextDueAt).toBe(3 * HOUR);

    await blocker?.release();
    supervisor.resume();
    expect(await acquirer.triggerManual("daily")).not.toEqual({
      ok: false,
      reason: 'automation "daily" is already running',
    });
  });

  test("a reschedule while waiting does not leak the lease when the acquirer stops", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    let admit!: () => void;
    const gate = new Promise<void>((resolve) => (admit = resolve));
    const { acquirer, runs } = build(dbPath, now, newSupervisor(), { gate });
    await acquirer.start();

    now.value = HOUR;
    const ticking = acquirer.tick();
    await settle();
    expect(row(dbPath)?.leaseOwner).toBeDefined();

    acquirer.applyAutomations([rescheduled]);
    const stopping = acquirer.stop();
    admit();
    await Promise.all([ticking, stopping]);

    expect(runs()).toBe(0);
    expect(row(dbPath)?.leaseOwner).toBeUndefined();
    expect(row(dbPath)?.scheduleSpec).toBe("interval:2h");
    expect(row(dbPath)?.nextDueAt).toBe(3 * HOUR);
  });

  test("a manual run refused by a hold reports the hold, not a busy repository", async () => {
    const dbPath = newDb();
    const supervisor = newSupervisor();
    const { acquirer } = build(dbPath, { value: 0 }, supervisor);
    await acquirer.start();
    supervisor.holdAdmissions();
    expect(await acquirer.triggerManual("daily")).toEqual({
      ok: false,
      reason: "the worker is waiting to restart or shutting down; try again after it restarts",
    });
    expect(row(dbPath)?.leaseOwner).toBeUndefined();
  });

  test("a busy repository is still skipped until the next occurrence", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const { acquirer, runs } = build(dbPath, now, newSupervisor(), { busy: true });
    await acquirer.start();
    now.value = HOUR;
    const warnings = await captureWarnings(() => acquirer.tick());
    expect(runs()).toBe(0);
    expect(warnings).toEqual(["⏭️  [automation:daily] occurrence skipped: repository is busy"]);
    expect(row(dbPath)?.nextDueAt).toBe(2 * HOUR);
    expect(row(dbPath)?.leaseOwner).toBeUndefined();
  });

  test("an occurrence overlapping a live run is still coalesced during a hold", async () => {
    const dbPath = newDb();
    const now = { value: 0 };
    const supervisor = newSupervisor();
    const { acquirer, runs } = build(dbPath, now, supervisor);
    await acquirer.start();
    now.value = HOUR;
    const store = new AutomationStateStore(dbPath);
    expect(store.acquireManual("daily", "other-worker", HOUR, 120_000, 2 * HOUR)).toBe(true);
    store.close();

    supervisor.holdAdmissions();
    const warnings = await captureWarnings(() => acquirer.tick());
    expect(warnings).toEqual(["⏭️  [automation:daily] occurrence skipped: previous run is active"]);
    expect(runs()).toBe(0);
    expect(row(dbPath)?.nextDueAt).toBe(2 * HOUR);
  });
});

describe("withSupervisorSlot", () => {
  const request = {
    source: "automation:x",
    kind: "automation" as const,
    checkoutClass: "workspace" as const,
  };
  const newSupervisor = () => createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });

  test("returns null when the context resolver declines (busy)", async () => {
    expect(await withSupervisorSlot(async () => null, newSupervisor(), request)).toBeNull();
  });

  test("rejects with JobNotStartedError while admissions are held", async () => {
    const supervisor = newSupervisor();
    supervisor.holdAdmissions();
    await expect(withSupervisorSlot(async () => null, supervisor, request)).rejects.toThrow(
      "the queued job was not started",
    );
  });

  test("rejects a job still queued when the hold begins", async () => {
    const supervisor = newSupervisor();
    const first = await withSupervisorSlot(
      async () => ({ cwd: tmpdir(), env: {}, release() {} }),
      supervisor,
      request,
    );
    let resolved = false;
    const queued = withSupervisorSlot(
      async () => {
        resolved = true;
        return null;
      },
      supervisor,
      request,
    ).catch((error: Error) => error.name);
    supervisor.holdAdmissions();
    expect(await queued).toBe("JobNotStartedError");
    expect(resolved).toBe(false);
    await first?.release();
  });

  test("rejects with JobNotStartedError when a drain aborts the preparation", async () => {
    const supervisor = newSupervisor();
    let finishPreparing!: () => void;
    let released = false;
    const admission = withSupervisorSlot(
      async () => {
        await new Promise<void>((resolve) => (finishPreparing = resolve));
        return {
          cwd: tmpdir(),
          env: {},
          release: () => {
            released = true;
          },
        };
      },
      supervisor,
      request,
    ).catch((error: Error) => error.name);
    const drained = supervisor.drain({ graceMs: 0 });
    finishPreparing();
    expect(await admission).toBe("JobNotStartedError");
    await drained;
    expect(released).toBe(true);
  });
});

describe("spawnAutomationProcess harness pin", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    resetWorkerFailover();
  });

  // A stub CLI that records the env it was spawned with, then exits 75
  // (EX_TEMPFAIL) so the parent's usage-limit handling is exercised.
  const PROBE_SOURCE = `const fs = require("node:fs");
fs.appendFileSync(
  process.env.PROBE_LOG,
  JSON.stringify({
    harness: process.env.AGENT_HARNESS ?? null,
    workerChild: process.env[${JSON.stringify(WORKER_CHILD_ENV)}] ?? null,
    usageLimitFile: process.env[${JSON.stringify(USAGE_LIMIT_FILE_ENV)}] ?? null,
    cliPath: process.env.AGENT_CLI_PATH ?? null,
    claudeCliPath: process.env.CLAUDE_CLI_PATH ?? null,
    model: process.env.AGENT_MODEL ?? null,
    codexModel: process.env.CODEX_MODEL ?? null,
    grokModel: process.env.GROK_MODEL ?? null,
    effort: process.env.AGENT_EFFORT ?? null,
    argv: process.argv.slice(2),
  }) + "\\n",
);
const hintFile = process.env[${JSON.stringify(USAGE_LIMIT_FILE_ENV)}];
if (process.env.PROBE_HINT && hintFile) fs.writeFileSync(hintFile, process.env.PROBE_HINT);
process.exit(75);
`;

  function fixture(): { probePath: string; probeLog: string } {
    const dir = mkdtempSync(join(tmpdir(), "acquirer-pin-"));
    dirs.push(dir);
    const probePath = join(dir, "probe.cjs");
    writeFileSync(probePath, PROBE_SOURCE);
    return { probePath, probeLog: join(dir, "spawns.jsonl") };
  }

  function readSpawns(path: string): Array<Record<string, unknown>> {
    const raw = readFileSync(path, "utf8").trim();
    return raw ? raw.split("\n").map((line) => JSON.parse(line)) : [];
  }

  // Strip ambient worker-child markers so the assertions reflect what
  // `pinAutomationEnv` adds, not whatever the test shell was spawned with.
  function cleanBase(extra: Record<string, string | undefined>) {
    const env: Record<string, string | undefined> = { ...process.env, ...extra };
    delete env[WORKER_CHILD_ENV];
    delete env[USAGE_LIMIT_FILE_ENV];
    return env;
  }

  test("pins the entry harness, keeps the worker-child marker, and never fails over", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "codex,grok", checkInstalled: false, log: () => {} });
    const inheritedHint = join(tmpdir(), `acquirer-inherited-${Date.now()}.json`);

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      // An ancestor worker's hint path must not leak into a pinned child.
      env: { ...cleanBase({ PROBE_LOG: probeLog }), [USAGE_LIMIT_FILE_ENV]: inheritedHint },
      harnessPin: "codex",
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ harness: "codex", workerChild: "1" });
    // The pinned child reports its reset time through its own hint file.
    expect(records[0]?.usageLimitFile).toEqual(expect.any(String));
    expect(records[0]?.usageLimitFile).not.toBe(inheritedHint);
  });

  test("a pinned usage limit records the pinned harness's window without failing over", async () => {
    const { probePath, probeLog } = fixture();
    const failover = await startWorkerFailover({
      raw: "codex,grok",
      checkInstalled: false,
      log: () => {},
    });
    const untilMs = Date.now() + 2 * 3_600_000;

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        PROBE_HINT: JSON.stringify({
          resetsAt: "2am (Asia/Ho_Chi_Minh)",
          untilMs,
          source: "event",
        }),
      }),
      harnessPin: "claude-code",
    });
    expect(await run.completion).toBe(false);

    // One spawn only: no re-spawn on another harness.
    expect(readSpawns(probeLog)).toHaveLength(1);
    expect(failover.limitedUntil("claude-code")).toBe(untilMs);
    expect(failover.activeName).toBe("codex");
    expect(failover.limitedUntil("codex")).toBeNull();

    const pinned: AutomationConfig = {
      id: "product-improvements",
      enabled: true,
      prompt: "p",
      interval: "1h",
      intervalMs: 3_600_000,
      harness: "claude-code",
    };
    expect(defaultHarnessBlockedUntil(pinned)).toBe(untilMs);
    expect(defaultHarnessBlockedUntil({ ...pinned, harness: "codex" })).toBeNull();
    // An unpinned entry still runs on the chain.
    expect(defaultHarnessBlockedUntil({ ...pinned, harness: undefined })).toBeNull();

    // The scheduler skips the due occurrence and "Run now" is refused.
    const dbPath = join(tmpdir(), `acquirer-pinned-limit-${Date.now()}-${Math.random()}.db`);
    let now = 0;
    let spawned = 0;
    const acquirer = new AutomationAcquirer({
      automations: [pinned],
      dbPath,
      now: () => now,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      resolveContext: async () => ({ cwd: tmpdir(), env: {}, release: () => {} }),
      spawnRun: () => {
        spawned++;
        return { completion: Promise.resolve(true), terminate: () => {} };
      },
      spawnManualRun: () => {
        spawned++;
        return { completion: Promise.resolve(true), terminate: () => {} };
      },
    });
    try {
      await acquirer.start();
      now = 3_600_000;
      await acquirer.tick();
      expect(spawned).toBe(0);
      const store = new AutomationStateStore(dbPath);
      expect(store.get(pinned.id)?.nextDueAt).toBe(2 * 3_600_000);
      store.close();

      expect(await acquirer.triggerManual(pinned.id)).toEqual({
        ok: false,
        reason: harnessBlockedReason(untilMs),
      });
      expect(spawned).toBe(0);
    } finally {
      await acquirer.stop();
      rmSync(dbPath, { force: true });
    }
  });

  test("a pinned limit on a non-active chain entry keeps the active harness", async () => {
    const { probePath, probeLog } = fixture();
    const failover = await startWorkerFailover({
      raw: "codex,claude-code",
      checkInstalled: false,
      log: () => {},
    });
    const untilMs = Date.now() + 3_600_000;

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        PROBE_HINT: JSON.stringify({ untilMs, source: "event" }),
      }),
      harnessPin: "claude-code",
    });
    expect(await run.completion).toBe(false);

    expect(readSpawns(probeLog)).toHaveLength(1);
    expect(failover.activeName).toBe("codex");
    expect(failover.limitedUntil("claude-code")).toBe(untilMs);
  });

  test("a pinned limit on the active harness fails the chain over for other jobs", async () => {
    const { probePath, probeLog } = fixture();
    const failover = await startWorkerFailover({
      raw: "claude-code,codex",
      checkInstalled: false,
      log: () => {},
    });
    const untilMs = Date.now() + 3_600_000;

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        PROBE_HINT: JSON.stringify({ untilMs, source: "event" }),
      }),
      harnessPin: "claude-code",
    });
    expect(await run.completion).toBe(false);

    // The pinned run itself is never re-spawned on codex.
    expect(readSpawns(probeLog)).toHaveLength(1);
    expect(failover.limitedUntil("claude-code")).toBe(untilMs);
    expect(failover.activeName).toBe("codex");
  });

  test("a pinned limit without a reset time uses the fallback cooldown", async () => {
    const { probePath, probeLog } = fixture();
    const failover = await startWorkerFailover({
      raw: "codex,grok",
      checkInstalled: false,
      log: () => {},
    });

    const before = Date.now();
    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        PROBE_HINT: JSON.stringify({ source: "event" }),
      }),
      harnessPin: "claude-code",
    });
    expect(await run.completion).toBe(false);

    const until = failover.limitedUntil("claude-code");
    expect(until).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(failover.activeName).toBe("codex");
  });

  test("fails over to the next harness when the entry did not pin one", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "codex,grok", checkInstalled: false, log: () => {} });

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({ PROBE_LOG: probeLog }),
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records.length).toBeGreaterThanOrEqual(2);
    expect(records[0]).toMatchObject({ harness: "codex", workerChild: "1" });
    expect(records[0]?.usageLimitFile).not.toBeNull();
    expect(records[1]).toMatchObject({ harness: "grok", workerChild: "1" });
  });

  test("an estimation sweep pins the entry harness and never fails over", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "codex,grok", checkInstalled: false, log: () => {} });

    const previousEntry = process.argv[1];
    process.argv[1] = probePath;
    try {
      const run = spawnEstimationSweep(
        {
          id: "groom",
          enabled: true,
          query: "q",
          interval: "6h",
          intervalMs: 21_600_000,
          harness: "claude-code",
        },
        { cwd: process.cwd(), env: cleanBase({ PROBE_LOG: probeLog }), release() {} },
      );
      expect(await run.completion).toBe(false);
    } finally {
      process.argv[1] = previousEntry;
    }

    const records = readSpawns(probeLog);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ harness: "claude-code", workerChild: "1" });
    expect(records[0]?.usageLimitFile).toEqual(expect.any(String));
    expect(records[0]?.argv).toContain("--estimate");
  });

  test("a pin to a non-primary harness drops the inherited AGENT_CLI_PATH", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "claude-code,codex", checkInstalled: false, log: () => {} });

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        AGENT_HARNESS: "claude-code",
        AGENT_CLI_PATH: "/opt/custom/claude",
      }),
      harnessPin: "codex",
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ harness: "codex", cliPath: null });
  });

  test("a pin to the primary harness keeps AGENT_CLI_PATH", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "claude-code,codex", checkInstalled: false, log: () => {} });

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        AGENT_HARNESS: "claude-code",
        AGENT_CLI_PATH: "/opt/custom/claude",
      }),
      harnessPin: "claude-code",
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      harness: "claude-code",
      cliPath: "/opt/custom/claude",
    });
  });

  test("a pin to a non-claude harness drops the inherited CLAUDE_CLI_PATH fallback", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "claude-code,codex", checkInstalled: false, log: () => {} });

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        AGENT_HARNESS: "claude-code",
        CLAUDE_CLI_PATH: "/opt/custom/claude",
      }),
      harnessPin: "codex",
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ harness: "codex", claudeCliPath: null });
  });

  test("a pin to claude-code keeps the inherited CLAUDE_CLI_PATH", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "codex,claude-code", checkInstalled: false, log: () => {} });

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env: cleanBase({
        PROBE_LOG: probeLog,
        AGENT_HARNESS: "codex",
        CLAUDE_CLI_PATH: "/opt/custom/claude",
      }),
      harnessPin: "claude-code",
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      harness: "claude-code",
      claudeCliPath: "/opt/custom/claude",
    });
  });

  test("a pin that changes the harness drops the inherited model", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "claude-code,codex", checkInstalled: false, log: () => {} });

    const env = automationRunEnv(
      {
        id: "triage",
        enabled: true,
        prompt: "p",
        interval: "1h",
        intervalMs: 3_600_000,
        harness: "codex",
      },
      cleanBase({
        PROBE_LOG: probeLog,
        AGENT_HARNESS: "claude-code",
        AGENT_MODEL: "claude-sonnet",
      }),
    );

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env,
      harnessPin: "codex",
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ harness: "codex", model: null });
  });

  test("a model-only entry scopes its model to the primary and keeps failover", async () => {
    const { probePath, probeLog } = fixture();
    await startWorkerFailover({ raw: "codex,grok", checkInstalled: false, log: () => {} });

    const base = cleanBase({ PROBE_LOG: probeLog, AGENT_HARNESS: "codex,grok" });
    delete base.AGENT_MODEL;
    delete base.AGENT_EFFORT;
    const env = automationRunEnv(
      {
        id: "triage",
        enabled: true,
        prompt: "p",
        interval: "1h",
        intervalMs: 3_600_000,
        model: "gpt-5-codex",
      },
      base,
    );

    const run = spawnAutomationProcess(process.execPath, [probePath], {
      cwd: process.cwd(),
      env,
    });
    expect(await run.completion).toBe(false);

    const records = readSpawns(probeLog);
    expect(records.length).toBeGreaterThanOrEqual(2);
    // The model rides on the primary's own CODEX_MODEL, which the grok
    // fallback never reads, so failover still runs with grok's default model.
    expect(records[0]).toMatchObject({ harness: "codex", model: null, codexModel: "gpt-5-codex" });
    expect(records[1]).toMatchObject({ harness: "grok", model: null, grokModel: null });
  });
});
