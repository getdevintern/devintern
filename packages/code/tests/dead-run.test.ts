import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAutoMergeViaCli } from "../src/lib/acquirers/auto-merge-cli";
import { runResolveConflictsViaCli } from "../src/lib/acquirers/review-cli";
import { runTaskViaCli } from "../src/lib/acquirers/run-task-cli";
import type { AutoMergePolicy } from "../src/lib/review/auto-merge";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { cancelTaskAction } from "../src/lib/workspace/cancel-task";
import {
  settleDeadRun,
  settleDeadRunsForTask,
  sweepDeadRuns,
  taskProcessDeathReason,
  TASK_PROCESS_DIED_FAILURE,
  TASK_PROCESS_DIED_SIGKILL_REASON,
} from "../src/lib/worker/dead-run";
import { processAliveWithStart } from "../src/lib/utils/process-liveness";
import { abandonStoppedRun } from "../src/lib/workspace/fleet-run-records";
import { cancelInjectedTask } from "../src/lib/workspace/injected-cancel";
import { QUEUE_CLAIM_ENV } from "../src/lib/workspace/queue-failure-reason";
import { workspaceDbPath } from "../src/lib/workspace/paths";

const RUN_RECORDER = join(import.meta.dir, "../src/lib/state/run-recorder.ts");

// On Linux a child that dies from a core-generating signal (SIGSEGV) must set
// PR_SET_DUMPABLE=0 first, or systemd-coredump stores a core and fires its
// crash notification even when core_pattern is a pipe. Other platforms have no
// prctl, so the child just raises the signal there.
const LINUX_PRCTL_IMPORT =
  process.platform === "linux" ? 'import { dlopen, FFIType } from "bun:ffi";\n' : "";
const LINUX_DISABLE_CORE_DUMPS =
  process.platform === "linux"
    ? `  const libc = dlopen("libc.so.6", {
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  });
  if (libc.symbols.prctl(4, 0, 0, 0, 0) !== 0) {
    throw new Error("prctl(PR_SET_DUMPABLE, 0) failed");
  }
`
    : "";

let dir: string;
let workspaceDir: string;
let dbPath: string;
let script: string;

function childScript(mode: string): string {
  const path = join(dir, `job-${mode}.ts`);
  writeFileSync(
    path,
    `${LINUX_PRCTL_IMPORT}import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RunStore } from ${JSON.stringify(RUN_RECORDER)};
const taskKey = process.argv[2] ?? "TASK-1";
const queueClaim = process.env.DEVINTERN_QUEUE_CLAIM;
const store = new RunStore();
const id = store.createRun({ origin: "local", taskKey, ...(queueClaim ? { queueClaim } : {}) });
store.startStep(id, "implement");
const locks = join(process.env.DEVINTERN_WORKSPACE_DIR ?? ".", "locks", "tasks");
mkdirSync(locks, { recursive: true });
writeFileSync(join(locks, taskKey + ".lock"), JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }));
store.close();
const mode = process.env.E2E_JOB_MODE ?? "sleep";
if (mode === "sigkill") process.kill(process.pid, "SIGKILL");
if (mode === "segv") {
${LINUX_DISABLE_CORE_DUMPS}  process.kill(process.pid, "SIGSEGV");
}
if (mode === "sigterm") process.kill(process.pid, "SIGTERM");
if (mode === "exit") process.exit(9);
if (mode === "protocol") process.exit(75);
if (mode === "succeed" || mode === "fail") {
  const after = new RunStore();
  after.finishRun(id, mode === "succeed" ? "succeeded" : "failed", mode === "succeed" ? "all good" : "boom");
  after.close();
  process.exit(mode === "succeed" ? 0 : 1);
}
setInterval(() => {}, 1000);
`,
  );
  return path;
}

function childEnv(mode: string, extra: Record<string, string> = {}) {
  return {
    ...process.env,
    WEBHOOK_QUEUE_DB: dbPath,
    DEVINTERN_WORKSPACE_DIR: workspaceDir,
    [QUEUE_CLAIM_ENV]: "claim-1",
    E2E_JOB_MODE: mode,
    ...extra,
  };
}

async function waitForRun(
  predicate: (store: RunStore) => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(dbPath)) {
      const store = new RunStore(dbPath, { readonly: true });
      try {
        if (predicate(store)) return;
      } catch {
        // Schema may not exist yet.
      } finally {
        store.close();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for the child run");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dead-run-test-"));
  workspaceDir = join(dir, "workspace");
  mkdirSync(join(workspaceDir, "state"), { recursive: true });
  dbPath = workspaceDbPath(workspaceDir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("taskProcessDeathReason", () => {
  test("uses the job memory limit wording and the signal otherwise", () => {
    expect(taskProcessDeathReason({ memory: { exceeded: true, label: "19.4 GB" } })).toBe(
      "agent exceeded the job memory limit (19.4 GB)",
    );
    expect(taskProcessDeathReason({ signal: "SIGKILL" })).toBe("the task process died (SIGKILL)");
    expect(taskProcessDeathReason({ signal: "SIGSEGV" })).toBe("the task process died (SIGSEGV)");
    expect(taskProcessDeathReason({ code: 3 })).toBe("the task process died (exit code 3)");
  });

  test("settling a run stores the memory reason, failure class, and clears active step", () => {
    const store = new RunStore(dbPath);
    const id = store.createRun({ origin: "task", taskKey: "MEM-1" });
    store.startStep(id, "implement");
    store.close();

    const settled = settleDeadRun({
      dbPath,
      workspaceDir,
      selector: { taskKey: "MEM-1", spawnedAt: Date.now() - 1_000 },
      reason: taskProcessDeathReason({ memory: { exceeded: true, label: "19.4 GB" } }),
      failure: TASK_PROCESS_DIED_FAILURE,
    });
    expect(settled?.status).toBe("failed");
    expect(settled?.outcomeReason).toBe("agent exceeded the job memory limit (19.4 GB)");
    expect(settled?.outcomeClass).toBe("agent");
    expect(settled?.stepActive).toBe(false);
  });
});

describe("worker settlement on child close", () => {
  test("a child that records an in_progress run then dies from SIGKILL is settled failed", async () => {
    script = childScript("sigkill");
    const taskKey = "DEV-1";
    const ok = await runTaskViaCli(taskKey, [], {
      entrypoint: script,
      env: childEnv("sigkill"),
    });
    expect(ok).toBe(false);

    const store = new RunStore(dbPath);
    try {
      const runs = store.listRuns({ taskKey });
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: "failed",
        outcomeReason: TASK_PROCESS_DIED_SIGKILL_REASON,
        outcomeClass: "agent",
        stepActive: false,
      });
    } finally {
      store.close();
    }
    // The dead child's ticket lock was released.
    expect(existsSync(join(workspaceDir, "locks/tasks", `${taskKey}.lock`))).toBe(false);
  });

  test("a child that dies from SIGSEGV is settled failed without dumping core", async () => {
    const segvScript = childScript("segv");
    await runTaskViaCli("SEGV-1", [], { entrypoint: segvScript, env: childEnv("segv") });

    const store = new RunStore(dbPath);
    try {
      expect(store.listRuns({ taskKey: "SEGV-1" })[0]).toMatchObject({
        status: "failed",
        outcomeReason: "the task process died (SIGSEGV)",
      });
    } finally {
      store.close();
    }
  });

  test("another signal and a non-zero exit without a recorded outcome are settled too", async () => {
    const signalScript = childScript("sigterm");
    await runTaskViaCli("SIGNAL-1", [], { entrypoint: signalScript, env: childEnv("sigterm") });
    const exitScript = childScript("exit");
    await runTaskViaCli("EXIT-1", [], { entrypoint: exitScript, env: childEnv("exit") });

    const store = new RunStore(dbPath);
    try {
      expect(store.listRuns({ taskKey: "SIGNAL-1" })[0]).toMatchObject({
        status: "failed",
        outcomeReason: "the task process died (SIGTERM)",
      });
      expect(store.listRuns({ taskKey: "EXIT-1" })[0]).toMatchObject({
        status: "failed",
        outcomeReason: "the task process died (exit code 9)",
      });
    } finally {
      store.close();
    }
  });

  test("a protocol exit is not a death: the run is left for the parent", async () => {
    const protocolScript = childScript("protocol");
    await runTaskViaCli("LIMIT-1", [], { entrypoint: protocolScript, env: childEnv("protocol") });

    const store = new RunStore(dbPath);
    try {
      expect(store.listRuns({ taskKey: "LIMIT-1" })[0]?.status).toBe("in_progress");
    } finally {
      store.close();
    }
  });

  test("a status the child already recorded wins", async () => {
    const succeedScript = childScript("succeed");
    expect(
      await runTaskViaCli("OK-1", [], { entrypoint: succeedScript, env: childEnv("succeed") }),
    ).toBe(true);
    const failScript = childScript("fail");
    expect(
      await runTaskViaCli("FAIL-1", [], { entrypoint: failScript, env: childEnv("fail") }),
    ).toBe(false);

    const store = new RunStore(dbPath);
    try {
      expect(store.listRuns({ taskKey: "OK-1" })[0]).toMatchObject({
        status: "succeeded",
        outcomeReason: "all good",
      });
      expect(store.listRuns({ taskKey: "FAIL-1" })[0]).toMatchObject({
        status: "failed",
        outcomeReason: "boom",
      });
    } finally {
      store.close();
    }
  });

  test("a cancel-aborted child leaves its run untouched for cancel recovery", async () => {
    script = childScript("sleep");
    const controller = new AbortController();
    const resultPromise = runTaskViaCli("CANCEL-1", [], {
      entrypoint: script,
      env: childEnv("sleep"),
      signal: controller.signal,
    });
    await waitForRun((store) => store.listRuns({ taskKey: "CANCEL-1" }).length > 0);
    controller.abort({ cancelGraceMs: 200 });
    expect(await resultPromise).toBe("interrupted");

    const store = new RunStore(dbPath);
    try {
      expect(store.listRuns({ taskKey: "CANCEL-1" })[0]?.status).toBe("in_progress");
    } finally {
      store.close();
    }
  });

  test("a shutdown-drain child leaves its run untouched", async () => {
    script = childScript("sleep");
    let pid: number | undefined;
    const resultPromise = runTaskViaCli("DRAIN-1", [], {
      entrypoint: script,
      env: childEnv("sleep"),
      isDraining: () => true,
      onChildSpawn: (childPid) => {
        pid = childPid;
      },
    });
    await waitForRun((store) => store.listRuns({ taskKey: "DRAIN-1" }).length > 0);
    expect(pid).toBeDefined();
    process.kill(pid!, "SIGTERM");
    expect(await resultPromise).toBe("interrupted");

    const store = new RunStore(dbPath);
    try {
      expect(store.listRuns({ taskKey: "DRAIN-1" })[0]?.status).toBe("in_progress");
    } finally {
      store.close();
    }
  });
});

describe("runs the worker created for its child", () => {
  const policy = { method: "squash", review: true, safePaths: [], denyPaths: [] };
  const jobs = {
    "auto-merge": (entrypoint: string, runId: number, harnessPin?: string) =>
      runAutoMergeViaCli("acme/widgets", 7, {
        entrypoint,
        runId,
        expectedHeadSha: "abc123",
        policy: policy as unknown as AutoMergePolicy,
        env: childEnv("parent-owned"),
        ...(harnessPin ? { harnessPin } : {}),
      }),
    "resolve-conflicts": (entrypoint: string, runId: number, harnessPin?: string) =>
      runResolveConflictsViaCli("acme/widgets", 7, {
        entrypoint,
        runId,
        env: childEnv("parent-owned"),
        ...(harnessPin ? { harnessPin } : {}),
      }),
  };

  function seedParentRun(): number {
    const store = new RunStore(dbPath);
    try {
      return store.createRun({ origin: "conflict_resolution", repo: "acme/widgets", prNumber: 7 });
    } finally {
      store.close();
    }
  }

  function readRun(id: number) {
    const store = new RunStore(dbPath);
    try {
      return store.getRun(id);
    } finally {
      store.close();
    }
  }

  for (const [name, start] of Object.entries(jobs)) {
    for (const code of [2, 4, 75, 77, 78]) {
      test(`${name}: exit ${code} leaves the run open and owned by the worker`, async () => {
        const runId = seedParentRun();
        const entrypoint = join(dir, "exit.ts");
        writeFileSync(entrypoint, `process.exit(${code});`);
        await start(entrypoint, runId, "claude-code");
        expect(readRun(runId)).toMatchObject({ status: "in_progress", ownerPid: process.pid });

        // The worker may still be posting the result: neither sweep fails the run.
        const suspects = new Set<number>();
        for (let i = 0; i < 2; i++) {
          sweepDeadRuns({ dbPath, workspaceDir, suspects, log: () => undefined });
        }
        expect(readRun(runId)?.status).toBe("in_progress");
      });
    }

    test(`${name}: a killed child settles the run as failed`, async () => {
      const runId = seedParentRun();
      const entrypoint = join(dir, "killed.ts");
      writeFileSync(
        entrypoint,
        'process.kill(process.pid, "SIGKILL");\nsetInterval(() => {}, 1000);',
      );
      expect(await start(entrypoint, runId)).toMatchObject({ outcome: "failed" });
      expect(readRun(runId)).toMatchObject({
        status: "failed",
        outcomeReason: TASK_PROCESS_DIED_SIGKILL_REASON,
      });
    });

    test(`${name}: the child owns the run while it works`, async () => {
      const runId = seedParentRun();
      const entrypoint = join(dir, "owner.ts");
      const seen = join(dir, "owner.txt");
      writeFileSync(
        entrypoint,
        `import { writeFileSync } from "node:fs";
import { RunStore } from ${JSON.stringify(RUN_RECORDER)};
const store = new RunStore();
writeFileSync(${JSON.stringify(seen)}, String(store.getRun(${runId})?.ownerPid === process.pid));
store.close();
`,
      );
      await start(entrypoint, runId);
      expect(readFileSync(seen, "utf8")).toBe("true");
    });
  }
});

describe("run selection", () => {
  test("an older run before the spawn and a newer run after it are never settled", async () => {
    const store = new RunStore(dbPath);
    try {
      const older = store.createRun({ origin: "task", taskKey: "TASK-1" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const spawnedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const target = store.createRun({ origin: "task", taskKey: "TASK-1" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const closedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const newer = store.createRun({ origin: "task", taskKey: "TASK-1" });

      const settled = settleDeadRun({
        dbPath,
        workspaceDir,
        selector: { taskKey: "TASK-1", spawnedAt, closedAt },
        reason: TASK_PROCESS_DIED_SIGKILL_REASON,
        failure: TASK_PROCESS_DIED_FAILURE,
      });
      expect(settled?.id).toBe(target);
      // Make the target terminal and verify the selector picks the terminal
      // target rather than settling a newer in-progress run in the window.
      const terminalTarget = store.createRun({ origin: "task", taskKey: "TASK-2" });
      store.finishRun(terminalTarget, "succeeded", "done");
      const newerOther = store.createRun({ origin: "task", taskKey: "TASK-2" });
      const ignored = settleDeadRun({
        dbPath,
        workspaceDir,
        selector: { taskKey: "TASK-2", spawnedAt: spawnedAt - 10, closedAt: Date.now() + 1_000 },
        reason: TASK_PROCESS_DIED_SIGKILL_REASON,
        failure: TASK_PROCESS_DIED_FAILURE,
      });
      expect(ignored).toBeNull();
      expect(store.getRun(newerOther)?.status).toBe("in_progress");
      expect(store.getRun(older)?.status).toBe("in_progress");
      expect(store.getRun(newer)?.status).toBe("in_progress");
    } finally {
      store.close();
    }
  });

  test("sweep settles dead owners and ignores a live child", () => {
    const store = new RunStore(dbPath);
    try {
      const dead = spawnSync("/bin/true").pid!;
      const deadRun = store.createRun({
        origin: "task",
        taskKey: "DEAD-1",
        ownerPid: dead,
      });
      const liveRun = store.createRun({
        origin: "task",
        taskKey: "LIVE-1",
        ownerPid: process.pid,
      });
      // Requested from the test process; settleDeadRunsForTask must also skip
      // the live owner on a finished task.
      expect(settleDeadRunsForTask(dbPath, "LIVE-1", { workspaceDir })).toEqual([]);
      expect(store.getRun(liveRun)?.status).toBe("in_progress");

      const count = sweepDeadRuns({ dbPath, workspaceDir, log: () => undefined });
      expect(count).toBe(1);
      expect(store.getRun(deadRun)).toMatchObject({
        status: "failed",
        outcomeReason: TASK_PROCESS_DIED_SIGKILL_REASON,
        outcomeClass: "agent",
      });
      expect(store.getRun(liveRun)?.status).toBe("in_progress");
    } finally {
      store.close();
    }
  });
});

test("a process's start time does not depend on the host's time zone", () => {
  // bun test runs in UTC while `ps` follows the host's zone.
  const child = spawn("sleep", ["5"]);
  try {
    expect(processAliveWithStart(child.pid!, Date.now())).toBe(true);
    expect(processAliveWithStart(child.pid!, Date.now() - 3_600_000)).toBe(false);
  } finally {
    child.kill("SIGKILL");
  }
});

describe("sweep confirmation", () => {
  test("a dead owner is failed on the second sweep, not the first", () => {
    const store = new RunStore(dbPath);
    try {
      const ownerPid = spawnSync("/bin/true").pid!;
      const settling = store.createRun({ origin: "task", taskKey: "GRACE-1", ownerPid });
      const dead = store.createRun({ origin: "task", taskKey: "GRACE-2", ownerPid });
      const suspects = new Set<number>();
      const sweep = () => sweepDeadRuns({ dbPath, workspaceDir, suspects, log: () => undefined });

      expect(sweep()).toBe(0);
      // The cancel or close handler records its outcome between the sweeps.
      store.finishRun(settling, "abandoned", "cancelled");
      expect(sweep()).toBe(1);
      expect(store.getRun(settling)?.status).toBe("abandoned");
      expect(store.getRun(dead)?.status).toBe("failed");
    } finally {
      store.close();
    }
  });
});

test("recording a stopped run never throws when the database cannot be opened", () => {
  const blocked = join(dir, "not-a-directory");
  writeFileSync(blocked, "");
  expect(() => abandonStoppedRun(join(blocked, "queue.db"), "STOP-1", 0)).not.toThrow();
});

describe("cancel settles a dead open run on a finished task", () => {
  test("an already cancelled task's dead run is settled too", () => {
    const taskFile = join(dir, "cancelled.md");
    writeFileSync(taskFile, "prompt");
    const store = new InjectedTaskStore(dbPath);
    const runs = new RunStore(dbPath);
    try {
      store.enqueue({
        taskKey: "local-cancelled",
        repo: "backend",
        title: "t",
        body: "body",
        taskFile,
      });
      expect(cancelInjectedTask(store, "local-cancelled", { actor: "cli" }).outcome).toBe(
        "cancelled",
      );
      const deadRun = runs.createRun({
        origin: "local",
        taskKey: "local-cancelled",
        ownerPid: spawnSync("/bin/true").pid!,
      });
      expect(cancelInjectedTask(store, "local-cancelled", { actor: "cli" }).outcome).toBe(
        "already_cancelled",
      );
      expect(runs.getRun(deadRun)?.status).toBe("failed");
    } finally {
      runs.close();
      store.close();
    }
  });

  function seedFinished(key: string): void {
    const taskFile = join(dir, `${key}.md`);
    writeFileSync(taskFile, "prompt");
    const store = new InjectedTaskStore(dbPath);
    try {
      const task = store.enqueue({
        taskKey: key,
        repo: "backend",
        title: key,
        body: "body",
        taskFile,
      }).task;
      store.claimNext();
      store.finish(task.id, "failed", "child died");
    } finally {
      store.close();
    }
  }

  test("a dead owner's in_progress run is settled while a live one is left alone", async () => {
    seedFinished("local-dead");
    seedFinished("local-live");
    const runs = new RunStore(dbPath);
    const deadPid = spawnSync("/bin/true").pid!;
    const deadRun = runs.createRun({
      origin: "local",
      taskKey: "local-dead",
      ownerPid: deadPid,
    });
    const liveRun = runs.createRun({
      origin: "local",
      taskKey: "local-live",
      ownerPid: process.pid,
    });
    runs.close();

    const store = new InjectedTaskStore(dbPath);
    try {
      const dead = await cancelTaskAction({
        store,
        workspaceDir,
        taskKey: "local-dead",
        actor: "cli",
      });
      expect(dead.outcome).toBe("already_finished");
      const live = await cancelTaskAction({
        store,
        workspaceDir,
        taskKey: "local-live",
        actor: "cli",
      });
      expect(live.outcome).toBe("already_finished");
    } finally {
      store.close();
    }
    const check = new RunStore(dbPath);
    try {
      expect(check.getRun(deadRun)).toMatchObject({
        status: "failed",
        outcomeReason: TASK_PROCESS_DIED_SIGKILL_REASON,
      });
      expect(check.getRun(liveRun)?.status).toBe("in_progress");
    } finally {
      check.close();
    }
  });
});
