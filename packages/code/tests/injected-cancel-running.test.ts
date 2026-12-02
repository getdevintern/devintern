import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { InjectedTaskAcquirer } from "../src/lib/workspace/injected-acquirer";
import { cancelRunningInjectedTask } from "../src/lib/workspace/injected-cancel";
import { cancelTaskAction } from "../src/lib/workspace/cancel-task";
import { runWorkerAdd } from "../src/lib/workspace/add-command";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";
import { readProcessStartTime } from "../src/lib/workspace/injected-recovery";
import { handleWorkerControlRequest } from "../src/lib/worker/control-handler";
import { processGroupAlive, stopProcessGroup } from "../src/lib/worker/process-group";

const WORKSPACE_TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

let dir: string;
let dbPath: string;
let spawned: number[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "injected-cancel-running-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  dbPath = workspaceDbPath(dir);
  spawned = [];
});

afterEach(() => {
  for (const pid of spawned) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  rmSync(dir, { recursive: true, force: true });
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

describe("stopProcessGroup", () => {
  test("SIGKILL follows SIGTERM only after the grace period", async () => {
    const pid = spawnStubbornGroup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(processGroupAlive(pid)).toBe(true);
    const started = Date.now();
    const stopped = await stopProcessGroup(pid, { graceMs: 300 });
    const elapsed = Date.now() - started;
    expect(stopped).toBe(true);
    expect(processGroupAlive(pid)).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(250);
  });

  test("a process group that exits on SIGTERM stops without waiting", async () => {
    const pid = spawnTerminatingGroup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    expect(await stopProcessGroup(pid, { graceMs: 5_000 })).toBe(true);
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
      expect(report.outcome).toBe("cancelled");
      expect(runs.getRun(runId)!.status).toBe("succeeded");
    } finally {
      runs.close();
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
});
