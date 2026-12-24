/**
 * Settle runs whose owning job subprocess died without closing its run record.
 *
 * A worker job child (task, automation, review, conflict resolution, CI fix,
 * auto-merge) owns its in-progress run row. When the child closes abnormally
 * (memory limit, signal, or a non-zero exit with no recorded outcome), the
 * parent worker uses these helpers to conditionally fail that row, clear its
 * active step, and release the ticket/checkout locks and review-worktree
 * leases the dead child left behind. The same rule is used by the periodic
 * sweep and by `worker cancel` when a finished task still has an open run.
 */

import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import type { DeadRunSelector, RunMeta, RunRecord, RunStore } from "../state/run-recorder";
import { RunStore as RunStoreClass } from "../state/run-recorder";
import type { RunFailure } from "../state/run-outcome";
import { resolveQueueDbPath } from "../state/webhook-queue";
import {
  currentProcessStartedAt,
  processAliveWithStart,
  processExists,
} from "../utils/process-liveness";
import {
  legacyReviewWorktreeBases,
  reviewWorktreeLeaseDirFor,
} from "../utils/review-worktree-location";
import { reviewWorktreeLeaseDir } from "../utils/review-worktree-lease";
import { locksDir, resolveWorkspaceDir } from "../workspace/paths";
import { jobMemoryLimitReason } from "./job-cgroup";
import type { JobMemoryClose } from "./job-cgroup";
import { isProtocolExitCode } from "./usage-limit-protocol";

/** Generic reason for a run whose process died without a more specific cause. */
export const TASK_PROCESS_DIED_SIGKILL_REASON = "the task process died (SIGKILL)";

/** Failure classification used for a process that died outside the agent's control. */
export const TASK_PROCESS_DIED_FAILURE = { outcomeClass: "agent" } as const;

/**
 * Outcome reason for a job subprocess that closed without settling its run.
 * The memory-limit wording matches the in-process memory check; otherwise the
 * termination signal (or exit code) is named.
 */
export function taskProcessDeathReason(input: {
  memory?: JobMemoryClose;
  signal?: NodeJS.Signals | string | null;
  code?: number | null;
}): string {
  if (input.memory?.exceeded) return jobMemoryLimitReason(input.memory.label);
  if (input.signal) return `the task process died (${input.signal})`;
  if (input.code !== null && input.code !== undefined) {
    return `the task process died (exit code ${input.code})`;
  }
  return TASK_PROCESS_DIED_SIGKILL_REASON;
}

/** Workspace home for a queue database (the shared `<workspace>/state/queue.db` layout). */
function workspaceDirFromDbPath(dbPath: string): string | undefined {
  const stateDir = dirname(dbPath);
  if (!/[/\\]state$/.test(stateDir)) return undefined;
  return dirname(stateDir);
}

function resolveWorkspaceFor(input: {
  workspaceDir?: string;
  env?: Record<string, string | undefined>;
  dbPath?: string;
}): string | undefined {
  if (input.workspaceDir) return input.workspaceDir;
  const envDir = input.env?.DEVINTERN_WORKSPACE_DIR;
  if (envDir) return envDir;
  if (input.dbPath) {
    const derived = workspaceDirFromDbPath(input.dbPath);
    if (derived) return derived;
  }
  return undefined;
}

function readLockPid(path: string): number | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
}

function removeLockIfDead(path: string, deadPid: number | undefined): void {
  const pid = readLockPid(path);
  if (pid === undefined) return;
  if (deadPid !== undefined) {
    if (pid !== deadPid) return;
  } else if (processExists(pid)) {
    return;
  }
  try {
    unlinkSync(path);
  } catch {
    // Already removed or unreadable.
  }
}

/**
 * Remove ticket/checkout/repo locks and review-worktree leases held by a dead
 * child. When `deadPid` is given only locks carrying that pid are removed;
 * without it only locks whose holder is already dead are removed.
 */
export function releaseDeadChildLocks(workspaceDir: string | undefined, deadPid?: number): void {
  if (workspaceDir) {
    const dir = locksDir(workspaceDir);
    const lockDirs = [join(dir, "tasks"), join(dir, "checkouts"), dir];
    for (const lockDir of lockDirs) {
      let names: string[];
      try {
        names = readdirSync(lockDir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".lock") || name === ".worker.lock") continue;
        removeLockIfDead(join(lockDir, name), deadPid);
      }
    }
  }
  const leaseDirs = [
    reviewWorktreeLeaseDir(),
    ...legacyReviewWorktreeBases().map(reviewWorktreeLeaseDirFor),
  ];
  for (const leaseDir of leaseDirs) {
    let names: string[];
    try {
      names = readdirSync(leaseDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      removeLockIfDead(join(leaseDir, name), deadPid);
    }
  }
}

export interface SettleDeadRunInput {
  /** Queue database; defaults to the shared workspace DB. */
  dbPath?: string;
  workspaceDir?: string;
  env?: Record<string, string | undefined>;
  selector: DeadRunSelector;
  reason: string;
  failure?: RunFailure;
  /** Spawned child pid, for releasing locks when the run row has no owner. */
  childPid?: number;
  now?: number;
  notify?: boolean;
  /**
   * Record a failed run with this metadata when the child left no run row at
   * all (it died before creating one), so the failure is not invisible.
   */
  recordIfMissing?: RunMeta;
}

/**
 * Settle the run of a job subprocess that just closed, using the close's
 * memory/signal/exit information for the reason and the spawn time for the
 * task/PR-key selector. A child that exited with a protocol code (usage limit,
 * harness unavailable, deferred, ...) did not die: its run is left for the
 * parent, which may continue the job on another harness.
 */
export function settleJobChildClose(input: {
  env?: Record<string, string | undefined>;
  selector: Omit<DeadRunSelector, "spawnedAt" | "closedAt">;
  spawnedAt: number;
  childPid?: number;
  memory?: JobMemoryClose;
  signal?: string | null;
  code?: number | null;
  /** Override the process-death reason (for example a timed-out job). */
  reason?: string;
  /** Run metadata to record when the child failed before creating its run. */
  recordIfMissing?: RunMeta;
}): RunRecord | null {
  if (!input.signal && isProtocolExitCode(input.code)) return null;
  return settleDeadRun({
    env: input.env,
    selector: { ...input.selector, spawnedAt: input.spawnedAt, closedAt: Date.now() },
    reason:
      input.reason ??
      taskProcessDeathReason({
        memory: input.memory,
        signal: input.signal,
        code: input.code,
      }),
    failure: TASK_PROCESS_DIED_FAILURE,
    ...(input.childPid !== undefined ? { childPid: input.childPid } : {}),
    // A clean exit never records a missing run: it just had nothing to record.
    ...(input.recordIfMissing && (input.signal || input.code !== 0)
      ? { recordIfMissing: input.recordIfMissing }
      : {}),
  });
}

/**
 * Conditionally fail the in-progress run created by a job spawn that just
 * closed, then release the dead child's locks/leases. Never throws into the
 * caller's job loop.
 *
 * @returns The settled run, or null when the run was already terminal/absent.
 */
export function settleDeadRun(input: SettleDeadRunInput): RunRecord | null {
  const dbPath = input.dbPath ?? input.env?.WEBHOOK_QUEUE_DB ?? resolveQueueDbPath();
  if (!existsSync(dbPath)) return null;
  const workspaceDir = resolveWorkspaceFor({
    workspaceDir: input.workspaceDir,
    env: input.env,
    dbPath,
  });
  let store: RunStore | undefined;
  try {
    store = new RunStoreClass(dbPath);
    const settled = store.settleInProgressRun({
      selector: input.selector,
      reason: input.reason,
      failure: input.failure,
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.notify !== undefined ? { notify: input.notify } : {}),
    });
    if (!settled) {
      if (!input.recordIfMissing || store.hasRunForSpawn(input.selector)) return null;
      const id = store.createRun(input.recordIfMissing);
      store.finishRun(id, "failed", input.reason, {
        failure: input.failure ?? { outcomeClass: "agent" },
      });
      releaseDeadChildLocks(workspaceDir, input.childPid);
      return store.getRun(id);
    }
    releaseDeadChildLocks(workspaceDir, input.childPid ?? settled.ownerPid);
    return settled;
  } catch (error) {
    console.warn(`⚠️  Could not settle dead run: ${(error as Error).message}`);
    return null;
  } finally {
    try {
      store?.close();
    } catch {
      // Best-effort recorder cleanup.
    }
  }
}

/** Point a parent-created run at the job child process that now owns it. */
export function recordRunChildOwner(
  runId: number | undefined,
  pid: number | undefined,
  env: Record<string, string | undefined> = process.env,
  startedAt: number = Date.now(),
): void {
  if (runId === undefined || pid === undefined) return;
  setRunOwner(runId, { pid, startedAt }, env);
}

/**
 * Take a parent-created run back once its job child closed. The parent still
 * has to record the outcome, or continue on another harness; without this the
 * sweep would see a dead owner and fail the run in between.
 */
export function reclaimRunFromChild(
  runId: number | undefined,
  env: Record<string, string | undefined> = process.env,
): void {
  if (runId === undefined) return;
  setRunOwner(runId, { pid: process.pid, startedAt: currentProcessStartedAt() }, env);
}

/** Best-effort ownership marker: a failed write must not disturb the job. */
function setRunOwner(
  runId: number,
  owner: { pid: number; startedAt: number | undefined },
  env: Record<string, string | undefined>,
): void {
  const dbPath = env.WEBHOOK_QUEUE_DB ?? resolveQueueDbPath();
  if (!existsSync(dbPath)) return;
  let store: RunStore | undefined;
  try {
    store = new RunStoreClass(dbPath);
    store.setRunOwnerProcess(runId, owner.pid, owner.startedAt);
  } catch {
    // The close handler still settles the run.
  } finally {
    try {
      store?.close();
    } catch {
      // Ignore close failures.
    }
  }
}

function hasLiveOwner(run: RunRecord): boolean {
  return run.ownerPid !== undefined && processAliveWithStart(run.ownerPid, run.ownerStartedAt);
}

/**
 * In-progress runs without a live owner. With `suspects`, only those the
 * previous call already reported; `suspects` then holds this call's finds.
 */
function confirmedDeadRuns(store: RunStore, suspects: Set<number> | undefined): RunRecord[] {
  const dead = store
    .listRuns({ status: "in_progress", limit: 10_000 })
    .filter((run) => !hasLiveOwner(run));
  if (!suspects) return dead;
  const confirmed = dead.filter((run) => suspects.has(run.id));
  suspects.clear();
  for (const run of dead) suspects.add(run.id);
  return confirmed;
}

/**
 * Fail every in-progress run with no live owner process. Used by the running
 * worker's periodic sweep so a dead child's row cannot stay active until the
 * next restart. A live owner (including a foreground CLI run in the same DB)
 * is skipped.
 *
 * With `suspects`, a run is settled only when the previous sweep already found
 * its owner dead. A cancel or a close handler that is still recording the
 * outcome then gets one interval to finish.
 */
export function sweepDeadRuns(
  options: {
    dbPath?: string;
    workspaceDir?: string;
    now?: number;
    /** Run ids the previous sweep found without a live owner; updated in place. */
    suspects?: Set<number>;
    log?: (message: string) => void;
    warn?: (message: string) => void;
  } = {},
): number {
  const dbPath = options.dbPath ?? resolveQueueDbPath();
  if (!existsSync(dbPath)) return 0;
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;
  const workspaceDir =
    options.workspaceDir ??
    (options.dbPath ? workspaceDirFromDbPath(options.dbPath) : undefined) ??
    resolveWorkspaceDir();
  let store: RunStore | undefined;
  let settledCount = 0;
  try {
    store = new RunStoreClass(dbPath);
    for (const run of confirmedDeadRuns(store, options.suspects)) {
      try {
        const settled = store.settleInProgressRun({
          selector: { runId: run.id },
          reason: TASK_PROCESS_DIED_SIGKILL_REASON,
          failure: TASK_PROCESS_DIED_FAILURE,
          ...(options.now !== undefined ? { now: options.now } : {}),
        });
        if (!settled) continue;
        settledCount += 1;
        releaseDeadChildLocks(workspaceDir, run.ownerPid);
        log(
          `🧹 [fleet] settled run #${run.id} whose process died (owner pid ${run.ownerPid ?? "unknown"})`,
        );
      } catch (error) {
        warn(`⚠️  Could not settle dead run #${run.id}: ${(error as Error).message}`);
      }
    }
  } catch (error) {
    warn(`⚠️  Dead-run sweep failed: ${(error as Error).message}`);
  } finally {
    try {
      store?.close();
    } catch {
      // Ignore close failures.
    }
  }
  return settledCount;
}

/**
 * Settle a finished task's still-open `in_progress` run when no process owns
 * it. Used by `worker cancel` on a task that already settled; a live process
 * (for example a foreground run) leaves the row untouched.
 */
export function settleDeadRunsForTask(
  dbPath: string | undefined,
  taskKey: string,
  options: { workspaceDir?: string; now?: number; env?: Record<string, string | undefined> } = {},
): number[] {
  if (!dbPath || !existsSync(dbPath)) return [];
  const workspaceDir =
    options.workspaceDir ?? options.env?.DEVINTERN_WORKSPACE_DIR ?? workspaceDirFromDbPath(dbPath);
  let store: RunStore | undefined;
  const settledIds: number[] = [];
  try {
    store = new RunStoreClass(dbPath);
    for (const run of store.listRuns({ taskKey, status: "in_progress", limit: 1_000 })) {
      if (hasLiveOwner(run)) continue;
      const settled = store.settleInProgressRun({
        selector: { runId: run.id },
        reason: TASK_PROCESS_DIED_SIGKILL_REASON,
        failure: TASK_PROCESS_DIED_FAILURE,
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      if (!settled) continue;
      settledIds.push(run.id);
      releaseDeadChildLocks(workspaceDir, run.ownerPid);
    }
  } catch {
    // Best-effort: cancel must still answer with the task's settled outcome.
  } finally {
    try {
      store?.close();
    } catch {
      // Ignore close failures.
    }
  }
  return settledIds;
}
