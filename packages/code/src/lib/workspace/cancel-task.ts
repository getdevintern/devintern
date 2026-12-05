/**
 * Shared cancellation of one ad-hoc task, used by `worker cancel` and the
 * dashboard's cancel action.
 *
 * Pending rows are withdrawn in the store. Running rows are stopped by the
 * worker that owns the child through the control mailbox; when no live worker
 * holds the lock, the recorded child pid is probed with the same start-time
 * liveness check startup recovery uses and the row is settled directly.
 */

import { randomUUID } from "node:crypto";

import { errorDetails } from "../cli/error-codes";
import type { ErrorDetails, StepContext } from "../cli/error-codes";
import { LockManager } from "../lock-manager";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedCancelActor, InjectedCancelOutcome } from "../state/injected-tasks";
import { cancelInjectedTask, cancelRunningInjectedTask, cancelSucceeded } from "./injected-cancel";
import { interruptedChildStillRunning } from "./injected-recovery";
import {
  clearWorkerControlStatus,
  clearWorkerControlStatusFile,
  readWorkerControlStatus,
  writeWorkerControlRequest,
} from "../worker/control-request";
import { stopProcessTree } from "../worker/process-group";

/** Outcomes a cancel attempt can report. */
export type CancelTaskOutcome = InjectedCancelOutcome | "cancelling" | "not_running";

export interface CancelTaskResult {
  taskKey: string;
  outcome: CancelTaskOutcome;
  message: string;
  /** The cancelled row was running, so its branch is kept for a later resume. */
  branchKept?: boolean;
}

export interface CancelTaskActionOptions {
  store: InjectedTaskStore;
  workspaceDir: string;
  taskKey: string;
  actor: InjectedCancelActor;
  reason?: string;
  /** Wait for a running child to stop (default true). */
  wait?: boolean;
  /** Upper bound for that wait, in ms (default 60 s; 0 waits without a bound). */
  waitMs?: number;
  pollIntervalMs?: number;
  /** Called with progress lines while waiting (never required). */
  progress?: (message: string) => void;
  /**
   * `--no-wait` on a stale pid: hand the stop to a detached process so the
   * caller can exit at once. Returns false when no detached process started,
   * in which case the stop continues in this process.
   */
  detachStaleStop?: () => boolean;
}

/** Whether the outcome leaves the task cancelled (or a stop accepted). */
export function cancelOutcomeSucceeded(outcome: CancelTaskOutcome): boolean {
  return cancelSucceeded(outcome as InjectedCancelOutcome) || outcome === "cancelling";
}

/**
 * The `errorCode`/`nextSteps` of a cancel that did not succeed. A worker that
 * answered with a failure keeps the `already_*` outcome it reported.
 */
export function cancelFailureDetails(report: CancelTaskResult, steps: StepContext): ErrorDetails {
  const subject = { taskKey: report.taskKey };
  switch (report.outcome) {
    case "not_found":
      return errorDetails("not_found", steps);
    case "already_finished":
      return errorDetails("already_finished", steps, subject);
    case "already_started":
      return errorDetails("conflict", steps, subject);
    default:
      return errorDetails("request_failed", steps, subject);
  }
}

function result(taskKey: string, outcome: CancelTaskOutcome, message: string): CancelTaskResult {
  return { taskKey, outcome, message };
}

/** Default SIGTERM grace when the caller did not bound the wait. */
const DEFAULT_STOP_GRACE_MS = 30_000;

/**
 * Keep the stale-pid stop inside the caller's wait bound. `--timeout 0` means
 * no outer bound, so the normal 30-second grace still applies there.
 */
function boundedGraceMs(waitMs: number | undefined): number {
  if (waitMs === undefined || waitMs === 0) return DEFAULT_STOP_GRACE_MS;
  return Math.min(waitMs, DEFAULT_STOP_GRACE_MS);
}

/** Settle a running row directly when no live worker owns it (a stale pid). */
async function settleWithoutWorker(options: CancelTaskActionOptions): Promise<CancelTaskResult> {
  const { store, taskKey } = options;
  const existing = store.getByTaskKey(taskKey)!;
  options.progress?.(`ℹ️  No live worker; settling ${taskKey} directly.`);
  const settle = async (target: InjectedTaskStore): Promise<CancelTaskResult> => {
    if (existing.childPid !== undefined && interruptedChildStillRunning(existing)) {
      // A short --timeout must not wait through the full default grace period.
      await stopProcessTree(existing.childPid, { graceMs: boundedGraceMs(options.waitMs) });
    }
    const direct = cancelRunningInjectedTask(target, taskKey, {
      actor: options.actor,
      ...(options.reason ? { reason: options.reason } : {}),
      runDbPath: target.path,
    });
    return {
      taskKey,
      outcome: direct.outcome,
      message: direct.message,
      ...(direct.outcome === "cancelled" ? { branchKept: true } : {}),
    };
  };
  if (options.wait === false) {
    // A detached process can outlive the CLI and finish the stop; prefer it so
    // `--no-wait` returns at once. It re-runs the same cancellation without
    // `--no-wait`, so it waits for the child and settles the row.
    if (options.detachStaleStop?.()) {
      return result(taskKey, "cancelling", `Cancellation of ${taskKey} requested.`);
    }
    // No detached process: keep this one alive until the stop finishes. Give
    // the stop its own store because the caller closes its handle on return.
    const detached = new InjectedTaskStore(store.path);
    void settle(detached)
      .catch(() => undefined)
      .finally(() => detached.close());
    return result(taskKey, "cancelling", `Cancellation of ${taskKey} requested.`);
  }
  return settle(store);
}

/** Poll the row and the worker's status file until the cancellation settles. */
async function waitForRunningCancel(
  options: CancelTaskActionOptions,
  id: string,
): Promise<CancelTaskResult> {
  const { store, taskKey } = options;
  const timeoutMs = options.waitMs ?? 60_000;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  const interval = options.pollIntervalMs ?? 500;
  for (;;) {
    const current = store.getByTaskKey(taskKey);
    if (!current) {
      const failure = readWorkerControlStatus(options.workspaceDir, id);
      clearWorkerControlStatus(options.workspaceDir, id);
      return result(taskKey, "not_found", failure?.message ?? `${taskKey} disappeared`);
    }
    if (current.status === "cancelled") {
      clearWorkerControlStatus(options.workspaceDir, id);
      return {
        taskKey,
        outcome: "cancelled",
        message: `Cancelled ${taskKey}${current.cancelReason ? ` (${current.cancelReason})` : ""}; its branch is kept.`,
        branchKept: true,
      };
    }
    const workerStatus = readWorkerControlStatus(options.workspaceDir, id);
    // `done` covers the handler's `already_finished` / `already_cancelled`
    // answers; a row that wins the race settles `done`/`failed` on its own.
    if (workerStatus?.state === "done" || workerStatus?.state === "failed") {
      clearWorkerControlStatus(options.workspaceDir, id);
      return result(
        taskKey,
        (workerStatus.outcome as CancelTaskOutcome) ?? "already_finished",
        workerStatus.message ??
          (workerStatus.state === "failed"
            ? "the worker could not cancel the task"
            : `${taskKey} already finished; nothing to cancel`),
      );
    }
    if (current.status === "done" || current.status === "failed") {
      clearWorkerControlStatus(options.workspaceDir, id);
      return result(
        taskKey,
        "already_finished",
        `${taskKey} already finished (${current.status}); nothing to cancel`,
      );
    }
    if (Date.now() >= deadline) {
      // Keep the request queued: the worker may not have consumed it yet, and
      // removing it here would drop the cancellation while the CLI reports
      // `cancelling`. Only the stale status is cleared; the worker rewrites it
      // when it eventually handles the request.
      clearWorkerControlStatusFile(options.workspaceDir, id);
      return result(
        taskKey,
        "cancelling",
        `Timed out after ${Math.round(timeoutMs / 1_000)}s waiting for ${taskKey} to stop; it is still ${current.status}.`,
      );
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, interval));
  }
}

/** Cancel one ad-hoc task, stopping a running child when needed. */
export async function cancelTaskAction(
  options: CancelTaskActionOptions,
): Promise<CancelTaskResult> {
  const { store, taskKey } = options;
  const existing = store.getByTaskKey(taskKey);
  if (!existing) {
    return result(
      taskKey,
      "not_found",
      `${taskKey} not found: no ad-hoc task with that key in this workspace`,
    );
  }
  if (existing.status !== "running") {
    const direct = cancelInjectedTask(store, taskKey, {
      actor: options.actor,
      ...(options.reason ? { reason: options.reason } : {}),
    });
    return result(taskKey, direct.outcome, direct.message);
  }

  // Durable before anything else: if the worker is draining (its mailbox
  // watcher has stopped) or dies before it reads the request, the next
  // worker's startup recovery still settles the row `cancelled`.
  store.markCancelRequested(taskKey, options.actor, Date.now(), options.reason);
  const lock = LockManager.readLockStatus(options.workspaceDir, ".worker.lock");
  if (lock?.running === false || lock?.pid === undefined) {
    return settleWithoutWorker(options);
  }

  const id = randomUUID();
  const request = {
    id,
    pid: lock.pid,
    requestedAt: Date.now(),
    kind: "cancel-task" as const,
    taskKey,
    actor: options.actor,
    ...(options.reason ? { reason: options.reason } : {}),
  };
  if (!writeWorkerControlRequest(options.workspaceDir, request)) {
    throw new Error("could not write the cancellation request to the workspace");
  }
  options.progress?.(`⏳ Cancelling ${taskKey}; waiting for the worker to stop its child...`);
  if (options.wait === false) {
    return result(taskKey, "cancelling", `Cancellation of ${taskKey} requested.`);
  }
  return waitForRunningCancel(options, id);
}
