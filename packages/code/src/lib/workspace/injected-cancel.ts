/**
 * Cancel a pending ad-hoc ("injected") task, shared by `devintern worker
 * cancel` and the dashboard's `POST /api/tasks/:id/cancel`.
 *
 * The store does the atomic pending → cancelled transition; this module maps
 * its outcome to the one message both surfaces print, so the CLI and the
 * dashboard always agree on wording.
 */

import type {
  InjectedCancelActor,
  InjectedCancelOutcome,
  InjectedTask,
  InjectedTaskStore,
} from "../state/injected-tasks";
import { RunStore } from "../state/run-recorder";
import { settleDeadRunsForTask } from "../worker/dead-run";
import { succeededInjectedClaimRun } from "./injected-task-runs";
import { cleanExitFailureReason, queueClaimSucceeded } from "./queue-failure-reason";

/** What one cancel attempt reported (the `worker cancel --json` object). */
export interface InjectedCancelReport {
  taskKey: string;
  outcome: InjectedCancelOutcome;
  message: string;
  /** The row after the attempt; unset when it was not found. */
  task?: InjectedTask;
}

/** Whether the outcome leaves the row cancelled (exit 0 / HTTP 200). */
export function cancelSucceeded(outcome: InjectedCancelOutcome): boolean {
  return outcome === "cancelled" || outcome === "already_cancelled";
}

/**
 * Who cancelled a row and when, e.g. `by cli at 2026-11-18T10:00:00.000Z
 * (reason: duplicate)`. Empty when the row is not cancelled.
 */
export function describeCancellation(
  task: Pick<InjectedTask, "status" | "cancelledBy" | "finishedAt" | "cancelReason">,
): string {
  if (task.status !== "cancelled") return "";
  const parts = [
    task.cancelledBy ? `by ${task.cancelledBy}` : undefined,
    task.finishedAt !== undefined ? `at ${new Date(task.finishedAt).toISOString()}` : undefined,
  ].filter((part): part is string => part !== undefined);
  const reason = task.cancelReason ? ` (reason: ${task.cancelReason})` : "";
  return `${parts.join(" ")}${reason}`;
}

function outcomeMessage(
  taskKey: string,
  outcome: InjectedCancelOutcome | "not_running",
  task?: InjectedTask,
) {
  switch (outcome) {
    case "cancelled":
      return `Cancelled ${taskKey}`;
    case "already_cancelled": {
      const detail = task ? describeCancellation(task) : "";
      return `${taskKey} already cancelled${detail ? ` ${detail}` : ""}`;
    }
    case "already_started":
      return `${taskKey} already started; retry the cancel to stop the running task`;
    case "already_finished":
      return `${taskKey} already finished (${task?.status ?? "settled"}); nothing to cancel`;
    case "not_running":
      return `${taskKey} is pending, not running; use the pending cancel path`;
    case "not_found":
      return `${taskKey} not found: no ad-hoc task with that key in this workspace`;
  }
}

/**
 * Cancel the pending row named by `taskKey`.
 *
 * @param store - Writable injected-task store
 * @param taskKey - Ad-hoc key (`local-…`)
 * @param options - Audit actor and optional reason
 */
export function cancelInjectedTask(
  store: InjectedTaskStore,
  taskKey: string,
  options: { actor: InjectedCancelActor; reason?: string; now?: number },
): InjectedCancelReport {
  const { outcome, task } = store.cancel(taskKey, options);
  if (cancelSucceeded(outcome) && task) settleDeferredRun(store.path, task);
  // A settled task (done, failed or cancelled) can still have an in_progress run
  // row left by a child whose process died before it could close the row.
  // Cancel is the user's only way to clear it without restarting the worker.
  if (outcome === "already_finished" || outcome === "already_cancelled") {
    settleDeadRunsForTask(
      store.path,
      taskKey,
      options.now !== undefined ? { now: options.now } : {},
    );
  }
  return { taskKey, outcome, message: outcomeMessage(taskKey, outcome, task), task };
}

/**
 * Settle the cancelled task's run if it was left `deferred` (a usage-limit
 * pause backing off). Otherwise the dashboard keeps listing the task as
 * "waiting to retry" and its run claims an automatic retry that never comes.
 * Runs on `already_cancelled` too, so a cancel interrupted between the two
 * writes converges on the next attempt. Best-effort: run recording must never
 * fail the cancel itself.
 */
function settleDeferredRun(dbPath: string, task: InjectedTask): void {
  let runs: RunStore | undefined;
  try {
    runs = new RunStore(dbPath);
    const detail = describeCancellation(task);
    runs.abandonDeferredRun(task.taskKey, `cancelled${detail ? ` ${detail}` : ""}`);
  } catch {
    /* best-effort */
  } finally {
    runs?.close();
  }
}

/**
 * Result of stopping a running task's child (`worker cancel` while running).
 */
export interface RunningCancelReport {
  taskKey: string;
  outcome: InjectedCancelOutcome | "not_running";
  message: string;
  /** The row after the attempt; unset when it was not found. */
  task?: InjectedTask;
}

/**
 * Cancel a running ad-hoc task after its child stopped (or was confirmed dead).
 *
 * The row becomes `cancelled` with the actor and reason, and the task's latest
 * run is finalized `abandoned` with a clear reason. The branch and worktree are
 * untouched, so `worker add --resume <key>` can continue the work later.
 *
 * @param store - Writable injected-task store
 * @param taskKey - Ad-hoc key
 * @param options - Audit actor, optional reason, and the workspace DB for runs
 */
export function cancelRunningInjectedTask(
  store: InjectedTaskStore,
  taskKey: string,
  options: {
    actor: InjectedCancelActor;
    reason?: string;
    /** Workspace DB used to finalize the run record. */
    runDbPath?: string;
    now?: number;
  },
): RunningCancelReport {
  // A run that already succeeded is kept: the child finished (its PR may be
  // open) before the stop arrived, so the row settles `done`, not `cancelled`.
  const current = store.getByTaskKey(taskKey);
  const succeeded =
    current?.status === "running"
      ? succeededInjectedClaimRun(options.runDbPath, current)
      : undefined;
  if (current && succeeded) {
    store.finish(current.id, "done", `run #${succeeded.id} already succeeded before the cancel`);
    const task = store.getByTaskKey(taskKey) ?? current;
    return {
      taskKey,
      outcome: "already_finished",
      message: outcomeMessage(taskKey, "already_finished", task),
      task,
    };
  }
  const result = store.cancelRunning(taskKey, {
    actor: options.actor,
    ...(options.reason ? { reason: options.reason } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (result.outcome === "cancelled" && result.task) {
    finalizeCancelledRun(options.runDbPath, result.task, options);
  }
  return {
    taskKey,
    outcome: result.outcome,
    message: outcomeMessage(taskKey, result.outcome, result.task),
    ...(result.task ? { task: result.task } : {}),
  };
}

/** Finalize the latest run of a cancelled task as abandoned (best-effort). */
export function finalizeCancelledRun(
  dbPath: string | undefined,
  task: InjectedTask,
  options: { actor: InjectedCancelActor; reason?: string },
): void {
  if (!dbPath) return;
  let runs: RunStore | undefined;
  try {
    runs = new RunStore(dbPath);
    runs.cancelRunForTask(task.taskKey, {
      reason: `cancelled by ${options.actor}${options.reason ? `: ${options.reason}` : ""}`,
      notBefore: task.startedAt,
    });
  } catch {
    /* best-effort */
  } finally {
    runs?.close();
  }
}

/** Who asked to stop a running task, and with what note. */
export interface CancelRequestMetadata {
  actor: InjectedCancelActor;
  reason?: string;
  graceMs: number;
}

/**
 * Settle a running row whose child stopped because an operator cancelled it.
 * The row becomes `cancelled` (never `failed`) and the latest run is finalized
 * `abandoned`. Returns false when a concurrent settle already moved the row.
 */
export function settleRunningCancel(
  store: InjectedTaskStore,
  task: InjectedTask,
  cancellation: CancelRequestMetadata,
  runDbPath: string | undefined,
): boolean {
  if (store.isClosed()) return false;
  const cancelled = store.finishCancelled(task.id, {
    actor: cancellation.actor,
    ...(cancellation.reason ? { reason: cancellation.reason } : {}),
  });
  if (!cancelled) return false;
  finalizeCancelledRun(runDbPath, task, cancellation);
  // A claim withdrawn before it started may still have a deferred run from an
  // earlier attempt, which the claim-scoped finalize above does not reach.
  settleDeferredRun(store.path, store.getByTaskKey(task.taskKey) ?? task);
  return true;
}

/**
 * Settle a claim whose run the operator cancelled, in the owning worker.
 *
 * A cancel that lands after the child already succeeded (it exited 0 without
 * a recorded failure, or recorded its run `succeeded` before the stop reached
 * it, e.g. during worktree cleanup) settles `done`: the PR is open and the run
 * says so, and dependents must not be blocked as "cancelled". The CLI then
 * sees the row `done` and answers `already_finished`. Otherwise the row
 * becomes `cancelled` and its run `abandoned`, with the branch kept.
 *
 * @returns How the row settled, or null when a concurrent settle won
 */
function settleCancelledClaim(
  store: InjectedTaskStore,
  task: InjectedTask,
  cancellation: CancelRequestMetadata,
  claim: { runDbPath: string | undefined; queueClaim: string; exitedCleanly: boolean },
): "done" | "cancelled" | null {
  if (store.isClosed()) return null;
  const succeeded =
    (claim.exitedCleanly &&
      cleanExitFailureReason(claim.runDbPath, claim.queueClaim) === undefined) ||
    queueClaimSucceeded(claim.runDbPath, claim.queueClaim);
  if (succeeded) {
    store.finish(task.id, "done");
    return "done";
  }
  return settleRunningCancel(store, task, cancellation, claim.runDbPath) ? "cancelled" : null;
}

/** {@link settleCancelledClaim}, logging how the row settled under the acquirer's name. */
export function settleCancelledAndLog(
  name: string,
  store: InjectedTaskStore,
  task: InjectedTask,
  cancellation: CancelRequestMetadata,
  claim: { runDbPath: string | undefined; queueClaim: string; exitedCleanly: boolean },
): void {
  const settled = settleCancelledClaim(store, task, cancellation, claim);
  if (settled === "done") {
    console.log(
      `✅ [${name}] ${task.taskKey} finished before the cancel took effect; kept as done`,
    );
  } else if (settled === "cancelled") {
    console.log(`⛔ [${name}] ${task.taskKey} cancelled`);
  }
}
