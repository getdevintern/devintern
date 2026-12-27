import { GitLabReviewPollingAcquirer } from "../src/lib/acquirers/gitlab-review-polling";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { markWorktreeKept } from "../src/lib/utils/worktree-keep";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { parseWorkspaceConfig, findTeam } from "../src/lib/workspace/config";
import type { RepoConfig } from "../src/lib/workspace/config";
import { applyWorkspaceConfig } from "../src/lib/workspace/config-reload";
import {
  buildFleetEventAcquirers,
  buildFleetEvents,
} from "../src/lib/workspace/fleet-event-acquirers";
import { createWorkerRuntime } from "../src/lib/workspace/worker-runtime";
import {
  buildInjectedTaskAcquirer,
  isHarnessChainPaused,
} from "../src/lib/workspace/worker-sources";
import { buildRetryQueueAcquirer } from "../src/lib/workspace/retry-queue-builder";
import {
  createFleetTaskExecutor,
  createWorkspaceTaskAcquirer,
  errorMonitorTaskArgs,
  fleetTaskArgs,
  MAX_DEBUG_WORKTREES_PER_TASK,
  resolveActionedSource,
} from "../src/lib/workspace/fleet-executor";
import { resolveWorkspaceAutomationContext } from "../src/lib/workspace/schedule-context";
import { startWorktreeSweeper, sweepAllWorktrees } from "../src/lib/workspace/worker-maintenance";
import type { FleetTask, RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import type { InjectedTask } from "../src/lib/state/injected-tasks";
import { ScheduledRetryStore, isRunRetriable } from "../src/lib/state/run-retry";
import { RunStore } from "../src/lib/state/run-recorder";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { resetWorkerFailover, startWorkerFailover } from "../src/lib/worker/failover";
import { RUN_ORIGIN_ENV } from "../src/lib/observability/analytics";
import { resolveRunIdentity } from "../src/lib/task/run-identity";
import {
  actionedSourceKey,
  createTaskActionedGate,
  recordTaskActioned,
} from "../src/lib/task/actioned-state";
import {
  ACTIONED_SOURCE_ENV,
  WORKSPACE_REPO_ENV,
  WORKSPACE_TEAM_ENV,
} from "../src/lib/workspace/env";
import { INJECTED_CREATED_AT_ENV, PICKUP_RUN_ID_ENV } from "../src/lib/state/session-pickup";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import type { Task } from "../src/types/task-tracker";
import { createRepoRunLock, openWorkspaceState } from "../src/lib/workspace/state";
import type { WorkspaceState } from "../src/lib/workspace/state";
import type { ChangeDetector } from "../src/lib/acquirers/change-detector";
import { createTaskSupervisor, JobNotStartedError } from "../src/lib/worker/supervisor";
import { toRoutableTask } from "../src/lib/workspace/router";
import { CiFailureWatcherAcquirer } from "../src/lib/acquirers/ci-failure-watcher";
import { GitLabReviewsClient } from "../src/lib/code-host/gitlab/reviews";
import { saveRelayState } from "../src/lib/relay/connect";

// The acquirers' default pause/drain checks read the process-wide failover
// singleton, so a controller started by one test (or leaked by another file in
// the same process) must never change the outcome of the next test.
beforeEach(() => {
  resetWorkerFailover();
});
afterEach(() => {
  resetWorkerFailover();
});

/** Deterministic synchronization gate for tests (preferred over sleeps). */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  // oxlint-disable-next-line promise/avoid-new -- test synchronization gate.
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const CONFIG = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"
worker_task_args = "--create-pr --auto-review"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"

[[routing.rules]]
repo = "backend"
labels = ["backend"]

[[routing.rules]]
repo = "frontend"
labels = ["frontend"]
`);

const FRONTEND_ONLY_CONFIG = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"

[[routing.rules]]
repo = "frontend"
labels = ["frontend"]
`);

class FakeRepoManager implements RepoManagerLike {
  calls: string[] = [];
  worktrees: string[] = [];
  private root: string;

  constructor(root: string) {
    this.root = root;
  }

  async ensureBareClone(repo: RepoConfig): Promise<string> {
    this.calls.push(`clone:${repo.name}`);
    return join(this.root, "repos", `${repo.name}.git`);
  }

  async fetch(repoName: string): Promise<void> {
    this.calls.push(`fetch:${repoName}`);
  }

  async ensureBaseWorktree(repo: RepoConfig): Promise<string> {
    const path = join(this.root, "worktrees", repo.name, "base");
    mkdirSync(path, { recursive: true });
    this.calls.push(`base:${repo.name}`);
    return path;
  }

  async ensurePrJobWorktree(repo: RepoConfig): Promise<string> {
    const path = join(this.root, "worktrees", repo.name, "pr-jobs");
    mkdirSync(path, { recursive: true });
    this.calls.push(`pr-jobs:${repo.name}`);
    return path;
  }

  async createTaskWorktree(repo: RepoConfig, taskKey: string): Promise<string> {
    const path = join(this.root, "worktrees", repo.name, taskKey.toLowerCase());
    mkdirSync(path, { recursive: true });
    this.worktrees.push(path);
    this.calls.push(`worktree:${repo.name}:${taskKey}`);
    return path;
  }

  async removeTaskWorktree(_repoName: string, worktreePath: string): Promise<void> {
    rmSync(worktreePath, { recursive: true, force: true });
    this.calls.push(`remove:${worktreePath}`);
  }

  async sweepStaleWorktrees(): Promise<string[]> {
    return [];
  }
}

const alwaysChanged: ChangeDetector = {
  source: "markdown",
  async changesSince(cursor) {
    return { changed: true, nextCursor: (cursor ? parseInt(cursor, 10) + 1 : 1).toString() };
  },
};

describe("createWorkspaceTaskAcquirer", () => {
  let workspaceDir: string;
  let state: WorkspaceState;
  let repoManager: FakeRepoManager;
  let ran: Array<{
    taskKey: string;
    args: string[];
    cwd: string;
    env: Record<string, string | undefined>;
  }>;
  let runResult: boolean;
  let tasks: FleetTask[];

  const makeAcquirer = (config = CONFIG) =>
    createWorkspaceTaskAcquirer({
      config,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      detector: alwaysChanged,
      searchTasks: async () => ({ tasks }),
      query: "status=todo",
      intervalSeconds: 3600,
      runTask: async (taskKey, args, opts) => {
        ran.push({ taskKey, args, cwd: opts.cwd, env: opts.env });
        return runResult;
      },
    });

  beforeEach(() => {
    workspaceDir = join(tmpdir(), `ws-worker-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
    repoManager = new FakeRepoManager(workspaceDir);
    ran = [];
    runResult = true;
    tasks = [];
  });

  afterEach(() => {
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("routed tasks run in their repo's worktree with the composed env", async () => {
    tasks = [{ key: "T-1", updated: "u1", labels: ["backend"] }];
    const acquirer = makeAcquirer();
    await acquirer.tick();

    expect(ran).toHaveLength(1);
    expect(ran[0].taskKey).toBe("T-1");
    expect(ran[0].args).toEqual(["--create-pr", "--auto-review"]);
    expect(ran[0].cwd).toContain(join("worktrees", "backend"));
    expect(ran[0].env.GITHUB_REPO).toBe("acme/backend");
    expect(ran[0].env.WEBHOOK_QUEUE_DB).toBe(join(workspaceDir, "state", "queue.db"));
    expect(ran[0].env.DEVINTERN_RUN_ORIGIN).toBe("worker");

    // Successful run: worktree removed.
    expect(existsSync(ran[0].cwd)).toBe(false);
    expect(repoManager.calls).toContain("clone:backend");
    expect(repoManager.calls).toContain("fetch:backend");
  });

  test("a repo's default_branch becomes the task's PR target and feature-branch base", async () => {
    const config = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
default_branch = "release/2"
`);
    tasks = [{ key: "T-BASE", updated: "u1" }];
    const acquirer = makeAcquirer(config);
    await acquirer.tick();

    expect(ran).toHaveLength(1);
    expect(ran[0].args).toEqual(["--create-pr", "--pr-target-branch", "release/2"]);
  });

  test("an explicit PR target in worker_task_args wins over default_branch", async () => {
    const config = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"
worker_task_args = "--create-pr --pr-target-branch hotfix"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
default_branch = "release/2"
`);
    tasks = [{ key: "T-EXPLICIT", updated: "u1" }];
    const acquirer = makeAcquirer(config);
    await acquirer.tick();

    expect(ran).toHaveLength(1);
    expect(ran[0].args).toEqual(["--create-pr", "--pr-target-branch", "hotfix"]);
  });

  test("failed runs keep the worktree for debugging", async () => {
    runResult = false;
    tasks = [{ key: "T-2", updated: "u1", labels: ["frontend"] }];
    const acquirer = makeAcquirer();
    await acquirer.tick();

    expect(ran).toHaveLength(1);
    expect(existsSync(ran[0].cwd)).toBe(true);
  });

  test("a clean exit that marked unsaved work keeps the worktree", async () => {
    tasks = [{ key: "T-2b", updated: "u1", labels: ["frontend"] }];
    const acquirer = createWorkspaceTaskAcquirer({
      config: CONFIG,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      detector: alwaysChanged,
      searchTasks: async () => ({ tasks }),
      query: "status=todo",
      intervalSeconds: 3600,
      runTask: async (taskKey, args, opts) => {
        ran.push({ taskKey, args, cwd: opts.cwd, env: opts.env });
        // An escalated run whose unfinished work could not be pushed.
        Bun.spawnSync(["git", "init", "--quiet"], { cwd: opts.cwd });
        await markWorktreeKept(opts.cwd, "push failed");
        return true;
      },
    });
    await acquirer.tick();

    expect(ran).toHaveLength(1);
    expect(existsSync(ran[0].cwd)).toBe(true);
    expect(repoManager.calls.some((call) => call.startsWith("remove:"))).toBe(false);
  });

  test("ambiguous tasks are recorded, not executed, and not retried at the same stamp", async () => {
    tasks = [{ key: "T-3", updated: "u1", labels: ["backend", "frontend"] }];
    const acquirer = makeAcquirer();
    await acquirer.tick();

    expect(ran).toHaveLength(0);
    const skips = state.skips.list();
    expect(skips).toHaveLength(1);
    expect(skips[0].reason).toBe("ambiguous");
    expect(skips[0].candidates).toEqual(["backend", "frontend"]);

    // Same updated stamp: deduped, no second skip and still no run.
    await acquirer.tick();
    expect(ran).toHaveLength(0);
    expect(state.skips.list()).toHaveLength(1);

    // The task changes: it re-enters and is re-evaluated.
    tasks = [{ key: "T-3", updated: "u2", labels: ["backend"] }];
    await acquirer.tick();
    expect(ran).toHaveLength(1);
  });

  test("unrouted tasks are recorded with no candidates", async () => {
    tasks = [{ key: "T-4", updated: "u1", labels: ["docs"] }];
    const acquirer = makeAcquirer();
    await acquirer.tick();

    expect(ran).toHaveLength(0);
    expect(state.skips.list()[0]).toMatchObject({ reason: "unrouted", candidates: [] });
  });

  test("passes each task's updated stamp into the actioned gate (no re-read on an unchanged tick)", async () => {
    // A real gate over a read-counting tracker, wired exactly as the workspace
    // worker wires it. If the acquirer dropped `task.updated`, the gate's stamp
    // cache would miss and re-read the tracker on every tick.
    const source = actionedSourceKey("markdown");
    const actionedTask: Task = {
      key: "T-9",
      summary: "Already actioned",
      issueType: "Task",
      status: "In Review",
      reporter: "alice",
      labels: ["intern"],
      components: [],
      fixVersions: [],
      created: "",
      updated: "u1",
      raw: { description: "done" },
    };
    let reads = 0;
    const tracker = {
      getTask: async () => {
        reads++;
        return actionedTask;
      },
      extractDescriptionText: (task: Task) =>
        (task.raw as { description?: string }).description ?? "",
    } as unknown as TaskTrackerClient;
    await recordTaskActioned({
      workerState: state.workerState,
      source,
      tracker,
      taskKey: "T-9",
      fallbackTask: actionedTask,
    });
    expect(reads).toBe(1);
    const gate = createTaskActionedGate({
      getTracker: () => tracker,
      workerState: state.workerState,
      source,
    });

    tasks = [{ key: "T-9", updated: "u1", labels: ["backend"] }];
    const acquirer = createWorkspaceTaskAcquirer({
      config: CONFIG,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      detector: alwaysChanged,
      searchTasks: async () => ({ tasks }),
      query: "status=todo",
      intervalSeconds: 3600,
      isTaskActionedUnchanged: (taskKey, updated) => gate(taskKey, updated),
      runTask: async () => {
        throw new Error("must not run");
      },
    });

    await acquirer.tick();
    await acquirer.tick();
    expect(ran).toHaveLength(0); // actioned: kept out of the sweep both ticks
    expect(reads).toBe(1); // unchanged stamp: no per-tick tracker read
  });

  test("task execution no longer holds the legacy whole-run repo lock", async () => {
    tasks = [{ key: "T-5", updated: "u1", labels: ["backend"] }];
    let lockAvailableDuringRun = false;
    const acquirer = createWorkspaceTaskAcquirer({
      config: CONFIG,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      detector: alwaysChanged,
      searchTasks: async () => ({ tasks }),
      query: "status=todo",
      intervalSeconds: 3600,
      runTask: async () => {
        const independent = createRepoRunLock("backend", workspaceDir);
        lockAvailableDuringRun = independent.acquire().success;
        independent.release();
        return true;
      },
    });

    await acquirer.tick();
    expect(lockAvailableDuringRun).toBe(true);
  });

  test("the legacy repo lock no longer defers task admission", async () => {
    tasks = [{ key: "T-6", updated: "u1", labels: ["backend"] }];
    const heldLock = createRepoRunLock("backend", workspaceDir);
    expect(heldLock.acquire().success).toBe(true);
    const acquirer = makeAcquirer();

    await acquirer.tick();
    expect(ran.map((run) => run.taskKey)).toEqual(["T-6"]);
    expect(state.workerState.getCursor("markdown")?.cursorValue).toBe("1");
    expect(state.queue.hasProcessed("markdown", "task:T-6:u1")).toBe(true);
    heldLock.release();
  });

  test("fills free concurrency slots as new tasks become available", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 10, maxConcurrencyPerRepo: 10 });
    const startedKeys: string[] = [];
    let active = 0;
    let peak = 0;
    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled execution gate.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = deferred();
    const allStarted = deferred();
    tasks = [{ key: "T-10", updated: "u1", labels: ["backend"] }];
    const acquirer = createWorkspaceTaskAcquirer({
      config: CONFIG,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      detector: alwaysChanged,
      searchTasks: async () => ({ tasks }),
      query: "status=todo",
      intervalSeconds: 3600,
      supervisor,
      runTask: async (taskKey) => {
        startedKeys.push(taskKey);
        if (startedKeys.length === 1) firstStarted.resolve();
        if (startedKeys.length === 4) allStarted.resolve();
        active += 1;
        peak = Math.max(peak, active);
        await gate;
        active -= 1;
        return true;
      },
    });

    const firstTick = acquirer.tick();
    await firstStarted.promise;
    expect(startedKeys).toEqual(["T-10"]);

    // Three tasks appear while T-10 is still running; nine slots are free.
    tasks = [
      { key: "T-10", updated: "u1", labels: ["backend"] },
      { key: "T-11", updated: "u1", labels: ["backend"] },
      { key: "T-12", updated: "u1", labels: ["backend"] },
      { key: "T-13", updated: "u1", labels: ["backend"] },
    ];
    const secondTick = acquirer.tick();
    await allStarted.promise;

    expect(new Set(startedKeys)).toEqual(new Set(["T-10", "T-11", "T-12", "T-13"]));
    expect(peak).toBe(4);
    expect(supervisor.stats().running).toBe(4);

    release();
    await Promise.all([firstTick, secondTick]);
  });

  test("a supervisor drain defers a task and rolls back its polling claim", async () => {
    tasks = [{ key: "T-7", updated: "u1", labels: ["backend"] }];
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    await supervisor.drain();
    const acquirer = createWorkspaceTaskAcquirer({
      config: CONFIG,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      detector: alwaysChanged,
      searchTasks: async () => ({ tasks }),
      query: "status=todo",
      intervalSeconds: 3600,
      supervisor,
      runTask: async () => {
        throw new Error("must not run");
      },
    });

    await acquirer.tick();

    expect(state.workerState.getCursor("markdown")).toBeNull();
    expect(state.queue.hasProcessed("markdown", "task:T-7:u1")).toBe(false);
  });
});

describe("createFleetTaskExecutor serialization", () => {
  let workspaceDir: string;
  let state: WorkspaceState;
  let repoManager: FakeRepoManager;

  beforeEach(() => {
    workspaceDir = join(tmpdir(), `ws-coord-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
    repoManager = new FakeRepoManager(workspaceDir);
  });

  afterEach(() => {
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("a tracker task whose worktree setup fails gets a retriable failed run", async () => {
    repoManager.createTaskWorktree = async () => {
      throw new Error("Failed to add worktree at /x (origin/main): disk full");
    };
    const savedTracker = process.env.TASK_TRACKER;
    process.env.TASK_TRACKER = "jira";
    try {
      const executor = createFleetTaskExecutor({
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager,
        runTask: async () => true,
      });

      const result = await executor(
        "BACK-77",
        toRoutableTask({ key: "BACK-77", labels: ["backend"], components: [] }),
      );

      expect(result).toBe(false);
      const runs = new RunStore(workspaceDbPath(workspaceDir), { readonly: true });
      try {
        const [run] = runs.listRuns({ taskKey: "BACK-77" });
        expect(run).toMatchObject({
          origin: "task",
          tracker: "jira",
          repo: "backend",
          status: "failed",
          outcomeReason:
            "Worktree setup failed: Failed to add worktree at /x (origin/main): disk full",
        });
        expect(isRunRetriable(run!)).toEqual({ eligible: true, kind: "task" });
      } finally {
        runs.close();
      }
    } finally {
      if (savedTracker === undefined) delete process.env.TASK_TRACKER;
      else process.env.TASK_TRACKER = savedTracker;
    }
  });

  test("the start line names a file-keyed task by its file name", async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      const executor = createFleetTaskExecutor(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async () => true,
        },
        { repo: "backend" },
      );
      await executor(
        join(workspaceDir, "error-fixes", "sentry-demo-DEMO-1.md"),
        toRoutableTask({ key: "12345", labels: [], components: [] }),
      );
    } finally {
      console.log = originalLog;
    }
    expect(logs.find((line) => line.includes("🏗️"))).toStartWith(
      "🏗️  [fleet] sentry-demo-DEMO-1 → backend (",
    );
  });

  test("task runs wait for held supervisor slots", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    let agentStarted = false;
    const executor = createFleetTaskExecutor({
      config: CONFIG,
      workspaceDir,
      skips: state.skips,
      repoManager,
      runTask: async () => {
        agentStarted = true;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return true;
      },
      supervisor,
    });

    let releaseBlocker!: () => void;
    const blocker = supervisor.schedule({
      id: "blocker",
      source: "test",
      kind: "estimation",
      checkoutClass: "workspace",
      run: () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }),
    });
    const routable = toRoutableTask({ key: "T-C1", labels: ["backend"], components: [] });
    const running = executor("T-C1", routable);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(agentStarted).toBe(false);
    expect(repoManager.calls).not.toContain("worktree:backend:T-C1");

    releaseBlocker();
    await Promise.all([blocker, running]);
    expect(agentStarted).toBe(true);
  });

  test("two same-repository tasks overlap when the per-repo cap is two", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executor = createFleetTaskExecutor({
      config: CONFIG,
      workspaceDir,
      skips: state.skips,
      repoManager,
      supervisor,
      runTask: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await gate;
        active -= 1;
        return true;
      },
    });
    const routable = toRoutableTask({ key: "T", labels: ["backend"], components: [] });

    const first = executor("T-1", routable);
    const second = executor("T-2", routable);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(peak).toBe(2);

    release();
    await Promise.all([first, second]);
  });

  test("without an injected supervisor, a focused executor uses config limits", async () => {
    const executor = createFleetTaskExecutor({
      config: CONFIG,
      workspaceDir,
      skips: state.skips,
      repoManager,
      runTask: async () => true,
    });
    const routable = toRoutableTask({ key: "T-C2", labels: ["backend"], components: [] });
    const result = await executor("T-C2", routable);
    expect(result).toBe(true);
    expect(repoManager.calls).toContain("worktree:backend:T-C2");
  });

  test("a retry-gate skip removes the worktree and is returned unchanged", async () => {
    const executor = createFleetTaskExecutor({
      config: CONFIG,
      workspaceDir,
      skips: state.skips,
      repoManager,
      runTask: async () => "skipped",
    });
    const result = await executor(
      "T-SKIP",
      toRoutableTask({ key: "T-SKIP", labels: ["backend"], components: [] }),
    );

    expect(result).toBe("skipped");
    expect(repoManager.calls).toContain("worktree:backend:T-SKIP");
    expect(repoManager.calls.some((call) => call.startsWith("remove:"))).toBe(true);
  });

  test("a deferred or failed run keeps its worktree and prunes older ones of the task", async () => {
    const pruned: Array<{ repo: string; taskKey: string; keep: number; inUse: number }> = [];
    const pruning = Object.assign(repoManager, {
      async pruneTaskWorktrees(
        repo: string,
        taskKey: string,
        options: { keep: number; inUse?: ReadonlySet<string> },
      ): Promise<string[]> {
        pruned.push({ repo, taskKey, keep: options.keep, inUse: options.inUse?.size ?? 0 });
        return [];
      },
    });
    for (const outcome of ["deferred", false] as const) {
      const executor = createFleetTaskExecutor({
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager: pruning,
        runTask: async () => outcome,
      });
      const result = await executor(
        "T-START",
        toRoutableTask({ key: "T-START", labels: ["backend"], components: [] }),
      );
      expect(result).toBe(outcome);
    }

    expect(repoManager.calls.some((call) => call.startsWith("remove:"))).toBe(false);
    // The finished run no longer owns its worktree, so nothing is in use.
    expect(pruned).toEqual([
      { repo: "backend", taskKey: "T-START", keep: MAX_DEBUG_WORKTREES_PER_TASK, inUse: 0 },
      { repo: "backend", taskKey: "T-START", keep: MAX_DEBUG_WORKTREES_PER_TASK, inUse: 0 },
    ]);
  });

  test("an exhausted harness chain defers before creating a worktree", async () => {
    const executor = createFleetTaskExecutor({
      config: CONFIG,
      workspaceDir,
      skips: state.skips,
      repoManager,
      runTask: async () => true,
      isHarnessExhausted: () => true,
    });
    const result = await executor(
      "T-LIMIT",
      toRoutableTask({ key: "T-LIMIT", labels: ["backend"], components: [] }),
    );

    expect(result).toBe("deferred");
    expect(repoManager.calls).not.toContain("worktree:backend:T-LIMIT");
    expect(repoManager.calls.some((call) => call.startsWith("remove:"))).toBe(false);
  });

  test("a pinned run gates on its own harness window, not the chain", async () => {
    const limited = new Set(["codex"]);
    const run = (harness: string, chainExhausted: boolean, key: string) =>
      createFleetTaskExecutor(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async () => true,
          isHarnessExhausted: () => chainExhausted,
          harnessLimitedUntil: (name) => (limited.has(name) ? Date.now() + 3_600_000 : null),
        },
        { agentSelection: { harness } },
      )(key, toRoutableTask({ key, labels: ["backend"], components: [] }));

    // Limited pin, free chain: defers before touching git.
    expect(await run("codex", false, "T-PIN-LIMITED")).toBe("deferred");
    expect(repoManager.calls).not.toContain("worktree:backend:T-PIN-LIMITED");
    // Free pin, exhausted chain: still runs.
    expect(await run("claude", true, "T-PIN-FREE")).toBe(true);
    expect(repoManager.calls).toContain("worktree:backend:T-PIN-FREE");
  });

  test("a persisted retry repo bypasses lossy task-key-only rerouting", async () => {
    const executor = createFleetTaskExecutor(
      {
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager,
        runTask: async () => true,
      },
      { repo: "frontend", extraArgs: ["--force"] },
    );
    const result = await executor(
      "T-RETRY",
      toRoutableTask({ key: "T-RETRY", labels: [], components: [] }),
    );
    expect(result).toBe(true);
    expect(repoManager.calls).toContain("worktree:frontend:T-RETRY");
  });

  test("an error-monitor executor marks the subprocess origin and skips feasibility", async () => {
    let observed: { args: string[]; env: Record<string, string | undefined> } | undefined;
    const executor = createFleetTaskExecutor(
      {
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager,
        runTask: async (_taskKey, args, options) => {
          observed = { args, env: options.env };
          return true;
        },
      },
      {
        repo: "backend",
        runOrigin: "error_monitor",
        extraArgs: errorMonitorTaskArgs(CONFIG),
      },
    );

    await executor(
      "/workspace/error-fixes/SENTRY-1.md",
      toRoutableTask({ key: "issue:1001", labels: [], components: [] }),
    );

    expect(observed?.env.DEVINTERN_RUN_ORIGIN).toBe("error_monitor");
    expect(observed?.args).toContain("--skip-clarity-check");
    expect(observed?.args).toContain("--allow-no-changes");
  });

  test("pins the resolved actioned source into the subprocess env", async () => {
    let observed: Record<string, string | undefined> | undefined;
    const executor = createFleetTaskExecutor(
      {
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager,
        actionedSource: resolveActionedSource(CONFIG),
        runTask: async (_taskKey, _args, options) => {
          observed = options.env;
          return true;
        },
      },
      { repo: "backend" },
    );

    await executor("T-PIN", toRoutableTask({ key: "T-PIN", labels: [], components: [] }));

    // The single-source key the polling gate would use for this tracker.
    expect(observed?.[ACTIONED_SOURCE_ENV]).toBe(actionedSourceKey(CONFIG.defaults.tracker));
  });

  test("the retry-path actioned source equals the team gate's source key", async () => {
    // Mirrors the retry-queue wiring: a retry resolves its persisted team, and
    // the pinned source must equal the key the team's polling gate uses.
    const teamConfig = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[[teams]]
name = "platform"
tracker = "jira"
task_query = "labels = devintern"
repo = "backend"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`);
    const retryTeam = findTeam(teamConfig, "platform")!;
    const retryActionedSource = resolveActionedSource(teamConfig, retryTeam);
    expect(retryActionedSource).toBe(actionedSourceKey(retryTeam.tracker, retryTeam.name));

    let observed: Record<string, string | undefined> | undefined;
    const executor = createFleetTaskExecutor(
      {
        config: teamConfig,
        workspaceDir,
        skips: state.skips,
        repoManager,
        team: retryTeam,
        actionedSource: retryActionedSource,
        runTask: async (_taskKey, _args, options) => {
          observed = options.env;
          return true;
        },
      },
      { repo: "backend", source: "retry" },
    );

    await executor("T-RETRY", toRoutableTask({ key: "T-RETRY", labels: [], components: [] }));
    expect(observed?.[ACTIONED_SOURCE_ENV]).toBe(retryActionedSource);
  });

  test("threads the retry's pickup run id into the subprocess env", async () => {
    let observed: Record<string, string | undefined> | undefined;
    const executor = createFleetTaskExecutor(
      {
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager,
        runTask: async (_taskKey, _args, options) => {
          observed = options.env;
          return true;
        },
      },
      { repo: "backend", source: "retry", pickupRunId: 42 },
    );

    await executor("T-PICK", toRoutableTask({ key: "T-PICK", labels: [], components: [] }));
    expect(observed?.[PICKUP_RUN_ID_ENV]).toBe("42");
  });

  test("omits the pickup run id when the retry has none", async () => {
    let observed: Record<string, string | undefined> | undefined;
    const executor = createFleetTaskExecutor(
      {
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager,
        runTask: async (_taskKey, _args, options) => {
          observed = options.env;
          return true;
        },
      },
      { repo: "backend", source: "retry" },
    );

    await executor("T-NOP", toRoutableTask({ key: "T-NOP", labels: [], components: [] }));
    expect(observed?.[PICKUP_RUN_ID_ENV]).toBeUndefined();
  });
});

describe("buildInjectedTaskAcquirer", () => {
  let workspaceDir: string;
  let state: WorkspaceState;

  beforeEach(() => {
    workspaceDir = join(
      tmpdir(),
      `ws-injected-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
  });

  afterEach(() => {
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("carries the markdown task ref and local run origin into the subprocess", async () => {
    const repoManager = new FakeRepoManager(workspaceDir);
    const store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
    const taskFile = join(workspaceDir, "injected", "local-bump-deps-ab12cd34.md");
    try {
      const { task } = store.enqueue({
        taskKey: "local-bump-deps",
        repo: "backend",
        title: "Bump deps",
        body: "",
        taskFile,
      });

      let observed:
        | { taskRef: string; args: string[]; env: Record<string, string | undefined> }
        | undefined;
      const acquirer = buildInjectedTaskAcquirer(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async (taskRef, args, options) => {
            observed = { taskRef, args, env: options.env };
            return true;
          },
        },
        store,
      );

      await acquirer.tick();

      // The CLI receives the local markdown path (so it resolves the markdown
      // tracker from the file), while the worktree/supervisor label still use
      // the task key, and the subprocess is marked as a `local` origin run.
      expect(observed?.taskRef).toBe(taskFile);
      expect(observed?.env[RUN_ORIGIN_ENV]).toBe("local");
      // The row's enqueue time lets session pickup reopen only runs of this row.
      expect(observed?.env[INJECTED_CREATED_AT_ENV]).toBe(String(task.createdAt));
      expect(observed?.args).toEqual(["--create-pr", "--auto-review"]);
      expect(repoManager.calls).toContain("worktree:backend:local-bump-deps");
      expect(store.getById(task.id)?.status).toBe("done");
    } finally {
      store.close();
    }
  });

  test("pins the harness and applies the model/effort chosen for the task", async () => {
    const repoManager = new FakeRepoManager(workspaceDir);
    const store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
    try {
      store.enqueue({
        taskKey: "local-pinned",
        repo: "backend",
        title: "Pinned",
        body: "",
        taskFile: join(workspaceDir, "injected", "local-pinned.md"),
        agent: { harness: "codex", model: "gpt-5.2", effort: "high" },
      });
      store.enqueue({
        taskKey: "local-default",
        repo: "backend",
        title: "Default",
        body: "",
        taskFile: join(workspaceDir, "injected", "local-default.md"),
      });

      const observed = new Map<
        string,
        { env: Record<string, string | undefined>; harnessPin?: string }
      >();
      const acquirer = buildInjectedTaskAcquirer(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async (taskRef, _args, options) => {
            observed.set(taskRef, { env: options.env, harnessPin: options.harnessPin });
            return true;
          },
        },
        store,
      );

      await acquirer.tick();
      await acquirer.tick();

      const pinned = observed.get(join(workspaceDir, "injected", "local-pinned.md"));
      expect(pinned?.harnessPin).toBe("codex");
      expect(pinned?.env.AGENT_HARNESS).toBe("codex");
      expect(pinned?.env.CODEX_MODEL).toBe("gpt-5.2");
      expect(pinned?.env.AGENT_EFFORT).toBe("high");

      const plain = observed.get(join(workspaceDir, "injected", "local-default.md"));
      expect(plain).toBeDefined();
      expect(plain?.harnessPin).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test("automations-only mode blocks a dependent row instead of gating it on PRs", async () => {
    const config = parseWorkspaceConfig(`
[workspace]
mode = "automations_only"

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`);
    const repoManager = new FakeRepoManager(workspaceDir);
    const store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
    try {
      store.enqueue({
        taskKey: "local-base",
        repo: "backend",
        title: "Base",
        body: "",
        taskFile: join(workspaceDir, "injected", "local-base.md"),
      });
      const { task } = store.enqueue({
        taskKey: "local-next",
        repo: "backend",
        title: "Next",
        body: "",
        taskFile: join(workspaceDir, "injected", "local-next.md"),
        dependsOn: ["local-base"],
        dependencyMode: "stacked",
      });
      const ran: string[] = [];
      const acquirer = buildInjectedTaskAcquirer(
        {
          config,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async (taskRef) => {
            ran.push(taskRef);
            return true;
          },
        },
        store,
        false,
        state.workerState,
      );

      await acquirer.tick();

      // The dependency-free row still runs; the dependent one never does.
      expect(ran).toEqual([join(workspaceDir, "injected", "local-base.md")]);
      const row = store.getById(task.id);
      expect(row?.status).toBe("pending");
      expect(row?.dependencyState).toBe("blocked");
      expect(row?.dependencyReason).toContain('"automations_only" opens none');
    } finally {
      store.close();
    }
  });

  describe("team credentials", () => {
    const TEAM_CONFIG = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"
worker_task_args = "--create-pr"

[[teams]]
name = "personal"
tracker = "github"
repo = "backend"
  [teams.env]
  GITHUB_TOKEN = "personal-token"

[[teams]]
name = "web-a"
tracker = "github"
repo = "frontend"

[[teams]]
name = "web-b"
tracker = "github"
repo = "frontend"
  [teams.env]
  GITHUB_TOKEN = "web-b-token"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"
`);

    async function runInjected(
      repo: string,
      team?: string,
    ): Promise<{ env?: Record<string, string | undefined>; task?: InjectedTask }> {
      const store = new InjectedTaskStore(join(workspaceDir, `injected-${repo}.db`));
      try {
        const { task } = store.enqueue({
          taskKey: `local-${repo}`,
          repo,
          ...(team ? { team } : {}),
          title: "Task",
          body: "",
          taskFile: join(workspaceDir, "injected", `local-${repo}.md`),
        });
        let env: Record<string, string | undefined> | undefined;
        const acquirer = buildInjectedTaskAcquirer(
          {
            config: TEAM_CONFIG,
            workspaceDir,
            skips: state.skips,
            repoManager: new FakeRepoManager(workspaceDir),
            runTask: async (_taskRef, _args, options) => {
              env = options.env;
              return true;
            },
          },
          store,
        );
        await acquirer.tick();
        return { env, task: store.getById(task.id) ?? undefined };
      } finally {
        store.close();
      }
    }

    test("layers the repo's single fixed team credentials but stays a local run", async () => {
      const { env, task } = await runInjected("backend");
      expect(task?.status).toBe("done");
      expect(env?.GITHUB_TOKEN).toBe("personal-token");
      expect(env?.[RUN_ORIGIN_ENV]).toBe("local");
      expect(env?.[WORKSPACE_TEAM_ENV]).toBeUndefined();
      expect(resolveRunIdentity(env as NodeJS.ProcessEnv).tracker).toBe("local");
    });

    test("the stored --team picks among several fixed teams", async () => {
      const { env, task } = await runInjected("frontend", "web-b");
      expect(task?.status).toBe("done");
      expect(env?.GITHUB_TOKEN).toBe("web-b-token");
    });

    test("an ambiguous row fails with the reason instead of using shared credentials", async () => {
      const { env, task } = await runInjected("frontend");
      expect(env).toBeUndefined();
      expect(task?.status).toBe("failed");
      expect(task?.message).toContain("several teams (web-a, web-b)");
    });

    test("automations on a repo with one fixed team get its credentials", async () => {
      const context = await resolveWorkspaceAutomationContext(
        {
          id: "scheduled",
          enabled: true,
          prompt: "work",
          interval: "1h",
          intervalMs: 3_600_000,
          repo: "backend",
        },
        TEAM_CONFIG,
        workspaceDir,
        new FakeRepoManager(workspaceDir),
      );
      expect(context?.env.GITHUB_TOKEN).toBe("personal-token");
      expect(context?.env[WORKSPACE_TEAM_ENV]).toBeUndefined();
    });
  });

  test("records the spawned task child pid on the claimed row", async () => {
    const repoManager = new FakeRepoManager(workspaceDir);
    const store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
    try {
      const { task } = store.enqueue({
        taskKey: "local-child-pid",
        repo: "backend",
        title: "Child pid",
        body: "",
        taskFile: join(workspaceDir, "injected", "local-child-pid.md"),
      });

      let persistedDuringRun: number | undefined;
      const acquirer = buildInjectedTaskAcquirer(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async (_taskRef, _args, options) => {
            options.onChildSpawn?.(process.pid);
            persistedDuringRun = store.getById(task.id)?.childPid;
            return true;
          },
        },
        store,
      );

      await acquirer.tick();

      expect(persistedDuringRun).toBe(process.pid);
      // A clean settle clears it so a later startup never probes a stale pid.
      expect(store.getById(task.id)?.childPid).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test("a worktree setup failure records a retriable failed run with the real reason", async () => {
    const repoManager = new FakeRepoManager(workspaceDir);
    const lockError =
      'Failed to configure worktrees for repo "backend": error: could not lock config file /x/config: File exists';
    repoManager.ensureBareClone = async () => {
      throw new Error(lockError);
    };
    const store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
    const taskFile = join(workspaceDir, "injected", "local-setup-fails.md");
    mkdirSync(join(workspaceDir, "injected"), { recursive: true });
    writeFileSync(taskFile, "# Setup fails\n\nBody.\n");
    let spawned = false;
    try {
      const { task } = store.enqueue({
        taskKey: "local-setup-fails",
        repo: "backend",
        title: "Setup fails",
        body: "",
        taskFile,
      });
      const acquirer = buildInjectedTaskAcquirer(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async () => {
            spawned = true;
            return true;
          },
        },
        store,
      );

      await acquirer.tick();

      expect(spawned).toBe(false);
      // The queue row keeps the concrete cause instead of the generic fallback.
      const row = store.getById(task.id);
      expect(row?.status).toBe("failed");
      expect(row?.message).toBe(`Worktree setup failed: ${lockError}`);

      // A run exists, so the dashboard lists the failure and offers Retry.
      const runs = new RunStore(workspaceDbPath(workspaceDir), { readonly: true });
      try {
        const [run] = runs.listRuns({ taskKey: "local-setup-fails" });
        expect(run).toMatchObject({
          origin: "local",
          tracker: "local",
          repo: "backend",
          status: "failed",
          outcomeReason: `Worktree setup failed: ${lockError}`,
          taskDescription: "# Setup fails\n\nBody.\n",
        });
        expect(isRunRetriable(run!)).toEqual({ eligible: true, kind: "injected" });
      } finally {
        runs.close();
      }
    } finally {
      store.close();
    }
  });

  test("composes the run scope injected orphan recovery matches on restart", async () => {
    const repoManager = new FakeRepoManager(workspaceDir);
    const store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
    const taskFile = join(workspaceDir, "injected", "local-scope.md");
    const savedOrigin = process.env[RUN_ORIGIN_ENV];
    const savedAutomation = process.env.DEVINTERN_AUTOMATION_ID;
    const savedTracker = process.env.TASK_TRACKER;
    // Simulate markers leaked from the worker's parent env: neither may turn an
    // injected task into a scheduled/manual run, or the recorded scope stops
    // matching `origin: "local"` / `tracker: "local"` in orphan recovery.
    process.env[RUN_ORIGIN_ENV] = "manual";
    process.env.DEVINTERN_AUTOMATION_ID = "leaked-automation";
    process.env.TASK_TRACKER = "jira";
    try {
      store.enqueue({
        taskKey: "local-scope",
        repo: "backend",
        title: "Scope",
        body: "",
        taskFile,
      });

      let observedEnv: Record<string, string | undefined> | undefined;
      const acquirer = buildInjectedTaskAcquirer(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          runTask: async (_taskRef, _args, options) => {
            observedEnv = options.env;
            return true;
          },
        },
        store,
      );

      await acquirer.tick();

      expect(observedEnv).toBeDefined();
      expect(observedEnv![WORKSPACE_REPO_ENV]).toBe("backend");
      expect(observedEnv![WORKSPACE_TEAM_ENV]).toBeUndefined();
      expect(resolveRunIdentity(observedEnv!)).toEqual({
        origin: "local",
        tracker: "local",
        repo: "backend",
        team: undefined,
      });
    } finally {
      if (savedOrigin === undefined) delete process.env[RUN_ORIGIN_ENV];
      else process.env[RUN_ORIGIN_ENV] = savedOrigin;
      if (savedAutomation === undefined) delete process.env.DEVINTERN_AUTOMATION_ID;
      else process.env.DEVINTERN_AUTOMATION_ID = savedAutomation;
      if (savedTracker === undefined) delete process.env.TASK_TRACKER;
      else process.env.TASK_TRACKER = savedTracker;
      store.close();
    }
  });
});

describe("buildInjectedTaskAcquirer live concurrency limits", () => {
  let workspaceDir: string;
  let state: WorkspaceState;
  let store: InjectedTaskStore;

  beforeEach(() => {
    workspaceDir = join(
      tmpdir(),
      `ws-injected-limits-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
    store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
  });

  afterEach(() => {
    store.close();
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  /** Live config with the given caps (reloads mutate this instance in place). */
  function liveConfig(maxConcurrency: number, maxConcurrencyPerRepo: number) {
    return parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[workspace.execution]
isolation = "best_effort_host"
max_concurrency = ${maxConcurrency}
max_concurrency_per_repo = ${maxConcurrencyPerRepo}

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`);
  }

  /** Acquirer whose runs block until released, so in-flight counts are observable. */
  function blockingAcquirer(config: ReturnType<typeof liveConfig>) {
    const running: string[] = [];
    const releases: Array<() => void> = [];
    const acquirer = buildInjectedTaskAcquirer(
      {
        config,
        workspaceDir,
        skips: state.skips,
        repoManager: new FakeRepoManager(workspaceDir),
        runTask: async (taskRef) => {
          running.push(taskRef);
          await new Promise<void>((resolve) => releases.push(resolve));
          return true;
        },
      },
      store,
    );
    return { acquirer, running, releases };
  }

  function enqueue(count: number): void {
    for (let index = 1; index <= count; index++) {
      store.enqueue({
        taskKey: `local-task-${index}`,
        repo: "backend",
        title: `Task ${index}`,
        body: "",
        taskFile: join(workspaceDir, "injected", `local-task-${index}.md`),
      });
    }
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  test("a reloaded max_concurrency raises the worker add cap without a restart", async () => {
    const config = liveConfig(1, 1);
    const { acquirer, running, releases } = blockingAcquirer(config);
    enqueue(3);

    void acquirer.tick();
    await settle();
    expect(running).toHaveLength(1);

    // Reload: applyWorkspaceConfig swaps the live config's sections in place.
    applyWorkspaceConfig(config, liveConfig(3, 3));
    void acquirer.tick();
    await settle();
    expect(running).toHaveLength(3);

    for (const release of releases) release();
    await settle();
  });

  test("a lowered max_concurrency_per_repo holds the next task until the repo is under it", async () => {
    const config = liveConfig(3, 2);
    const { acquirer, running, releases } = blockingAcquirer(config);
    enqueue(3);

    void acquirer.tick();
    await settle();
    expect(running).toHaveLength(2);

    applyWorkspaceConfig(config, liveConfig(3, 1));
    // Two already running: both keep running, the third stays pending.
    void acquirer.tick();
    await settle();
    expect(running).toHaveLength(2);

    // One finishing still leaves the repo at the new limit.
    releases[0]!();
    await settle();
    void acquirer.tick();
    await settle();
    expect(running).toHaveLength(2);

    // Below the limit: the next task starts.
    releases[1]!();
    await settle();
    void acquirer.tick();
    await settle();
    expect(running).toHaveLength(3);

    for (const release of releases) release();
    await settle();
  });
});

describe("harness-chain pause wiring", () => {
  let workspaceDir: string;
  let state: WorkspaceState;

  beforeEach(() => {
    workspaceDir = join(tmpdir(), `ws-pause-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
  });

  afterEach(() => {
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  /** Start the process-wide failover with one entry and exhaust it. */
  async function startAndExhaustChain() {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex",
      log: () => {},
    });
    failover.manager.reportUsageLimit(Date.now() + 60_000);
    return failover;
  }

  test("isHarnessChainPaused reflects the live failover state", async () => {
    expect(isHarnessChainPaused()).toBe(false);

    const failover = await startAndExhaustChain();
    expect(isHarnessChainPaused()).toBe(true);

    // Reading live state, not a snapshot: the engine unlocking an entry must
    // unpause the drains without rebuilding them.
    failover.manager.windowElapsed("codex");
    expect(isHarnessChainPaused()).toBe(false);
  });

  test("buildInjectedTaskAcquirer stays idle while exhausted, then drains after the window", async () => {
    const repoManager = new FakeRepoManager(workspaceDir);
    const store = new InjectedTaskStore(join(workspaceDir, "injected-tasks.db"));
    const failover = await startAndExhaustChain();
    try {
      const { task } = store.enqueue({
        taskKey: "local-paused",
        repo: "backend",
        title: "Paused",
        body: "",
        taskFile: join(workspaceDir, "injected", "local-paused.md"),
      });
      let runs = 0;
      const acquirer = buildInjectedTaskAcquirer(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          // Keep the executor's own pre-git guard permissive so only the
          // acquirer-level pause can keep the row from running.
          isHarnessExhausted: () => false,
          runTask: async () => {
            runs++;
            return true;
          },
        },
        store,
      );

      await acquirer.tick();
      expect(runs).toBe(0);
      expect(store.getById(task.id)?.status).toBe("pending");

      failover.manager.windowElapsed("codex");
      await acquirer.tick();
      expect(runs).toBe(1);
      expect(store.getById(task.id)?.status).toBe("done");
    } finally {
      store.close();
    }
  });

  test("buildRetryQueueAcquirer stays idle while exhausted, then drains after the window", async () => {
    const repoManager = new FakeRepoManager(workspaceDir);
    const store = new ScheduledRetryStore(join(workspaceDir, "scheduled-retries.db"));
    const failover = await startAndExhaustChain();
    try {
      // Pin the repo so the executor does not depend on label routing.
      store.schedule({ taskKey: "PROJ-1", repo: "backend", actor: "a@x.com" });
      let runs = 0;
      const acquirer = buildRetryQueueAcquirer(
        {
          config: CONFIG,
          workspaceDir,
          skips: state.skips,
          repoManager,
          // Keep the executor's own pre-git guard permissive so only the
          // acquirer-level pause can keep the row from running.
          isHarnessExhausted: () => false,
          runTask: async () => {
            runs++;
            return true;
          },
        },
        store,
      );

      await acquirer.tick();
      expect(runs).toBe(0);
      expect(store.hasActive("PROJ-1")).toBe(true);
      expect(store.hasPending()).toBe(true);

      failover.manager.windowElapsed("codex");
      await acquirer.tick();
      expect(runs).toBe(1);
      expect(store.hasActive("PROJ-1")).toBe(false);
      expect(store.hasPending()).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("fleetTaskArgs", () => {
  test("uses worker_task_args from the workspace config", () => {
    expect(fleetTaskArgs(CONFIG)).toEqual(["--create-pr", "--auto-review"]);
  });
  test("defaults to --create-pr when worker_task_args is omitted", () => {
    const config = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`);
    expect(fleetTaskArgs(config)).toEqual(["--create-pr"]);
  });

  test("error monitor runs skip the redundant feasibility assessment", () => {
    expect(errorMonitorTaskArgs(CONFIG)).toEqual([
      "--create-pr",
      "--auto-review",
      "--skip-clarity-check",
      "--allow-no-changes",
    ]);
    const alreadySkipped = {
      ...CONFIG,
      defaults: {
        ...CONFIG.defaults,
        workerTaskArgs: "--create-pr --skip-clarity-check",
      },
    };
    expect(errorMonitorTaskArgs(alreadySkipped)).toEqual([
      "--create-pr",
      "--skip-clarity-check",
      "--allow-no-changes",
    ]);
  });

  test("error monitor runs may conclude that no code change is needed", () => {
    // A remediation that finds the issue already fixed must not fail with
    // "Implementation was not committed": that failure is reported back to
    // the same Sentry issue and feeds the next remediation attempt.
    expect(errorMonitorTaskArgs(CONFIG)).toContain("--allow-no-changes");
    const alreadyAllowed = {
      ...CONFIG,
      defaults: {
        ...CONFIG.defaults,
        workerTaskArgs: "--create-pr --allow-no-changes",
      },
    };
    expect(errorMonitorTaskArgs(alreadyAllowed)).toEqual([
      "--create-pr",
      "--allow-no-changes",
      "--skip-clarity-check",
    ]);
  });
});

describe("buildFleetEventAcquirers", () => {
  test.each(["review", "conflict"])(
    "GitLab %s does not prepare checkout before supervisor admission",
    async (kind) => {
      const workspaceDir = join(tmpdir(), `ws-gitlab-supervision-${crypto.randomUUID()}`);
      mkdirSync(workspaceDir, { recursive: true });
      const state = openWorkspaceState(workspaceDir);
      const config = parseWorkspaceConfig(`
[workspace]
conflict_resolution = "auto"
[defaults]
tracker = "markdown"
[[repos]]
name = "gitlab"
remote = "https://gitlab.com/acme/widgets.git"
[repos.env]
DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"
GITLAB_CODE_HOST_TOKEN = "test-token"
GITLAB_CODE_HOST_URL = "https://gitlab.com"
GITLAB_CODE_HOST_CA_FILE = ""
GITLAB_CODE_HOST_PROXY = ""
`);
      state.workerState.recordAgentChangeRequest({
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
        projectPath: "acme/widgets",
        projectId: "42",
        number: 17,
        webUrl: "https://gitlab.com/acme/widgets/-/merge_requests/17",
      });
      spyOn(GitLabReviewsClient.prototype, "getMemberAccessLevelOrThrow").mockResolvedValue(30);
      const snapshot = spyOn(GitLabReviewsClient.prototype, "getPollingSnapshot").mockResolvedValue(
        {
          state: "opened",
          headSha: "head",
          baseSha: "base",
          sourceBranch: "feature",
          targetBranch: "main",
          webUrl: "https://gitlab.com/acme/widgets/-/merge_requests/17",
          mergeability: kind === "conflict" ? "conflicts" : "mergeable",
          assignedReviewerIds: [8],
          feedback: [
            {
              discussionId: "d",
              noteId: 1,
              author: { id: 8, username: "reviewer" },
              createdAt: new Date(Date.now() + 1000).toISOString(),
            },
          ],
        },
      );
      const manager = new FakeRepoManager(workspaceDir);
      const scheduled: string[] = [];
      try {
        const acquirers = await buildFleetEventAcquirers({
          config,
          workspaceDir,
          state,
          repoManager: manager,
          searchTasks: async () => ({ tasks: [] }),
          query: "",
          intervalSeconds: 60,
          supervisor: {
            async schedule(request) {
              scheduled.push(request.kind);
              throw new JobNotStartedError();
            },
            updateLimits() {},
            stats: () => ({ running: 0, queued: 0, maxConcurrency: 1, available: 1 }),
            async drain() {},
            holdAdmissions() {},
            resume() {},
            isDraining: () => false,
            admissionsBlocked: () => false,
            inFlightCount: () => 0,
            queuedCount: () => 0,
          },
        });
        await (
          acquirers.find(
            (a) => a instanceof GitLabReviewPollingAcquirer,
          ) as GitLabReviewPollingAcquirer
        ).tick();
        expect(scheduled).toEqual([kind]);
        expect(manager.calls).toEqual([]);
      } finally {
        snapshot.mockRestore();
        state.close();
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    },
  );

  test.each(["closed", "repair"])(
    "GitLab CI keeps same-project MR identities separate: %s",
    async (scenario) => {
      // This test exercises GitLab-only event wiring. Clear any ambient GitHub
      // credentials so buildFleetEventAcquirers does not also register a GitHub
      // CI watcher that the `instanceof` lookup below could select instead.
      const savedGithubEnv = {
        token: process.env.GITHUB_TOKEN,
        appId: process.env.GITHUB_APP_ID,
        keyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH,
        keyBase64: process.env.GITHUB_APP_PRIVATE_KEY_BASE64,
      };
      const workspaceDir = join(tmpdir(), `ws-gitlab-ci-${crypto.randomUUID()}`);
      mkdirSync(workspaceDir, { recursive: true });
      const state = openWorkspaceState(workspaceDir);
      const config = parseWorkspaceConfig(`
[workspace]
ci_failure_fix = true
[defaults]
tracker = "markdown"
[[repos]]
name = "gitlab"
remote = "https://gitlab.com/acme/widgets.git"
[repos.env]
DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"
GITLAB_CODE_HOST_TOKEN = "test-token"
GITLAB_CODE_HOST_URL = "https://gitlab.com"
GITLAB_CODE_HOST_CA_FILE = ""
GITLAB_CODE_HOST_PROXY = ""
`);
      for (const number of [17, 18]) {
        state.workerState.recordAgentChangeRequest({
          provider: "gitlab",
          instanceUrl: "https://gitlab.com",
          projectId: "42",
          projectPath: "acme/widgets",
          number,
          webUrl: `https://gitlab.com/acme/widgets/-/merge_requests/${number}`,
        });
      }
      const fetched: number[] = [];
      const getChange = spyOn(GitLabReviewsClient.prototype, "getChangeRequest").mockImplementation(
        async (_project, number) => {
          fetched.push(number);
          return {
            number,
            title: `MR ${number}`,
            state: scenario === "closed" && number === 17 ? "closed" : "opened",
            head: { ref: `fix-${number}`, sha: "shared-head-sha" },
            base: { ref: "main", sha: "base" },
            mergeability: "mergeable",
            webUrl: `https://gitlab.com/acme/widgets/-/merge_requests/${number}`,
          };
        },
      );
      const getCi = spyOn(GitLabReviewsClient.prototype, "getCiSnapshot").mockResolvedValue({
        state: scenario === "repair" ? "failure" : "success",
        failures:
          scenario === "repair"
            ? [{ externalId: "job:42:123", name: "test", conclusion: "failure" }]
            : [],
        jobIds: [123],
      });
      const getLogs = spyOn(GitLabReviewsClient.prototype, "getJobTraces").mockResolvedValue(
        "test failed",
      );
      // Ambient GitHub credentials would make buildFleetEventAcquirers build a
      // second, provider-neutral CiFailureWatcherAcquirer ahead of the GitLab
      // watcher, and `find` below would select that instance. This workspace is
      // GitLab-only, so pin the environment for the duration of the test.
      const savedToken = process.env.GITHUB_TOKEN;
      const savedAppId = process.env.GITHUB_APP_ID;
      const savedAppKeyPath = process.env.GITHUB_APP_PRIVATE_KEY_PATH;
      const savedAppKeyBase64 = process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
      delete process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_APP_ID;
      delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
      delete process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
      const scheduled: string[] = [];
      try {
        delete process.env.GITHUB_TOKEN;
        delete process.env.GITHUB_APP_ID;
        delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
        delete process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
        const acquirers = await buildFleetEventAcquirers({
          config,
          workspaceDir,
          state,
          repoManager: new FakeRepoManager(workspaceDir),
          searchTasks: async () => ({ tasks: [] }),
          query: "status=todo",
          intervalSeconds: 60,
          supervisor: {
            async schedule(request) {
              scheduled.push(request.label ?? "");
              throw new JobNotStartedError();
            },
            updateLimits() {},
            stats: () => ({ running: 0, queued: 0, maxConcurrency: 1, available: 1 }),
            async drain() {},
            holdAdmissions() {},
            resume() {},
            isDraining: () => false,
            admissionsBlocked: () => false,
            inFlightCount: () => 0,
            queuedCount: () => 0,
          },
        });
        const watcher = acquirers.find((item) => item instanceof CiFailureWatcherAcquirer);
        expect(watcher).toBeInstanceOf(CiFailureWatcherAcquirer);
        await (watcher as CiFailureWatcherAcquirer).tick();
        if (scenario === "closed") {
          expect(
            state.workerState.listOpenAgentChangeRequests().map((mr) => mr.changeNumber),
          ).toEqual([18]);
          expect(scheduled).toEqual([]);
        } else {
          // Same SHA deliberately prevents the head guard from masking incorrect MR selection.
          expect(fetched).toEqual([17, 17, 18, 18]);
          expect(scheduled).toEqual(["acme/widgets!17", "acme/widgets!18"]);
          expect(
            state.workerState.getCiFixState("https://gitlab.com:acme/widgets", 17)
              .consecutiveFailures,
          ).toBe(0);
        }
      } finally {
        getChange.mockRestore();
        getCi.mockRestore();
        getLogs.mockRestore();
        if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = savedToken;
        if (savedAppId === undefined) delete process.env.GITHUB_APP_ID;
        else process.env.GITHUB_APP_ID = savedAppId;
        if (savedAppKeyPath === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
        else process.env.GITHUB_APP_PRIVATE_KEY_PATH = savedAppKeyPath;
        if (savedAppKeyBase64 === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
        else process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = savedAppKeyBase64;
        state.close();
        rmSync(workspaceDir, { recursive: true, force: true });
        if (savedGithubEnv.token === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = savedGithubEnv.token;
        if (savedGithubEnv.appId === undefined) delete process.env.GITHUB_APP_ID;
        else process.env.GITHUB_APP_ID = savedGithubEnv.appId;
        if (savedGithubEnv.keyPath === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
        else process.env.GITHUB_APP_PRIVATE_KEY_PATH = savedGithubEnv.keyPath;
        if (savedGithubEnv.keyBase64 === undefined)
          delete process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
        else process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = savedGithubEnv.keyBase64;
      }
    },
  );

  test("legacy relay registration still selects token-only auth and the hosted alias", async () => {
    const workspaceDir = join(
      tmpdir(),
      `ws-relay-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(workspaceDir, { recursive: true });
    const state = openWorkspaceState(workspaceDir);
    const repoManager = new FakeRepoManager(workspaceDir);
    const savedToken = process.env.GITHUB_TOKEN;
    const savedAppId = process.env.GITHUB_APP_ID;
    const savedAppKey = process.env.GITHUB_APP_PRIVATE_KEY_PATH;
    const savedAuthMode = process.env.DEVINTERN_GITHUB_AUTH_MODE;
    const savedAliases = process.env.GITHUB_BOT_ALIASES;
    delete process.env.GITHUB_TOKEN;
    process.env.GITHUB_APP_ID = "123456";
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = "/tmp/custom-app.pem";
    saveRelayState(
      {
        relayUrl: "https://relay.test",
        customerId: "customer-1",
        connectedAt: new Date(0).toISOString(),
        registrations: [
          { kind: "repo", key: "acme/backend", createdAt: Date.now(), lastEventAt: null },
        ],
        relayToken: "drt_test",
      },
      workspaceDir,
    );

    try {
      const acquirers = await buildFleetEventAcquirers({
        config: CONFIG,
        workspaceDir,
        state,
        repoManager,
        searchTasks: async () => ({ tasks: [] }),
        query: "status=todo",
        intervalSeconds: 60,
      });
      expect(acquirers.map((acquirer) => acquirer.name)).toEqual(["relay"]);
      expect(process.env.DEVINTERN_GITHUB_AUTH_MODE).toBe("token-only");
      expect(process.env.GITHUB_BOT_ALIASES?.split(",")).toContain("devintern-ai");
    } finally {
      if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedToken;
      if (savedAppId === undefined) delete process.env.GITHUB_APP_ID;
      else process.env.GITHUB_APP_ID = savedAppId;
      if (savedAppKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
      else process.env.GITHUB_APP_PRIVATE_KEY_PATH = savedAppKey;
      if (savedAuthMode === undefined) delete process.env.DEVINTERN_GITHUB_AUTH_MODE;
      else process.env.DEVINTERN_GITHUB_AUTH_MODE = savedAuthMode;
      if (savedAliases === undefined) delete process.env.GITHUB_BOT_ALIASES;
      else process.env.GITHUB_BOT_ALIASES = savedAliases;
      state.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  test("reconciles mention sweeps when repos are added or removed while running", async () => {
    const workspaceDir = join(
      tmpdir(),
      `ws-sweep-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(workspaceDir, { recursive: true });
    const state = openWorkspaceState(workspaceDir);
    const repoManager = new FakeRepoManager(workspaceDir);
    const savedToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "test-token";

    // No GitHub remotes yet: review poller idles, zero mention sweeps.
    const nonGithub = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[[repos]]
name = "gitlab"
remote = "https://gitlab.com/acme/gitlab.git"

[[repos]]
name = "forgejo"
remote = "https://forgejo.example/acme/forgejo.git"
`);

    // Block all network access: reconciliation starts new sweeps eagerly,
    // and their initial poll must not reach api.github.com in tests.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("network disabled in tests");
    }) as unknown as typeof fetch;

    try {
      const runtime = createWorkerRuntime(nonGithub);
      const intervalChanges: number[] = [];
      const { acquirers, controls } = await buildFleetEvents({
        config: nonGithub,
        workspaceDir,
        state,
        repoManager,
        searchTasks: async () => ({ tasks: [] }),
        query: "status=todo",
        intervalSeconds: 60,
        runtime,
      });

      expect(acquirers.map((acquirer) => acquirer.name)).toEqual([
        "poll:reviews",
        "poll:ci-failures",
        "poll:auto-merge",
      ]);
      expect(controls?.mentionSweepRepos()).toEqual([]);

      // Live reload adds two GitHub repos; reconciling attaches their sweeps
      // without a restart, and they follow later poll_interval changes.
      const MentionSweep = (await import("../src/lib/acquirers/mention-sweep"))
        .MentionSweepAcquirer;
      const updateSpy = spyOn(MentionSweep.prototype, "updateInterval").mockImplementation(
        (seconds: number) => {
          intervalChanges.push(seconds);
        },
      );
      try {
        applyWorkspaceConfig(nonGithub, CONFIG);
        runtime.applyConfig(nonGithub);
        expect(controls?.mentionSweepRepos()).toEqual(["acme/backend", "acme/frontend"]);
        runtime.applyConfig({
          ...nonGithub,
          defaults: { ...nonGithub.defaults, pollIntervalSeconds: 17 },
        });
        expect(intervalChanges).toEqual([17, 17]);

        // Removing a repo stops its sweep on the next reload.
        applyWorkspaceConfig(nonGithub, FRONTEND_ONLY_CONFIG);
        runtime.applyConfig(nonGithub);
        expect(controls?.mentionSweepRepos()).toEqual(["acme/frontend"]);
      } finally {
        updateSpy.mockRestore();
        await runtime.stop();
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedToken;
      state.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe("resolveWorkspaceAutomationContext", () => {
  test("prepares the repository without the legacy whole-run lock", async () => {
    const workspaceDir = join(
      tmpdir(),
      `ws-automation-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const repoManager = new FakeRepoManager(workspaceDir);
    const context = await resolveWorkspaceAutomationContext(
      {
        id: "scheduled",
        enabled: true,
        prompt: "work",
        interval: "1h",
        intervalMs: 3_600_000,
        repo: "backend",
      },
      CONFIG,
      workspaceDir,
      repoManager,
    );

    expect(context?.repo).toBe("backend");
    expect(repoManager.calls).toContain("base:backend");
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("pins occurrence task files to the workspace home", async () => {
    const workspaceDir = join(
      tmpdir(),
      `ws-automation-dir-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const repoManager = new FakeRepoManager(workspaceDir);
    const context = await resolveWorkspaceAutomationContext(
      {
        id: "scheduled",
        enabled: true,
        prompt: "work",
        interval: "1h",
        intervalMs: 3_600_000,
        repo: "backend",
      },
      CONFIG,
      workspaceDir,
      repoManager,
    );

    expect(context?.taskFileDir).toBe(join(workspaceDir, "automations"));
    expect(context?.cwd).toContain(join("worktrees", "backend", "base"));
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("keeps per-repo tracker project-key overrides in the composed environment", async () => {
    const workspaceDir = join(
      tmpdir(),
      `ws-automation-env-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    // This assertion is about the repo-derived pin, so ambient GitLab settings
    // from the developer or CI shell must not leak into it.
    const savedGitLabEnv = new Map<string, string | undefined>();
    for (const key of [
      "GITLAB_PROJECT",
      "GITLAB_BASE_URL",
      "GITLAB_CODE_HOST_URL",
      "GITLAB_CODE_HOST_ALIASES",
    ]) {
      savedGitLabEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    try {
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(join(workspaceDir, ".env"), "JIRA_DEFAULT_PROJECT_KEY=WORKSPACE\n");
      const config = parseWorkspaceConfig(`
[defaults]
tracker = "jira"
task_query = "project = BACKEND"

[[repos]]
name = "backend"
remote = "git@gitlab.com:group/backend.git"
  [repos.env]
  JIRA_DEFAULT_PROJECT_KEY = "BACKEND"
`);
      const repoManager = new FakeRepoManager(workspaceDir);
      const context = await resolveWorkspaceAutomationContext(
        {
          id: "scheduled",
          enabled: true,
          prompt: "work",
          interval: "1h",
          intervalMs: 3_600_000,
          repo: "backend",
        },
        config,
        workspaceDir,
        repoManager,
      );

      expect(context?.env.JIRA_DEFAULT_PROJECT_KEY).toBe("BACKEND");
      expect(context?.env.GITLAB_PROJECT).toBe("group/backend");
    } finally {
      for (const [key, value] of savedGitLabEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  test("applies the entry's harness/model/effort to the occurrence env only", async () => {
    const workspaceDir = join(
      tmpdir(),
      `ws-automation-selection-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const repoManager = new FakeRepoManager(workspaceDir);
    const context = await resolveWorkspaceAutomationContext(
      {
        id: "scheduled",
        enabled: true,
        prompt: "work",
        interval: "1h",
        intervalMs: 3_600_000,
        repo: "backend",
        harness: "codex",
        model: "gpt-5-codex",
        effort: "high",
      },
      CONFIG,
      workspaceDir,
      repoManager,
    );

    expect(context?.env.AGENT_HARNESS).toBe("codex");
    expect(context?.env.AGENT_MODEL).toBe("gpt-5-codex");
    expect(context?.env.AGENT_EFFORT).toBe("high");
    rmSync(workspaceDir, { recursive: true, force: true });
  });
});

describe("worktree sweeping", () => {
  const REPOS: RepoConfig[] = [
    { name: "backend", remote: "https://github.com/acme/backend.git", env: {} },
    { name: "frontend", remote: "https://github.com/acme/frontend.git", env: {} },
  ];

  function fakeSweeper(removedPerRepo: Record<string, string[]>) {
    const swept: Array<{ repo: string; ttlDays: number }> = [];
    return {
      swept,
      repoManager: {
        sweepStaleWorktrees: async (repoName: string, ttlDays: number) => {
          swept.push({ repo: repoName, ttlDays });
          return removedPerRepo[repoName] ?? [];
        },
      } as unknown as RepoManagerLike,
    };
  }

  test("sweepAllWorktrees sweeps every repo and counts removals", async () => {
    const { swept, repoManager } = fakeSweeper({ backend: ["/tmp/wt-a", "/tmp/wt-b"] });

    const removed = await sweepAllWorktrees(REPOS, repoManager, 7);

    expect(removed).toBe(2);
    expect(swept).toEqual([
      { repo: "backend", ttlDays: 7 },
      { repo: "frontend", ttlDays: 7 },
    ]);
  });

  test("startWorktreeSweeper sweeps periodically until cleared", async () => {
    const { swept, repoManager } = fakeSweeper({});

    const timer = startWorktreeSweeper(REPOS, repoManager, 7, 10);
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(swept.length).toBeGreaterThanOrEqual(REPOS.length);
      expect(swept.every((entry) => entry.ttlDays === 7)).toBe(true);
    } finally {
      clearInterval(timer);
    }

    const countAfterClear = swept.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(swept.length).toBe(countAfterClear);
  });

  test("startWorktreeSweeper reads live repos and TTL on every pass", async () => {
    const { swept, repoManager } = fakeSweeper({});
    let repos = [REPOS[0]!];
    let ttlDays = 7;
    const timer = startWorktreeSweeper(
      () => repos,
      repoManager,
      () => ttlDays,
      10,
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      repos = [REPOS[1]!];
      ttlDays = 3;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(swept).toContainEqual({ repo: "backend", ttlDays: 7 });
      expect(swept).toContainEqual({ repo: "frontend", ttlDays: 3 });
    } finally {
      clearInterval(timer);
    }
  });
});

describe("workspace pipeline references", () => {
  const PIPELINE_CONFIG = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"
pipeline_file = "pipelines/default.json"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
pipeline_file = "pipelines/backend.json"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"

[[routing.rules]]
repo = "backend"
labels = ["backend"]

[[routing.rules]]
repo = "frontend"
labels = ["frontend"]
`);

  let workspaceDir: string;
  let state: WorkspaceState;
  let repoManager: FakeRepoManager;
  let runs: Array<{ repo?: string; env: Record<string, string | undefined> }>;

  const makeExecutor = (config = PIPELINE_CONFIG) =>
    createFleetTaskExecutor({
      config,
      workspaceDir,
      skips: state.skips,
      repoManager,
      runTask: async (_taskKey, _args, opts) => {
        runs.push({ repo: opts.env.DEVINTERN_WORKSPACE_REPO, env: opts.env });
        return true;
      },
    });

  beforeEach(() => {
    workspaceDir = join(
      tmpdir(),
      `ws-pipeline-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
    repoManager = new FakeRepoManager(workspaceDir);
    runs = [];
  });

  afterEach(() => {
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("routes each repository its own workspace pipeline reference", async () => {
    const executor = makeExecutor();
    await executor("T-B", toRoutableTask({ key: "T-B", labels: ["backend"], components: [] }));
    await executor("T-F", toRoutableTask({ key: "T-F", labels: ["frontend"], components: [] }));

    const backend = runs.find((run) => run.repo === "backend");
    const frontend = runs.find((run) => run.repo === "frontend");
    expect(backend?.env.DEVINTERN_WORKSPACE_PIPELINE_REPO).toBe(
      join(workspaceDir, "pipelines/backend.json"),
    );
    expect(backend?.env.DEVINTERN_WORKSPACE_PIPELINE_DEFAULT).toBe(
      join(workspaceDir, "pipelines/default.json"),
    );
    expect(frontend?.env.DEVINTERN_WORKSPACE_PIPELINE_REPO).toBeUndefined();
    expect(frontend?.env.DEVINTERN_WORKSPACE_PIPELINE_DEFAULT).toBe(
      join(workspaceDir, "pipelines/default.json"),
    );
  });

  test("a live-reloaded pipeline_file reference applies to subsequent runs", async () => {
    const executor = makeExecutor();
    await executor("T-1", toRoutableTask({ key: "T-1", labels: ["backend"], components: [] }));
    expect(runs[0]?.env.DEVINTERN_WORKSPACE_PIPELINE_REPO).toBe(
      join(workspaceDir, "pipelines/backend.json"),
    );

    const reloaded = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"
pipeline_file = "pipelines/default-v2.json"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
pipeline_file = "pipelines/backend-v2.json"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"

[[routing.rules]]
repo = "backend"
labels = ["backend"]

[[routing.rules]]
repo = "frontend"
labels = ["frontend"]
`);
    applyWorkspaceConfig(PIPELINE_CONFIG, reloaded);
    await executor("T-2", toRoutableTask({ key: "T-2", labels: ["backend"], components: [] }));

    expect(runs[1]?.env.DEVINTERN_WORKSPACE_PIPELINE_REPO).toBe(
      join(workspaceDir, "pipelines/backend-v2.json"),
    );
    expect(runs[1]?.env.DEVINTERN_WORKSPACE_PIPELINE_DEFAULT).toBe(
      join(workspaceDir, "pipelines/default-v2.json"),
    );
  });
});
