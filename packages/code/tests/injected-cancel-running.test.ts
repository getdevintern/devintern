import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { InjectedTaskAcquirer } from "../src/lib/workspace/injected-acquirer";
import { cancelRunningInjectedTask } from "../src/lib/workspace/injected-cancel";
import { cancelTaskAction } from "../src/lib/workspace/cancel-task";
import { runWorkerAdd } from "../src/lib/workspace/add-command";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { createFleetTaskExecutor } from "../src/lib/workspace/fleet-executor";
import type { RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import { openWorkspaceState } from "../src/lib/workspace/state";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import {
  readProcessStartTime,
  recoverOrphanedInjectedTasks,
} from "../src/lib/workspace/injected-recovery";
import { handleWorkerControlRequest } from "../src/lib/worker/control-handler";
import { listWorkerControlRequests } from "../src/lib/worker/control-request";
import {
  descendantProcessGroups,
  processGroupAlive,
  stopProcessTree,
} from "../src/lib/worker/process-group";
import { spawnHeldGroup, spawnSlowTerminatingGroup } from "./helpers/ready-process-group";
import type { ReadyProcessGroup } from "./helpers/ready-process-group";

const WORKSPACE_TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

/**
 * SIGTERM grace for a cancel of a held group. Long enough that a slow host
 * still returns from `--no-wait` first, short enough that a cancel that wrongly
 * waits for the stop fails on its assertions before the 30 s test timeout.
 */
const HELD_GROUP_GRACE_MS = 15_000;

let dir: string;
let dbPath: string;
let spawned: number[] = [];
/** Tasks whose stop still runs in this process after the cancel call returned. */
let backgroundStops: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "injected-cancel-running-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  dbPath = workspaceDbPath(dir);
  spawned = [];
  backgroundStops = [];
});

afterEach(async () => {
  for (const pid of spawned) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  try {
    // A background stop opens the workspace DB when it settles the row, which
    // recreates `dir` if it was already removed. The groups are dead now, so
    // let it finish first, also when the test failed on an earlier assertion.
    for (const taskKey of backgroundStops) {
      const store = new InjectedTaskStore(dbPath);
      try {
        await waitForStatus(store, taskKey, "cancelled");
      } finally {
        store.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function withStore<T>(fn: (store: InjectedTaskStore) => T): T {
  const store = new InjectedTaskStore(dbPath);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function seed(taskKey: string) {
  const taskFile = join(dir, `${taskKey}.md`);
  writeFileSync(taskFile, "prompt");
  return withStore(
    (store) =>
      store.enqueue({
        taskKey,
        repo: "backend",
        title: `Title of ${taskKey}`,
        body: "Brief",
        taskFile,
      }).task,
  );
}

/** A detached process group that exits on SIGTERM. */
function spawnTerminatingGroup(): number {
  const child = spawn("sh", ["-c", "sleep 60 & wait; exit 0"], { detached: true, stdio: "ignore" });
  spawned.push(child.pid!);
  return child.pid!;
}

/** Claim the only pending task for `group`, as a worker that then died would leave it. */
function claimForGroup(group: ReadyProcessGroup): void {
  spawned.push(group.pid);
  withStore((store) => {
    const claimed = store.claimNext()!;
    store.setChildPid(claimed.id, group.pid, readProcessStartTime(group.pid) ?? Date.now());
  });
}

/** A detached process group that ignores SIGTERM (parent and child). */
function spawnStubbornGroup(): number {
  const child = spawn("sh", ["-c", 'trap "" TERM; sleep 60 & wait; exit 0'], {
    detached: true,
    stdio: "ignore",
  });
  spawned.push(child.pid!);
  return child.pid!;
}

function addRunWithBranch(taskKey: string, branch: string): { runId: number; runs: RunStore } {
  const runs = new RunStore(dbPath);
  const runId = runs.createRun({ origin: "local", tracker: "local", repo: "backend", taskKey });
  runs.setRunBranch(runId, branch);
  return { runId, runs };
}

async function waitForRunning(store: InjectedTaskStore, taskKey: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (store.getByTaskKey(taskKey)?.status === "running") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("task was never claimed");
}

async function waitForStatus(
  store: InjectedTaskStore,
  taskKey: string,
  status: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (store.getByTaskKey(taskKey)?.status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${taskKey} did not settle ${status}`);
}

describe("stopProcessTree", () => {
  test("SIGKILL follows SIGTERM only after the grace period", async () => {
    const pid = spawnStubbornGroup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(processGroupAlive(pid)).toBe(true);
    const started = Date.now();
    const stopped = await stopProcessTree(pid, { graceMs: 300 });
    const elapsed = Date.now() - started;
    expect(stopped).toBe(true);
    expect(processGroupAlive(pid)).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(250);
  });

  test("a grandchild that calls setsid and ignores SIGTERM is killed too", async () => {
    // Mirrors the stale-pid path: the task child is alive, the harness it
    // started runs in its own session and ignores SIGTERM.
    const pidFile = join(dir, "grandchild.pid");
    const script = join(dir, "harness-parent.ts");
    writeFileSync(
      script,
      [
        'import { spawn } from "node:child_process";',
        "spawn(",
        '  "sh",',
        `  ["-c", ${JSON.stringify(`trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 0.1; done`)}],`,
        '  { detached: true, stdio: "ignore" },',
        ").unref();",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, [script], { detached: true, stdio: "ignore" });
    spawned.push(child.pid!);
    let grandchild = 0;
    for (let i = 0; i < 200 && !grandchild; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (existsSync(pidFile)) grandchild = Number(readFileSync(pidFile, "utf8").trim());
    }
    expect(grandchild).toBeGreaterThan(0);
    spawned.push(grandchild);
    expect(processGroupAlive(grandchild)).toBe(true);
    expect(descendantProcessGroups(child.pid!)).toContain(grandchild);
    expect(await stopProcessTree(child.pid!, { graceMs: 300 })).toBe(true);
    expect(processGroupAlive(child.pid!)).toBe(false);
    expect(processGroupAlive(grandchild)).toBe(false);
  });

  test("a process group that exits on SIGTERM stops without waiting", async () => {
    const pid = spawnTerminatingGroup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    expect(await stopProcessTree(pid, { graceMs: 5_000 })).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(processGroupAlive(pid)).toBe(false);
  });
});

describe("cancelling a running ad-hoc task", () => {
  test("stale-pid path: stops the group, settles cancelled, keeps the branch, finalizes the run", async () => {
    seed("local-a");
    const pid = spawnTerminatingGroup();
    withStore((store) => {
      const claimed = store.claimNext()!;
      store.setChildPid(claimed.id, pid, readProcessStartTime(pid) ?? Date.now());
    });
    const { runId, runs } = addRunWithBranch("local-a", "feature/local-a");
    const store = new InjectedTaskStore(dbPath);
    try {
      const report = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
        reason: "no longer needed",
        waitMs: 5_000,
      });
      expect(report.outcome).toBe("cancelled");
      expect(report.branchKept).toBe(true);
      expect(processGroupAlive(pid)).toBe(false);
      const row = withStore((store) => store.getByTaskKey("local-a"))!;
      expect(row).toMatchObject({
        status: "cancelled",
        cancelledBy: "cli",
        cancelReason: "no longer needed",
      });
      expect(row.childPid).toBeUndefined();
      const run = runs.getRun(runId)!;
      expect(run.status).toBe("abandoned");
      expect(run.outcomeReason).toContain("cancelled by cli: no longer needed");
      expect(run.branch).toBe("feature/local-a");

      const again = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
      });
      expect(again.outcome).toBe("already_cancelled");
    } finally {
      store.close();
      runs.close();
    }
  });

  test("stale-pid path honors --no-wait and settles in the background", async () => {
    seed("local-a");
    const group = await spawnHeldGroup();
    claimForGroup(group);
    const store = new InjectedTaskStore(dbPath);
    let check: InjectedTaskStore | undefined;
    try {
      const report = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
        wait: false,
        waitMs: HELD_GROUP_GRACE_MS,
      });
      backgroundStops.push("local-a");
      expect(report.outcome).toBe("cancelling");
      // Only this test can end the group, so the call returned before the stop.
      expect(processGroupAlive(group.pid)).toBe(true);
      expect(store.getByTaskKey("local-a")!.status).toBe("running");
      // The CLI closes its store as soon as the call returns; the background
      // stop must still settle the row with its own handle.
      store.close();
      group.release();
      check = new InjectedTaskStore(dbPath);
      await waitForStatus(check, "local-a", "cancelled");
      expect(processGroupAlive(group.pid)).toBe(false);
    } finally {
      store.close();
      check?.close();
    }
  });

  test("stale-pid --no-wait can hand the stop to a detached process", async () => {
    seed("local-a");
    const group = await spawnHeldGroup();
    claimForGroup(group);
    const store = new InjectedTaskStore(dbPath);
    try {
      const report = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
        wait: false,
        waitMs: HELD_GROUP_GRACE_MS,
        detachStaleStop: () => true,
      });
      expect(report.outcome).toBe("cancelling");
      expect(processGroupAlive(group.pid)).toBe(true);
      // The detached helper owns the stop; this process must not settle it.
      expect(store.getByTaskKey("local-a")!.status).toBe("running");
    } finally {
      store.close();
    }
  });

  test("stale-pid path bounds the stop grace by a short --timeout", async () => {
    seed("local-a");
    const group = await spawnSlowTerminatingGroup(10);
    claimForGroup(group);
    const store = new InjectedTaskStore(dbPath);
    try {
      const report = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
        waitMs: 50,
      });
      expect(report.outcome).toBe("cancelled");
      expect(processGroupAlive(group.pid)).toBe(false);
      // The child exits 0 by itself 10 s after TERM; a 50 ms timeout must KILL
      // it before that, while the default 30 s grace would let it finish.
      expect(await group.exited).toEqual({ code: null, signal: "SIGKILL" });
    } finally {
      store.close();
    }
  });

  test("a timed-out request stays queued and settles when the worker consumes it", async () => {
    seed("local-a");
    withStore((store) => {
      store.claimNext();
    });
    // A live worker lock whose process never polls the mailbox: this test.
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const store = new InjectedTaskStore(dbPath);
    try {
      const report = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
        waitMs: 40,
        pollIntervalMs: 5,
      });
      expect(report.outcome).toBe("cancelling");
      // The worker has not consumed the request, so it must survive the timeout.
      const requests = listWorkerControlRequests(dir);
      expect(requests).toHaveLength(1);

      // The worker later handles the retained request and settles the row.
      const status = await handleWorkerControlRequest(
        {
          workspaceDir: dir,
          dbPath,
          store,
          requestCancel: () => false,
          failover: () => null,
          clearPersistedLimit: () => undefined,
          persistLimit: () => undefined,
          now: () => Date.now(),
          log: () => undefined,
        },
        requests[0]!,
      );
      expect(status.state).toBe("done");
      expect(store.getByTaskKey("local-a")!.status).toBe("cancelled");
    } finally {
      store.close();
    }
  });

  test("the owning worker aborts its child and the acquirer settles the row cancelled", async () => {
    seed("local-a");
    const store = new InjectedTaskStore(dbPath);
    let runs: RunStore | undefined;
    let runId = 0;
    try {
      let aborted = false;
      const acquirer = new InjectedTaskAcquirer({
        store,
        runDbPath: dbPath,
        intervalSeconds: 3_600,
        execute: async (_task, _claim, options) =>
          new Promise((resolve) => {
            if (options?.signal?.aborted) {
              aborted = true;
              resolve("interrupted");
              return;
            }
            options?.signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                resolve("interrupted");
              },
              { once: true },
            );
          }),
      });
      const draining = acquirer.tick();
      await waitForRunning(store, "local-a");
      const created = addRunWithBranch("local-a", "feature/local-a");
      runs = created.runs;
      runId = created.runId;
      expect(acquirer.ownsRunning("local-a")).toBe(true);
      expect(
        acquirer.requestCancel("local-a", {
          actor: "cli",
          reason: "operator stop",
          graceMs: 100,
        }),
      ).toBe(true);
      await draining;
      expect(aborted).toBe(true);
      expect(store.getByTaskKey("local-a")).toMatchObject({
        status: "cancelled",
        cancelledBy: "cli",
        cancelReason: "operator stop",
      });
      expect(runs.getRun(runId)).toMatchObject({
        status: "abandoned",
        branch: "feature/local-a",
      });
      // A second request has no live child to stop.
      expect(acquirer.requestCancel("local-a", { actor: "cli" })).toBe(false);
    } finally {
      store.close();
      runs?.close();
    }
  });

  test("a run that already succeeded is not rewritten by a late cancel", () => {
    seed("local-a");
    withStore((store) => {
      const claimed = store.claimNext()!;
      store.setChildPid(claimed.id, process.pid, Date.now());
    });
    const { runId, runs } = addRunWithBranch("local-a", "feature/local-a");
    try {
      runs.finishRun(runId, "succeeded");
      const report = withStore((store) =>
        cancelRunningInjectedTask(store, "local-a", {
          actor: "cli",
          runDbPath: dbPath,
        }),
      );
      // The PR is open and the run says so: settle `done`, answer the cancel
      // with `already_finished`, and never block dependents as "cancelled".
      expect(report.outcome).toBe("already_finished");
      expect(runs.getRun(runId)!.status).toBe("succeeded");
      const row = withStore((store) => store.getByTaskKey("local-a"))!;
      expect(row.status).toBe("done");
      expect(row.cancelledBy).toBeUndefined();
      expect(row.cancelRequestedAt).toBeUndefined();
    } finally {
      runs.close();
    }
  });

  test("a cancel that lands after the child exited 0 settles the row done", async () => {
    seed("local-a");
    const store = new InjectedTaskStore(dbPath);
    try {
      let finishCleanup: (() => void) | undefined;
      const acquirer = new InjectedTaskAcquirer({
        store,
        runDbPath: dbPath,
        intervalSeconds: 3_600,
        // The child already exited 0; only worktree cleanup is still pending
        // when the cancel arrives, and it completes successfully.
        execute: async () =>
          new Promise((resolve) => {
            finishCleanup = () => resolve(true);
          }),
      });
      const draining = acquirer.tick();
      await waitForRunning(store, "local-a");
      store.markCancelRequested("local-a", "cli");
      expect(acquirer.requestCancel("local-a", { actor: "cli", graceMs: 100 })).toBe(true);
      finishCleanup!();
      await draining;
      const row = store.getByTaskKey("local-a")!;
      expect(row.status).toBe("done");
      expect(row.cancelledBy).toBeUndefined();
      expect(row.cancelRequestedAt).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test("requestCancel refuses a running row this process did not claim", () => {
    seed("local-a");
    withStore((store) => store.claimNext());
    const store = new InjectedTaskStore(dbPath);
    const acquirer = new InjectedTaskAcquirer({
      store,
      intervalSeconds: 3_600,
      execute: async () => true as const,
    });
    try {
      expect(acquirer.ownsRunning("local-a")).toBe(false);
      expect(acquirer.requestCancel("local-a", { actor: "cli" })).toBe(false);
    } finally {
      store.close();
    }
  });

  test("the control handler stops a surviving child when the worker owns no controller", async () => {
    seed("local-a");
    const pid = spawnTerminatingGroup();
    withStore((store) => {
      const claimed = store.claimNext()!;
      store.setChildPid(claimed.id, pid, readProcessStartTime(pid) ?? Date.now());
    });
    const store = new InjectedTaskStore(dbPath);
    const acquirer = new InjectedTaskAcquirer({
      store,
      intervalSeconds: 3_600,
      execute: async () => true as const,
    });
    try {
      const status = await handleWorkerControlRequest(
        {
          workspaceDir: dir,
          dbPath,
          store,
          requestCancel: (taskKey, options) => acquirer.requestCancel(taskKey, options),
          failover: () => null,
          clearPersistedLimit: () => undefined,
          persistLimit: () => undefined,
          now: () => Date.now(),
          log: () => undefined,
        },
        {
          id: "control-1",
          pid: process.pid,
          requestedAt: Date.now(),
          kind: "cancel-task",
          taskKey: "local-a",
          actor: "cli",
          reason: "operator stop",
        },
      );
      expect(status).toMatchObject({ state: "done", outcome: "cancelled" });
      expect(processGroupAlive(pid)).toBe(false);
      expect(store.getByTaskKey("local-a")).toMatchObject({
        status: "cancelled",
        cancelledBy: "cli",
        cancelReason: "operator stop",
      });
    } finally {
      store.close();
    }
  });

  test("a running cancel with a recorded run can be resumed on the same branch", async () => {
    process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
    try {
      seed("local-a");
      const pid = spawnTerminatingGroup();
      withStore((store) => {
        const claimed = store.claimNext()!;
        store.setChildPid(claimed.id, pid, readProcessStartTime(pid) ?? Date.now());
      });
      const { runId, runs } = addRunWithBranch("local-a", "feature/local-a");
      const store = new InjectedTaskStore(dbPath);
      try {
        const report = await cancelTaskAction({
          store,
          workspaceDir: dir,
          taskKey: "local-a",
          actor: "cli",
          waitMs: 5_000,
        });
        expect(report.outcome).toBe("cancelled");
        expect(runs.getRun(runId)).toMatchObject({
          status: "abandoned",
          branch: "feature/local-a",
        });

        const cap = { out: [] as string[], err: [] as string[] };
        const code = await runWorkerAdd(
          ["--workspace", workspaceConfigPath(dir), "--resume", "local-a", "--json"],
          { log: (message) => cap.out.push(message), error: (message) => cap.err.push(message) },
        );
        expect(code, cap.err.join("\n")).toBe(0);
        expect(JSON.parse(cap.out.at(-1)!)).toMatchObject({
          taskKey: "local-a",
          status: "pending",
        });
        expect(store.getByTaskKey("local-a")!.status).toBe("pending");
      } finally {
        store.close();
        runs.close();
      }
    } finally {
      delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    }
  });

  test("startup recovery honors a cancel the previous worker never applied", async () => {
    seed("local-a");
    seed("local-b");
    // Both rows were claimed by a worker that then drained (or crashed); a
    // cancel was requested on local-a only, through the CLI.
    withStore((store) => {
      store.claimNext();
      store.claimNext();
      store.markCancelRequested("local-a", "dashboard", Date.now(), "wrong brief");
    });
    const { runId, runs } = addRunWithBranch("local-a", "feature/local-a");
    const store = new InjectedTaskStore(dbPath);
    try {
      await recoverOrphanedInjectedTasks(store, {
        runStore: runs,
        log: () => undefined,
        warn: () => undefined,
      });
      expect(store.getByTaskKey("local-a")).toMatchObject({
        status: "cancelled",
        cancelledBy: "dashboard",
        cancelReason: "wrong brief",
      });
      expect(store.getByTaskKey("local-a")!.cancelRequestedAt).toBeUndefined();
      expect(runs.getRun(runId)).toMatchObject({
        status: "abandoned",
        branch: "feature/local-a",
      });
      // The row without a request follows the normal interrupted path.
      expect(store.getByTaskKey("local-b")!.status).toBe("failed");
    } finally {
      store.close();
      runs.close();
    }
  });

  test("startup recovery keeps a cancel-requested row done when its run succeeded", async () => {
    seed("local-a");
    withStore((store) => {
      store.claimNext();
      store.markCancelRequested("local-a", "cli");
    });
    const { runId, runs } = addRunWithBranch("local-a", "feature/local-a");
    runs.finishRun(runId, "succeeded");
    const store = new InjectedTaskStore(dbPath);
    try {
      await recoverOrphanedInjectedTasks(store, {
        runStore: runs,
        log: () => undefined,
        warn: () => undefined,
      });
      const row = store.getByTaskKey("local-a")!;
      expect(row.status).toBe("done");
      expect(row.cancelledBy).toBeUndefined();
      expect(runs.getRun(runId)!.status).toBe("succeeded");
    } finally {
      store.close();
      runs.close();
    }
  });

  test("a cancel request is recorded on the row before the worker reads it", async () => {
    seed("local-a");
    withStore((store) => store.claimNext());
    // A live worker that never reads its mailbox (it is draining).
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const store = new InjectedTaskStore(dbPath);
    try {
      const report = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
        reason: "stop it",
        wait: false,
      });
      expect(report.outcome).toBe("cancelling");
      expect(store.getByTaskKey("local-a")).toMatchObject({
        status: "running",
        cancelRequestedBy: "cli",
      });
      expect(store.getByTaskKey("local-a")!.cancelRequestedAt).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });
});

describe("cancelling a task the supervisor holds", () => {
  test("a task held by the daily cap settles cancelled without the cap being raised", async () => {
    seed("local-a");
    // An earlier attempt that deferred: cancelling must end its wait too.
    const earlier = addRunWithBranch("local-a", "feature/local-a");
    earlier.runs.finishRun(earlier.runId, "deferred");
    earlier.runs.close();

    const state = openWorkspaceState(dir);
    const store = new InjectedTaskStore(dbPath);
    const supervisor = createTaskSupervisor(
      { maxConcurrency: 1, maxConcurrencyPerRepo: 1 },
      { dailyCap: () => "daily cap reached" },
    );
    const touched: string[] = [];
    const untouched = async (): Promise<never> => {
      touched.push("repo");
      throw new Error("a held task must not reach the repository");
    };
    const repoManager: RepoManagerLike = {
      ensureBareClone: untouched,
      fetch: untouched,
      ensureBaseWorktree: untouched,
      ensurePrJobWorktree: untouched,
      createTaskWorktree: untouched,
      removeTaskWorktree: untouched,
      pruneTaskWorktrees: untouched,
      sweepStaleWorktrees: untouched,
    };
    const acquirer = new InjectedTaskAcquirer({
      store,
      runDbPath: dbPath,
      intervalSeconds: 3600,
      execute: (task, queueClaim, options) =>
        createFleetTaskExecutor(
          {
            config: parseWorkspaceConfig(WORKSPACE_TOML),
            workspaceDir: dir,
            skips: state.skips,
            repoManager,
            supervisor,
            runTask: async () => {
              touched.push("agent");
              return true;
            },
          },
          { repo: task.repo, queueClaim, ...(options?.signal ? { signal: options.signal } : {}) },
        )(task.taskKey, { key: task.taskKey, labels: [], components: [] }),
    });
    const runs = new RunStore(dbPath);
    try {
      const drain = acquirer.tick();
      for (let attempt = 0; attempt < 200 && supervisor.queuedCount() === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(supervisor.queuedCount()).toBe(1);

      expect(acquirer.requestCancel("local-a", { actor: "dashboard", reason: "wrong one" })).toBe(
        true,
      );
      await drain;

      expect(store.getByTaskKey("local-a")).toMatchObject({
        status: "cancelled",
        cancelledBy: "dashboard",
        cancelReason: "wrong one",
      });
      expect(supervisor.queuedCount()).toBe(0);
      expect(touched).toEqual([]);
      expect(runs.listRuns({ taskKey: "local-a" })).toMatchObject([
        { id: earlier.runId, status: "abandoned" },
      ]);
    } finally {
      runs.close();
      store.close();
      state.close();
    }
  });
});
