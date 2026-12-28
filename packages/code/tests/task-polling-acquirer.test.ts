import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  createAsanaChangeDetector,
  createMarkdownChangeDetector,
} from "../src/lib/acquirers/change-detector";
import { processedTaskId, TaskPollingAcquirer } from "../src/lib/acquirers/task-polling";
import { runTaskViaCli } from "../src/lib/acquirers/run-task-cli";
import type { ReadyTask, TaskExecutionResult } from "../src/lib/acquirers/task-polling";
import type { PickupGate } from "../src/lib/worker/schedule";
import { RUN_OUTCOME_FILE_ENV } from "../src/lib/worker/run-outcome-protocol";
import type { RunOutcomeHint } from "../src/lib/worker/run-outcome-protocol";
import { TASK_SKIP_EXIT_CODE } from "../src/lib/worker/usage-limit-protocol";
import { processGroupAlive } from "../src/lib/worker/process-group";
import { TASK_POLL_LAST_DRAIN_KEY, WorkerState } from "../src/lib/state/worker-state";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import {
  actionedSourceKey,
  createTaskActionedGate,
  recordTaskActioned,
} from "../src/lib/task/actioned-state";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import type { Task } from "../src/types/task-tracker";

function uniqueDir(prefix: string): string {
  return join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

/** Deterministic synchronization gate for tests (preferred over sleeps). */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  // oxlint-disable-next-line promise/avoid-new -- test synchronization gate.
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("runTaskViaCli", () => {
  test("reports the spawned child pid before the run settles", async () => {
    const dir = uniqueDir("task-via-cli");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-task.ts");
    writeFileSync(script, "process.exit(0)\n");
    const originalArgv1 = process.argv[1];
    const spawnedPids: number[] = [];
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-child-pid", [], {
        env: { ...process.env },
        onChildSpawn: (pid) => spawnedPids.push(pid),
      });
      expect(result).toBe(true);
      expect(spawnedPids).toHaveLength(1);
      expect(spawnedPids[0]).toBeGreaterThan(0);
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports the run status the child recorded before a clean exit", async () => {
    const dir = uniqueDir("task-via-cli-outcome");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-escalated.ts");
    writeFileSync(
      script,
      `require("fs").writeFileSync(process.env.${RUN_OUTCOME_FILE_ENV}, JSON.stringify({ status: "escalated", reason: "blocked: gate" }));\n`,
    );
    const originalArgv1 = process.argv[1];
    const outcomes: unknown[] = [];
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-escalated", [], {
        env: { ...process.env },
        onOutcome: (outcome) => outcomes.push(outcome),
      });
      expect(result).toBe(true);
      expect(outcomes).toEqual([{ status: "escalated", reason: "blocked: gate" }]);
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports a child killed by a shutdown abort as interrupted, not failed", async () => {
    const dir = uniqueDir("task-via-cli-abort");
    mkdirSync(dir, { recursive: true });
    // Hangs so the abort always arrives while the child is alive.
    const script = join(dir, "fake-hang.ts");
    writeFileSync(script, "setInterval(() => {}, 1000)\n");
    const originalArgv1 = process.argv[1];
    const controller = new AbortController();
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-abort", [], {
        env: { ...process.env },
        signal: controller.signal,
        // The listener is registered right after the spawn callback, so abort
        // on a later tick instead of inside it.
        onChildSpawn: () => setTimeout(() => controller.abort(), 50),
      });
      expect(result).toBe("interrupted");
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cancelled child that ignores SIGTERM is SIGKILLed after the requested grace", async () => {
    const dir = uniqueDir("task-via-cli-stubborn");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-stubborn.ts");
    writeFileSync(script, "process.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n");
    const originalArgv1 = process.argv[1];
    const controller = new AbortController();
    let pid: number | undefined;
    const started = Date.now();
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-stubborn", [], {
        env: { ...process.env },
        signal: controller.signal,
        onChildSpawn: (childPid) => {
          pid = childPid;
          setTimeout(() => controller.abort({ cancelGraceMs: 300 }), 50);
        },
      });
      const elapsed = Date.now() - started;
      expect(result).toBe("interrupted");
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(pid).toBeGreaterThan(0);
      expect(processGroupAlive(pid!)).toBe(false);
    } finally {
      process.argv[1] = originalArgv1;
      if (pid !== undefined) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cancel also stops a harness group the child started in its own session", async () => {
    // The harness is spawned with `spawnReapable` (setsid), so it is outside
    // the child's process group; here it also ignores SIGTERM.
    const dir = uniqueDir("task-via-cli-setsid");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-harness-parent.ts");
    const pidFile = join(dir, "grandchild.pid");
    writeFileSync(
      script,
      [
        'import { spawn } from "node:child_process";',
        "const grandchild = spawn(",
        '  "sh",',
        `  ["-c", ${JSON.stringify(`trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 0.1; done`)}],`,
        '  { detached: true, stdio: "ignore" },',
        ");",
        "grandchild.unref();",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const originalArgv1 = process.argv[1];
    const controller = new AbortController();
    let grandchild: number | undefined;
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-setsid", [], {
        env: { ...process.env },
        signal: controller.signal,
        onChildSpawn: () => {
          const poll = setInterval(() => {
            if (!existsSync(pidFile)) return;
            const pid = Number(readFileSync(pidFile, "utf8").trim());
            if (!pid) return;
            clearInterval(poll);
            grandchild = pid;
            controller.abort({ cancelGraceMs: 300 });
          }, 20);
        },
      });
      expect(result).toBe("interrupted");
      expect(grandchild).toBeGreaterThan(0);
      expect(processGroupAlive(grandchild!)).toBe(false);
    } finally {
      process.argv[1] = originalArgv1;
      if (grandchild !== undefined) {
        try {
          process.kill(-grandchild, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports a child that exits on its own SIGTERM during a drain as interrupted", async () => {
    // A service manager (systemd's default KillMode) signals every process in
    // the service at once, so the child can exit 143 before the drain aborts it.
    const dir = uniqueDir("task-via-cli-drain-143");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-sigterm.ts");
    writeFileSync(script, "process.exit(143)\n");
    const originalArgv1 = process.argv[1];
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-drain-143", [], {
        env: { ...process.env },
        isDraining: () => true,
      });
      expect(result).toBe("interrupted");
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps a termination exit a failure when the worker is not draining", async () => {
    const dir = uniqueDir("task-via-cli-143");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-sigterm.ts");
    writeFileSync(script, "process.exit(143)\n");
    const originalArgv1 = process.argv[1];
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-143", [], {
        env: { ...process.env },
        isDraining: () => false,
      });
      expect(result).toBe(false);
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps a genuine failure during a drain a failure", async () => {
    const dir = uniqueDir("task-via-cli-drain-fail");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-fail.ts");
    writeFileSync(script, "process.exit(1)\n");
    const originalArgv1 = process.argv[1];
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-drain-fail", [], {
        env: { ...process.env },
        isDraining: () => true,
      });
      expect(result).toBe(false);
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps a genuine non-zero exit a failure even when it is not interrupted", async () => {
    const dir = uniqueDir("task-via-cli-fail");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-fail.ts");
    writeFileSync(script, "process.exit(1)\n");
    const originalArgv1 = process.argv[1];
    try {
      process.argv[1] = script;
      const result = await runTaskViaCli("local-fail", [], { env: { ...process.env } });
      expect(result).toBe(false);
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createMarkdownChangeDetector", () => {
  let tasksDir: string;

  beforeEach(() => {
    tasksDir = uniqueDir("md-detector");
    mkdirSync(tasksDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tasksDir, { recursive: true, force: true });
  });

  test("first run (null cursor) reports changed when files exist", async () => {
    writeFileSync(join(tasksDir, "task-1.md"), "# Task 1");
    const detector = createMarkdownChangeDetector(tasksDir);

    const result = await detector.changesSince(null);
    expect(result.changed).toBe(true);
    expect(result.nextCursor).not.toBeNull();
  });

  test("no change when nothing was modified since the cursor", async () => {
    writeFileSync(join(tasksDir, "task-1.md"), "# Task 1");
    const detector = createMarkdownChangeDetector(tasksDir);

    const first = await detector.changesSince(null);
    const second = await detector.changesSince(first.nextCursor);
    expect(second.changed).toBe(false);
    expect(second.nextCursor).toBe(first.nextCursor);
  });

  test("detects a modified file", async () => {
    const file = join(tasksDir, "task-1.md");
    writeFileSync(file, "# Task 1");
    const detector = createMarkdownChangeDetector(tasksDir);
    const first = await detector.changesSince(null);

    // Bump mtime well past the cursor.
    const future = new Date(Date.now() + 5000);
    utimesSync(file, future, future);

    const second = await detector.changesSince(first.nextCursor);
    expect(second.changed).toBe(true);
    expect(Number(second.nextCursor)).toBeGreaterThan(Number(first.nextCursor));
  });

  test("detects a new file", async () => {
    writeFileSync(join(tasksDir, "task-1.md"), "# Task 1");
    const detector = createMarkdownChangeDetector(tasksDir);
    const first = await detector.changesSince(null);

    const newFile = join(tasksDir, "task-2.md");
    writeFileSync(newFile, "# Task 2");
    const future = new Date(Date.now() + 5000);
    utimesSync(newFile, future, future);

    const second = await detector.changesSince(first.nextCursor);
    expect(second.changed).toBe(true);
  });

  test("ignores non-markdown files and missing directory", async () => {
    writeFileSync(join(tasksDir, "notes.txt"), "not a task");
    const detector = createMarkdownChangeDetector(tasksDir);
    expect((await detector.changesSince(null)).changed).toBe(false);

    const missing = createMarkdownChangeDetector(join(tasksDir, "nope"));
    const result = await missing.changesSince("123");
    expect(result.changed).toBe(false);
    expect(result.nextCursor).toBe("123");
  });
});

describe("TaskPollingAcquirer", () => {
  let dbPath: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;

  beforeEach(() => {
    dbPath = join(tmpdir(), `acq-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
  });

  afterEach(() => {
    workerState.close();
    queue.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  function makeAcquirer(options: {
    detectorResults: Array<{ changed: boolean; nextCursor: string | null }>;
    tasks: ReadyTask[];
    executed: string[];
    executeResult?: TaskExecutionResult;
    recordedOutcome?: RunOutcomeHint;
    gate?: PickupGate;
    isTaskActionedUnchanged?: (task: ReadyTask) => Promise<boolean>;
    harnessBlockedUntil?: () => number | undefined;
  }) {
    let call = 0;
    const seenCursors: (string | null)[] = [];
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      gate: options.gate,
      isTaskActionedUnchanged: options.isTaskActionedUnchanged,
      harnessBlockedUntil: options.harnessBlockedUntil,
      detector: {
        source: "markdown",
        async changesSince(cursor) {
          seenCursors.push(cursor);
          const result =
            options.detectorResults[Math.min(call, options.detectorResults.length - 1)];
          call++;
          return result!;
        },
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks: options.tasks }),
      executeTask: async (key, onOutcome) => {
        options.executed.push(key);
        if (options.recordedOutcome) onOutcome(options.recordedOutcome);
        return options.executeResult ?? true;
      },
    });
    return { acquirer, seenCursors };
  }

  test("logs the reason a held child recorded before it skipped", async () => {
    const dir = uniqueDir("task-polling-held");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-held.ts");
    writeFileSync(
      script,
      `require("fs").writeFileSync(process.env.${RUN_OUTCOME_FILE_ENV}, JSON.stringify({ status: "escalated", reason: "held: apply the label" }));\nprocess.exit(${TASK_SKIP_EXIT_CODE});\n`,
    );
    const log = spyOn(console, "log");
    const results: TaskExecutionResult[] = [];
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        async changesSince() {
          return { changed: true, nextCursor: "1" };
        },
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks: [{ key: "TASK-1", updated: "a" }] }),
      executeTask: async (key, onOutcome) => {
        const result = await runTaskViaCli(key, [], {
          env: { ...process.env },
          entrypoint: script,
          onOutcome,
        });
        results.push(result);
        return result;
      },
    });
    try {
      await acquirer.tick();
      expect(results).toEqual(["skipped"]);
      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines).toContainEqual(
        expect.stringContaining("TASK-1 skipped (held: apply the label)"),
      );
      expect(lines.join("\n")).not.toContain("previous attempt reported incomplete");
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads task_query dynamically and stays dormant while it is absent", async () => {
    let query: string | undefined;
    const seenQueries: string[] = [];
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: () => query,
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        async changesSince() {
          return { changed: true, nextCursor: "1" };
        },
      },
      workerState,
      queue,
      searchTasks: async (activeQuery) => {
        seenQueries.push(activeQuery);
        return { tasks: [] };
      },
      executeTask: async () => true,
    });

    await acquirer.tick();
    expect(seenQueries).toEqual([]);
    query = "status=ready";
    await acquirer.tick();
    expect(seenQueries).toEqual(["status=ready"]);
  });

  test("executes query matches when a change is detected", async () => {
    const executed: string[] = [];
    const { acquirer } = makeAcquirer({
      detectorResults: [{ changed: true, nextCursor: "100" }],
      tasks: [
        { key: "TASK-1", updated: "a" },
        { key: "TASK-2", updated: "b" },
      ],
      executed,
    });

    await acquirer.tick();
    expect(executed).toEqual(["TASK-1", "TASK-2"]);
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("100");
  });

  test("starts every eligible task before awaiting the batch", async () => {
    const started: string[] = [];
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bothStarted = deferred();
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => ({ changed: true, nextCursor: "100" }),
      },
      workerState,
      queue,
      searchTasks: async () => ({
        tasks: [
          { key: "TASK-1", updated: "a" },
          { key: "TASK-2", updated: "b" },
        ],
      }),
      executeTask: async (key) => {
        started.push(key);
        if (started.length === 2) bothStarted.resolve();
        await gate;
        return true;
      },
    });

    const tick = acquirer.tick();
    await bothStarted.promise;
    expect(started).toEqual(["TASK-1", "TASK-2"]);
    release();
    await tick;
  });

  test("keeps polling while a previous batch is still running", async () => {
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const startedSignals = new Map<string, ReturnType<typeof deferred>>();
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    let cursor = 0;
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => ({ changed: true, nextCursor: String(++cursor) }),
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: (key) => {
        started.push(key);
        startedSignals.get(key)?.resolve();
        // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
        return new Promise<boolean>((resolve) => {
          releases.set(key, () => resolve(true));
        });
      },
    });

    const firstStarted = deferred();
    startedSignals.set("TASK-1", firstStarted);
    const firstTick = acquirer.tick();
    await firstStarted.promise;
    expect(started).toEqual(["TASK-1"]);

    // A new task becomes available while TASK-1 is still running: the next
    // tick must pick it up instead of waiting for the first batch to settle.
    const secondStarted = deferred();
    startedSignals.set("TASK-2", secondStarted);
    tasks.push({ key: "TASK-2", updated: "b" });
    const secondTick = acquirer.tick();
    await secondStarted.promise;
    expect(started).toEqual(["TASK-1", "TASK-2"]);

    releases.get("TASK-1")!();
    releases.get("TASK-2")!();
    await Promise.all([firstTick, secondTick]);
  });

  test("an edited task waits for its in-flight run instead of running twice", async () => {
    const started: string[] = [];
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = deferred();
    let cursor = 0;
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => ({ changed: true, nextCursor: String(++cursor) }),
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: async (key) => {
        started.push(key);
        if (started.length === 1) {
          firstStarted.resolve();
          await gate;
        }
        return true;
      },
    });

    const firstTick = acquirer.tick();
    await firstStarted.promise;
    expect(started).toEqual(["TASK-1"]);

    // Edited mid-run: the new stamp must not start a concurrent second run.
    tasks[0] = { key: "TASK-1", updated: "b" };
    await acquirer.tick();
    expect(started).toEqual(["TASK-1"]);

    release();
    await firstTick;

    // The edit is picked up once the first run finishes.
    await acquirer.tick();
    expect(started).toEqual(["TASK-1", "TASK-1"]);
  });

  test("an edited in-flight task advances the cursor without re-querying every tick", async () => {
    const started: string[] = [];
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = deferred();
    let searchCalls = 0;
    // Cursor-based detector: the high-water mark is the latest observed change.
    let latestChange = "1";
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async (cursor) => ({
          changed: cursor === null || Number(cursor) < Number(latestChange),
          nextCursor: latestChange,
        }),
      },
      workerState,
      queue,
      searchTasks: async () => {
        searchCalls++;
        return { tasks };
      },
      executeTask: async (key) => {
        started.push(key);
        if (started.length === 1) {
          firstStarted.resolve();
          await gate;
        }
        return true;
      },
    });

    const firstTick = acquirer.tick();
    await firstStarted.promise;

    // Edited mid-run: the cursor advances past the edit instead of being held.
    tasks[0] = { key: "TASK-1", updated: "b" };
    latestChange = "2";
    await acquirer.tick();
    expect(started).toEqual(["TASK-1"]);
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("2");
    expect(searchCalls).toBe(2);

    // Ticks while the run is still in flight must not re-query the tracker.
    await acquirer.tick();
    await acquirer.tick();
    expect(searchCalls).toBe(2);

    release();
    await firstTick;

    // The settled run re-admits the edit exactly once, then stops re-querying.
    await acquirer.tick();
    expect(started).toEqual(["TASK-1", "TASK-1"]);
    expect(searchCalls).toBe(3);
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("2");
  });

  test("an Asana change hidden by a second full sync during the first run is still picked up", async () => {
    const started: string[] = [];
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    const release = deferred();
    const firstStarted = deferred();
    // Events API semantics: a call without a token is a full sync whose token
    // starts after every event so far, so those events never reach a page.
    const events: string[] = [];
    const pages: Array<{ sync: string | undefined; events: number }> = [];
    const acquirer = new TaskPollingAcquirer({
      trackerType: "asana",
      query: "status=todo",
      intervalSeconds: 60,
      detector: createAsanaChangeDetector(async (sync) => {
        const page = sync === undefined ? [] : events.slice(Number(sync));
        pages.push({ sync, events: page.length });
        return { events: page, sync: String(events.length), fullSync: sync === undefined };
      }),
      workerState,
      queue,
      searchTasks: async () => ({ tasks: [...tasks] }),
      executeTask: async (key) => {
        started.push(key);
        if (key === "TASK-1") {
          firstStarted.resolve();
          await release.promise;
        }
        return true;
      },
    });

    const firstTick = acquirer.tick();
    await firstStarted.promise;

    // The first tick has not saved its token yet, so this one syncs in full too.
    tasks.push({ key: "TASK-2", updated: "a" });
    events.push("TASK-2 added");
    await acquirer.tick();
    expect(started).toEqual(["TASK-1", "TASK-2"]);
    expect(workerState.getCursor("asana")?.cursorValue).toBe("1");

    // The settled first run must not put its older token back.
    release.resolve();
    await firstTick;
    expect(workerState.getCursor("asana")?.cursorValue).toBe("1");
    await acquirer.tick();
    expect(started).toEqual(["TASK-1", "TASK-2"]);
    expect(pages).toEqual([
      { sync: undefined, events: 0 },
      { sync: undefined, events: 0 },
      { sync: "1", events: 0 },
    ]);
  });

  test("a rejected sibling does not suppress the deferred cursor rollback", async () => {
    const tasks: ReadyTask[] = [
      { key: "TASK-1", updated: "a" },
      { key: "TASK-2", updated: "b" },
    ];
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = deferred();
    let cursor = 0;
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => ({ changed: true, nextCursor: String(++cursor) }),
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: async (key) => {
        if (key === "TASK-2") {
          throw new Error("boom");
        }
        firstStarted.resolve();
        await gate;
        return "deferred";
      },
    });

    const firstTick = acquirer.tick();
    await firstStarted.promise;

    // An overlapping tick sees no new work and advances the cursor first.
    await acquirer.tick();
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("2");

    release();
    await firstTick; // must not throw despite the rejected sibling

    // The deferred task rolled the cursor back so its change is re-detected,
    // even though its sibling rejected.
    expect(queue.hasProcessed("markdown", "task:TASK-1:a")).toBe(false);
    expect(workerState.getCursor("markdown")).toBeNull();
  });

  test("a searchTasks failure does not advance the cursor", async () => {
    workerState.setCursor("markdown", "42");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => ({ changed: true, nextCursor: "100" }),
      },
      workerState,
      queue,
      searchTasks: async () => {
        throw new Error("tracker down");
      },
      executeTask: async () => true,
    });

    try {
      await acquirer.tick(); // must not throw
    } finally {
      console.warn = originalWarn;
    }

    expect(workerState.getCursor("markdown")?.cursorValue).toBe("42");
    expect(warnings.some((line) => line.includes("tracker down"))).toBe(true);
  });

  test("start() arms the interval before the first batch settles", async () => {
    const started: string[] = [];
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    let releaseFirst!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = deferred();
    const secondStarted = deferred();
    let cursor = 0;

    const interval = spyOn(globalThis, "setInterval").mockImplementation(
      (() => 0) as unknown as typeof setInterval,
    );

    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => ({ changed: true, nextCursor: String(++cursor) }),
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: async (key) => {
        started.push(key);
        if (key === "TASK-1") {
          firstStarted.resolve();
          await gate;
        } else {
          secondStarted.resolve();
        }
        return true;
      },
    });

    try {
      const startPromise = acquirer.start();
      await firstStarted.promise;
      // The interval was armed while the first batch was still running.
      expect(interval).toHaveBeenCalledTimes(1);
      const fireInterval = interval.mock.calls[0]![0] as unknown as () => void;

      // A task appearing mid-batch is picked up on the next interval fire.
      tasks.push({ key: "TASK-2", updated: "b" });
      fireInterval();
      await secondStarted.promise;
      expect(started).toEqual(["TASK-1", "TASK-2"]);

      releaseFirst();
      await startPromise;
    } finally {
      interval.mockRestore();
    }
  });

  test("a deferred task clears the cursor even after an overlapping tick advanced it", async () => {
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = deferred();
    let cursor = 0;
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => ({ changed: true, nextCursor: String(++cursor) }),
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: async () => {
        firstStarted.resolve();
        await gate;
        return "deferred";
      },
    });

    const firstTick = acquirer.tick();
    await firstStarted.promise;

    // An overlapping tick sees no new work and advances the cursor first.
    const secondTick = acquirer.tick();
    await secondTick;
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("2");

    release();
    await firstTick;

    // The deferred task dropped its claim and cleared the cursor so the change
    // is re-detected instead of being consumed by the overlapping tick.
    expect(queue.hasProcessed("markdown", "task:TASK-1:a")).toBe(false);
    expect(workerState.getCursor("markdown")).toBeNull();
  });

  test("a deferred task is re-evaluated even when the cursor was not rolled back", async () => {
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    const started: string[] = [];
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = deferred();
    let latestChange = "2";
    workerState.setCursor("markdown", "1");
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async (cursor) => ({
          changed: cursor === null || Number(cursor) < Number(latestChange),
          nextCursor: latestChange,
        }),
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: async (key) => {
        started.push(key);
        firstStarted.resolve();
        await gate;
        return "deferred";
      },
    });

    const firstTick = acquirer.tick();
    await firstStarted.promise;

    // An overlapping tick detects an unrelated newer change and advances the
    // cursor past the deferred task's stamp, so the rollback below cannot win.
    latestChange = "3";
    await acquirer.tick();
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("3");

    release();
    await firstTick;
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("3");

    // Only the explicit deferred tracking can bring the task back: detection
    // reports no change at the newer cursor.
    await acquirer.tick();
    expect(started).toEqual(["TASK-1", "TASK-1"]);
  });

  test("a mid-run edit is re-admitted after a worker restart", async () => {
    const started: string[] = [];
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = deferred();
    let cursor = 0;
    const detector = {
      source: "markdown",
      changesSince: async () => ({ changed: true, nextCursor: String(++cursor) }),
    };
    const first = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector,
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: async (key) => {
        started.push(key);
        if (started.length === 1) {
          firstStarted.resolve();
          await gate;
        }
        return true;
      },
    });

    const firstTick = first.tick();
    await firstStarted.promise;

    // Edited mid-run: the new stamp is persisted and the cursor advances.
    tasks[0] = { key: "TASK-1", updated: "b" };
    await first.tick();
    expect(started).toEqual(["TASK-1"]);
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("2");

    // Simulate a crash before the in-flight run settles: a fresh acquirer has
    // no in-memory pending state but must replay the persisted edit.
    const restarted = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector,
      workerState,
      queue,
      searchTasks: async () => ({ tasks }),
      executeTask: async (key) => {
        started.push(key);
        return true;
      },
    });
    await restarted.tick();
    expect(started).toEqual(["TASK-1", "TASK-1"]);

    release();
    await firstTick;
  });

  test("does not evaluate when nothing changed", async () => {
    const executed: string[] = [];
    const { acquirer } = makeAcquirer({
      detectorResults: [{ changed: false, nextCursor: "100" }],
      tasks: [{ key: "TASK-1", updated: "a" }],
      executed,
    });

    await acquirer.tick();
    expect(executed).toEqual([]);
  });

  test("dedupes tasks by (key, updated) across ticks", async () => {
    const executed: string[] = [];
    const { acquirer } = makeAcquirer({
      detectorResults: [
        { changed: true, nextCursor: "100" },
        { changed: true, nextCursor: "200" },
      ],
      tasks: [{ key: "TASK-1", updated: "a" }],
      executed,
    });

    await acquirer.tick();
    await acquirer.tick();
    expect(executed).toEqual(["TASK-1"]); // second tick deduped
  });

  test("re-executes a task when its updated stamp changes", async () => {
    const executed: string[] = [];
    const tasks: ReadyTask[] = [{ key: "TASK-1", updated: "a" }];
    const { acquirer } = makeAcquirer({
      detectorResults: [
        { changed: true, nextCursor: "100" },
        { changed: true, nextCursor: "200" },
      ],
      tasks,
      executed,
    });

    await acquirer.tick();
    tasks[0] = { key: "TASK-1", updated: "b" };
    await acquirer.tick();
    expect(executed).toEqual(["TASK-1", "TASK-1"]);
  });

  test("a failing task does not loop while its stamp is unchanged", async () => {
    const executed: string[] = [];
    const { acquirer } = makeAcquirer({
      detectorResults: [
        { changed: true, nextCursor: "100" },
        { changed: true, nextCursor: "200" },
      ],
      tasks: [{ key: "TASK-1", updated: "a" }],
      executed,
      executeResult: false,
    });

    await acquirer.tick();
    await acquirer.tick();
    expect(executed).toEqual(["TASK-1"]);
  });

  test("a retry-gate skip is logged as skipped, not completed, and stays deduped", async () => {
    const executed: string[] = [];
    const { acquirer } = makeAcquirer({
      detectorResults: [
        { changed: true, nextCursor: "100" },
        { changed: true, nextCursor: "200" },
      ],
      tasks: [{ key: "DEV-188", updated: "a" }],
      executed,
      executeResult: "skipped",
    });

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await acquirer.tick();
      await acquirer.tick();
    } finally {
      console.log = originalLog;
    }

    expect(executed).toEqual(["DEV-188"]); // the claim survives the second tick
    expect(
      logs.some(
        (line) =>
          line.includes("⏭️") &&
          line.includes("DEV-188") &&
          line.includes("skipped (previous attempt reported incomplete; ticket unchanged)"),
      ),
    ).toBe(true);
    expect(logs.some((line) => line.includes("✅") && line.includes("DEV-188 completed"))).toBe(
      false,
    );
    expect(queue.hasProcessed("markdown", "task:DEV-188:a")).toBe(true);
  });

  test("a run recorded as escalated is logged as escalated, not completed", async () => {
    const { acquirer } = makeAcquirer({
      detectorResults: [{ changed: true, nextCursor: "100" }],
      tasks: [{ key: "DEV-7", updated: "a" }],
      executed: [],
      recordedOutcome: { status: "escalated", reason: "blocked: no access" },
    });

    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await acquirer.tick();
      const lines = log.mock.calls.map((args) => args.join(" "));
      expect(lines).toContain("🛑 [poll:markdown] DEV-7 escalated: blocked: no access");
      expect(lines.some((line) => line.includes("DEV-7 completed"))).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  test("a deferred task retries while completed tasks stay deduped", async () => {
    const executed: string[] = [];
    const seenCursors: (string | null)[] = [];
    let deferredOnce = false;
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        async changesSince(cursor) {
          seenCursors.push(cursor);
          return { changed: true, nextCursor: "100" };
        },
      },
      workerState,
      queue,
      searchTasks: async () => ({
        tasks: [
          { key: "TASK-1", updated: "a" },
          { key: "TASK-2", updated: "b" },
        ],
      }),
      executeTask: async (key) => {
        executed.push(key);
        if (key === "TASK-2" && !deferredOnce) {
          deferredOnce = true;
          return "deferred";
        }
        return true;
      },
    });

    await acquirer.tick();
    expect(workerState.getCursor("markdown")).toBeNull();
    expect(queue.hasProcessed("markdown", "task:TASK-1:a")).toBe(true);
    expect(queue.hasProcessed("markdown", "task:TASK-2:b")).toBe(false);

    await acquirer.tick();
    expect(executed).toEqual(["TASK-1", "TASK-2", "TASK-2"]);
    expect(seenCursors).toEqual([null, null]);
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("100");
    expect(queue.hasProcessed("markdown", "task:TASK-2:b")).toBe(true);
  });

  test("resumes from the persisted cursor", async () => {
    workerState.setCursor("markdown", "42");
    const executed: string[] = [];
    const { acquirer, seenCursors } = makeAcquirer({
      detectorResults: [{ changed: false, nextCursor: "42" }],
      tasks: [],
      executed,
    });

    await acquirer.tick();
    expect(seenCursors).toEqual(["42"]);
  });

  test("processedTaskId is empty-stamp when updated is missing", () => {
    expect(processedTaskId({ key: "DEV-87" })).toBe("task:DEV-87:");
    expect(processedTaskId({ key: "DEV-87", updated: "  " })).toBe("task:DEV-87:");
    expect(processedTaskId({ key: "DEV-87", updated: "2026-08-25T18:14:06.827+0700" })).toBe(
      "task:DEV-87:2026-08-25T18:14:06.827+0700",
    );
  });

  test("logs when every matching task is skipped as already processed", async () => {
    const executed: string[] = [];
    const { acquirer } = makeAcquirer({
      detectorResults: [
        { changed: true, nextCursor: "100" },
        { changed: true, nextCursor: "200" },
      ],
      tasks: [{ key: "DEV-87", updated: "a" }],
      executed,
    });

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await acquirer.tick();
      logs.length = 0;
      await acquirer.tick();
    } finally {
      console.log = originalLog;
    }

    expect(executed).toEqual(["DEV-87"]);
    expect(
      logs.some((line) => line.includes("skipping DEV-87") && line.includes("already processed")),
    ).toBe(true);
  });

  test("a later stamp retriggers after an empty-stamp claim", async () => {
    const executed: string[] = [];
    const tasks: ReadyTask[] = [{ key: "DEV-87" }];
    const { acquirer } = makeAcquirer({
      detectorResults: [
        { changed: true, nextCursor: "100" },
        { changed: true, nextCursor: "200" },
      ],
      tasks,
      executed,
    });

    await acquirer.tick();
    tasks[0] = { key: "DEV-87", updated: "2026-08-25T18:14:06.827+0700" };
    await acquirer.tick();
    expect(executed).toEqual(["DEV-87", "DEV-87"]);
  });

  test("warns when a matching task has no update stamp", async () => {
    const executed: string[] = [];
    const { acquirer } = makeAcquirer({
      detectorResults: [{ changed: true, nextCursor: "100" }],
      tasks: [{ key: "DEV-87" }],
      executed,
    });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      await acquirer.tick();
    } finally {
      console.warn = originalWarn;
    }

    expect(executed).toEqual(["DEV-87"]);
    expect(
      warnings.some(
        (line) =>
          line.includes("DEV-87") &&
          line.includes("no update stamp") &&
          line.includes("will not retrigger"),
      ),
    ).toBe(true);
  });

  test("a detector error is contained and does not advance the cursor", async () => {
    workerState.setCursor("markdown", "42");
    const acquirer = new TaskPollingAcquirer({
      trackerType: "markdown",
      query: "status=todo",
      intervalSeconds: 60,
      detector: {
        source: "markdown",
        changesSince: async () => {
          throw new Error("boom");
        },
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks: [] }),
      executeTask: async () => true,
    });

    await acquirer.tick(); // must not throw
    expect(workerState.getCursor("markdown")?.cursorValue).toBe("42");
  });

  describe("actioned-ticket gating", () => {
    test("github: an actioned ticket is not re-picked, but a description edit re-arms it", async () => {
      let githubTask: Task = {
        key: "42",
        summary: "Login is broken",
        issueType: "Issue",
        status: "open",
        reporter: "octocat",
        labels: ["intern"],
        components: [],
        fixVersions: [],
        created: "",
        updated: "2026-01-01T00:00:00Z",
        raw: { number: 42, title: "Login is broken", body: "Fix login", state: "open" },
      };
      const tracker = {
        getTask: async () => githubTask,
        extractDescriptionText: (task: Task) => (task.raw as { body?: string }).body ?? "",
      } as unknown as TaskTrackerClient;
      const source = actionedSourceKey("github");
      await recordTaskActioned({
        workerState,
        source,
        tracker,
        taskKey: "42",
        fallbackTask: githubTask,
      });
      const gate = createTaskActionedGate({ getTracker: () => tracker, workerState, source });

      const executed: string[] = [];
      const { acquirer } = makeAcquirer({
        detectorResults: [
          { changed: true, nextCursor: "100" },
          { changed: true, nextCursor: "200" },
        ],
        tasks: [{ key: "42", updated: "2026-01-01T00:00:00Z" }],
        executed,
        isTaskActionedUnchanged: (task) => gate(task.key),
      });

      await acquirer.tick();
      expect(executed).toEqual([]); // PR exists; the sweep must not re-implement it

      githubTask = {
        ...githubTask,
        raw: { ...(githubTask.raw as object), body: "Fix login and add 2FA" },
      };
      await acquirer.tick();
      expect(executed).toEqual(["42"]); // a human description edit re-arms it
    });

    test("jira: a reopened actioned ticket is re-picked while an unchanged one is skipped", async () => {
      let jiraTask: Task = {
        key: "DEV-1",
        summary: "Add export",
        issueType: "Task",
        status: "In Review",
        reporter: "alice",
        labels: ["intern", "in review"],
        components: [],
        fixVersions: [],
        created: "",
        updated: "2026-01-01T00:00:00Z",
        raw: { description: "Implement the export" },
      };
      const tracker = {
        getTask: async () => jiraTask,
        extractDescriptionText: (task: Task) =>
          (task.raw as { description?: string }).description ?? "",
      } as unknown as TaskTrackerClient;
      const source = actionedSourceKey("jira");
      await recordTaskActioned({
        workerState,
        source,
        tracker,
        taskKey: "DEV-1",
        fallbackTask: jiraTask,
      });
      const gate = createTaskActionedGate({ getTracker: () => tracker, workerState, source });

      const executed: string[] = [];
      const { acquirer } = makeAcquirer({
        detectorResults: [
          { changed: true, nextCursor: "100" },
          { changed: true, nextCursor: "200" },
        ],
        tasks: [{ key: "DEV-1", updated: "2026-01-01T00:00:00Z" }],
        executed,
        isTaskActionedUnchanged: (task) => gate(task.key),
      });

      await acquirer.tick();
      expect(executed).toEqual([]);

      jiraTask = { ...jiraTask, status: "To Do" };
      await acquirer.tick();
      expect(executed).toEqual(["DEV-1"]);
    });

    test("logs why an actioned ticket was skipped", async () => {
      const gate = async () => true;
      const executed: string[] = [];
      const { acquirer } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "100" }],
        tasks: [{ key: "DEV-9", updated: "a" }],
        executed,
        isTaskActionedUnchanged: gate,
      });

      const logs: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => logs.push(args.join(" "));
      try {
        await acquirer.tick();
      } finally {
        console.log = originalLog;
      }

      expect(executed).toEqual([]);
      expect(logs.some((line) => line.includes("DEV-9") && line.includes("already actioned"))).toBe(
        true,
      );
    });
  });

  describe("harness-chain pause", () => {
    test("pauses pickup once while every harness is usage-limited, then resumes", async () => {
      const blockedUntil = Date.parse("2099-11-20T04:00:12.689Z");
      let blocked: number | undefined;
      let harnessDown = true;
      let searches = 0;
      const executed: string[] = [];
      const acquirer = new TaskPollingAcquirer({
        trackerType: "jira:jira-default",
        query: "status=todo",
        intervalSeconds: 60,
        detector: {
          source: "jira",
          async changesSince() {
            return { changed: true, nextCursor: "100" };
          },
        },
        workerState,
        queue,
        searchTasks: async () => {
          searches++;
          return {
            tasks: [
              { key: "DEV-191", updated: "a" },
              { key: "DEV-192", updated: "b" },
            ],
          };
        },
        executeTask: async (key) => {
          executed.push(key);
          return harnessDown ? "deferred" : true;
        },
        harnessBlockedUntil: () => blocked,
      });

      const logs: string[] = [];
      const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
      try {
        // The limit is hit by the first runs: both tasks defer and wait.
        await acquirer.tick();
        expect(executed).toEqual(["DEV-191", "DEV-192"]);
        executed.length = 0;
        const searchesBeforePause = searches;

        // The failover state now reports the whole chain limited.
        blocked = blockedUntil;
        logs.length = 0;
        for (let i = 0; i < 4; i++) {
          await acquirer.tick();
        }
        expect(executed).toEqual([]);
        expect(searches).toBe(searchesBeforePause);
        expect(logs.some((line) => line.includes("picking up"))).toBe(false);
        expect(logs.some((line) => line.includes("deferred"))).toBe(false);
        const paused = logs.filter((line) => line.includes("pickup paused"));
        expect(paused).toEqual([
          "⏳ [poll:jira:jira-default] pickup paused: no agent harness is available until " +
            "2099-11-20T04:00:12.689Z (usage limit); 2 task(s) waiting",
        ]);

        // The limit clears: the next tick picks each waiting task up once.
        blocked = undefined;
        harnessDown = false;
        logs.length = 0;
        await acquirer.tick();
        expect([...executed].sort()).toEqual(["DEV-191", "DEV-192"]);
        expect(logs.filter((line) => line.includes("pickup resumed"))).toHaveLength(1);
        await acquirer.tick();
        expect(executed).toHaveLength(2);
        expect(logs.filter((line) => line.includes("pickup paused"))).toEqual([]);
      } finally {
        logSpy.mockRestore();
      }
    });

    test("logs the pause again only when the resume time changes", async () => {
      let blocked: number | undefined = Date.parse("2099-01-01T00:00:00.000Z");
      const { acquirer } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "1" }],
        tasks: [],
        executed: [],
        harnessBlockedUntil: () => blocked,
      });
      const logs: string[] = [];
      const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
      try {
        await acquirer.tick();
        await acquirer.tick();
        blocked = Date.parse("2099-01-02T00:00:00.000Z");
        await acquirer.tick();
        await acquirer.tick();
        const paused = logs.filter((line) => line.includes("pickup paused"));
        expect(paused).toHaveLength(2);
        expect(paused[0]).toContain("2099-01-01T00:00:00.000Z");
        expect(paused[1]).toContain("2099-01-02T00:00:00.000Z");
        expect(paused[0]).not.toContain("waiting");
        // A paused tick never touches the cursor.
        expect(workerState.getCursor("markdown")).toBeNull();
      } finally {
        logSpy.mockRestore();
      }
    });

    test("ignores a resume time that has already passed", async () => {
      const executed: string[] = [];
      const { acquirer } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "1" }],
        tasks: [{ key: "TASK-1", updated: "a" }],
        executed,
        harnessBlockedUntil: () => Date.now() - 1_000,
      });
      await acquirer.tick();
      expect(executed).toEqual(["TASK-1"]);
    });
  });

  describe("admission hold", () => {
    test("claims nothing while held, then runs waiting work once", async () => {
      let held = false;
      let rejecting = false;
      let manualQueued = false;
      let detections = 0;
      let searches = 0;
      const executed: string[] = [];
      const acquirer = new TaskPollingAcquirer({
        trackerType: "markdown",
        query: "status=todo",
        intervalSeconds: 60,
        detector: {
          source: "markdown",
          async changesSince(cursor) {
            detections++;
            return { changed: cursor !== "100", nextCursor: "100" };
          },
        },
        workerState,
        queue,
        searchTasks: async () => {
          searches++;
          return { tasks: [{ key: "TASK-1", updated: "a" }] };
        },
        executeTask: async (key) => {
          executed.push(key);
          return rejecting ? "deferred" : true;
        },
        gate: {
          enabled: true,
          pickupAllowed: () => false,
          consumeManualPickup: () => {
            const had = manualQueued;
            manualQueued = false;
            return had;
          },
          shouldCatchUpOnStart: () => false,
          snapshot: () => {
            throw new Error("unused in acquirer tests");
          },
          onChange: () => {},
        },
        admissionsBlocked: () => held,
      });
      const pendingKey = "task-poll:pending-rescans:markdown";
      const logs: string[] = [];
      const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
      try {
        // The hold begins after the check: the pickup still defers safely.
        manualQueued = true;
        rejecting = true;
        await acquirer.tick();
        expect(executed).toEqual(["TASK-1"]);
        expect(queue.hasProcessed("markdown", "task:TASK-1:a")).toBe(false);
        const pending = workerState.getMeta(pendingKey);
        expect(pending).toContain("TASK-1");

        workerState.setCursor("markdown", "50");
        held = true;
        rejecting = false;
        manualQueued = true;
        logs.length = 0;
        for (let i = 0; i < 4; i++) await acquirer.tick();
        expect({ detections, searches, executed }).toEqual({
          detections: 1,
          searches: 1,
          executed: ["TASK-1"],
        });
        expect(workerState.getCursor("markdown")?.cursorValue).toBe("50");
        expect(workerState.getMeta(pendingKey)).toBe(pending);
        expect(manualQueued).toBe(true);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("[poll:markdown] pickup paused");
        expect(logs[0]).toContain("waiting to restart or shutting down");

        held = false;
        logs.length = 0;
        await acquirer.tick();
        await acquirer.tick();
        expect(executed).toEqual(["TASK-1", "TASK-1"]);
        expect(manualQueued).toBe(false);
        expect(logs.filter((line) => line.includes("pickup resumed"))).toHaveLength(1);

        // A second hold is announced again.
        held = true;
        logs.length = 0;
        await acquirer.tick();
        expect(logs.filter((line) => line.includes("pickup paused"))).toHaveLength(1);
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  describe("working-window gating", () => {
    function stubGate(overrides: Partial<PickupGate> = {}): PickupGate {
      return {
        enabled: true,
        pickupAllowed: () => false, // closed by default
        consumeManualPickup: () => false,
        shouldCatchUpOnStart: () => false,
        snapshot: () => {
          throw new Error("unused in acquirer tests");
        },
        onChange: () => {},
        ...overrides,
      };
    }

    test("a closed gate skips detection, evaluation, and execution entirely", async () => {
      const executed: string[] = [];
      const { acquirer, seenCursors } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "100" }],
        tasks: [{ key: "TASK-1", updated: "a" }],
        executed,
        gate: stubGate(),
      });

      await acquirer.tick();
      expect(executed).toEqual([]);
      expect(seenCursors).toEqual([]); // no detection while gated out
      expect(workerState.getCursor("markdown")).toBeNull();
    });

    test("a manual run-now request opens the gate for exactly one tick", async () => {
      const executed: string[] = [];
      let pendingManual = false;
      const { acquirer } = makeAcquirer({
        detectorResults: [
          { changed: true, nextCursor: "100" },
          { changed: true, nextCursor: "200" },
        ],
        tasks: [{ key: "TASK-1", updated: "a" }],
        executed,
        gate: stubGate({
          consumeManualPickup: () => {
            const had = pendingManual;
            pendingManual = false;
            return had;
          },
        }),
      });
      // Simulate `devintern worker run-now`: the sentinel appears before tick 1.
      pendingManual = true;

      await acquirer.tick();
      expect(executed).toEqual(["TASK-1"]);
      expect(workerState.getCursor("markdown")?.cursorValue).toBe("100");

      await acquirer.tick(); // request already consumed; window still closed
      expect(executed).toEqual(["TASK-1"]);
    });

    test("a run-now consumption failure does not bypass a closed window", async () => {
      const executed: string[] = [];
      const { acquirer, seenCursors } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "100" }],
        tasks: [{ key: "TASK-1", updated: "a" }],
        executed,
        gate: stubGate({
          consumeManualPickup: () => {
            throw new Error("marker could not be removed");
          },
        }),
      });

      await acquirer.tick();
      expect(executed).toEqual([]);
      expect(seenCursors).toEqual([]);
    });

    test("an executed drain records its timestamp for catch-up bookkeeping", async () => {
      const executed: string[] = [];
      const { acquirer } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "100" }],
        tasks: [],
        executed,
      });

      expect(workerState.getMeta(TASK_POLL_LAST_DRAIN_KEY)).toBeNull();
      await acquirer.tick();
      expect(Number(workerState.getMeta(TASK_POLL_LAST_DRAIN_KEY))).toBeGreaterThan(0);
    });

    test("gated-out ticks do not refresh the drain timestamp", async () => {
      const executed: string[] = [];
      workerState.setMeta(TASK_POLL_LAST_DRAIN_KEY, String(Date.parse("2026-06-15T00:00:00Z")));
      const { acquirer } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "100" }],
        tasks: [],
        executed,
        gate: stubGate(),
      });

      await acquirer.tick();
      expect(workerState.getMeta(TASK_POLL_LAST_DRAIN_KEY)).toBe(
        String(Date.parse("2026-06-15T00:00:00Z")),
      );
    });

    test("start() performs one bypassing catch-up drain when the gate says a window was missed", async () => {
      const executed: string[] = [];
      const { acquirer } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "100" }],
        tasks: [{ key: "TASK-9", updated: "z" }],
        executed,
        gate: stubGate({ shouldCatchUpOnStart: () => true }),
      });

      // start() backgrounds the catch-up drain rather than awaiting it.
      await acquirer.start();
      acquirer.stop();
      const deadline = Date.now() + 2000;
      while (executed.length === 0 && Date.now() < deadline) {
        // oxlint-disable-next-line promise/avoid-new -- wait for the background drain.
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(executed).toEqual(["TASK-9"]);
    });

    test("a broken gate cannot break polling", async () => {
      const executed: string[] = [];
      const { acquirer } = makeAcquirer({
        detectorResults: [{ changed: true, nextCursor: "100" }],
        tasks: [{ key: "TASK-1", updated: "a" }],
        executed,
        gate: stubGate({
          pickupAllowed: () => {
            throw new Error("clock exploded");
          },
        }),
      });

      await acquirer.tick(); // failure degrades to open (fail-safe) + warn
      expect(executed).toEqual(["TASK-1"]);
    });
  });
});
