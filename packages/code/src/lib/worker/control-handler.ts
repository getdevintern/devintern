/**
 * Worker-side execution of control requests (`worker cancel` on a running
 * task, `worker harness clear-limit`).
 *
 * The watcher reads the mailbox, skips requests addressed to another pid, and
 * calls {@link handleWorkerControlRequest}. This handler owns the decisions:
 * the owning worker aborts its child and lets the acquirer settle the row; a
 * stale child from a dead worker is stopped directly with the same pid and
 * start-time liveness probe injected recovery uses.
 */

import { Database } from "bun:sqlite";

import { notifyHarnessLimitChanged } from "../notifications/harness-events";
import type { InjectedCancelActor, InjectedTaskStore } from "../state/injected-tasks";
import type { WorkerFailover } from "./failover";
import type {
  ClearHarnessLimitControlRequest,
  CancelTaskControlRequest,
  WorkerControlRequest,
  WorkerControlStatus,
} from "./control-request";
import { interruptedChildStillRunning } from "../workspace/injected-recovery";
import { cancelInjectedTask, cancelRunningInjectedTask } from "../workspace/injected-cancel";
import { settleDeadRunsForTask } from "./dead-run";
import { stopProcessTree } from "./process-group";
import { assertStateDbWritable } from "../state/state-write-guard";

export interface WorkerControlHandlerDeps {
  workspaceDir: string;
  /** Writable workspace DB (rows, edits, and run records). */
  dbPath: string;
  store: InjectedTaskStore;
  /** Abort the child of a running task this worker owns. */
  requestCancel: (
    taskKey: string,
    options: { actor: InjectedCancelActor; reason?: string; graceMs?: number },
  ) => boolean;
  /** Process-wide failover, or null when it was not started. */
  failover: () => WorkerFailover | null;
  /** Clear a persisted harness window from the queue DB. */
  clearPersistedLimit: (harness: string) => void;
  /** Persist a manually set harness window. */
  persistLimit: (harness: string, untilMs: number) => void;
  now?: () => number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

/** A `cancel-task` answer the watcher writes for the CLI. */
type CancelStatus = WorkerControlStatus & { kind: "cancel-task" };

/** A `clear-harness-limit` answer the watcher writes for the CLI. */
type ClearLimitStatus = WorkerControlStatus & { kind: "clear-harness-limit" };

function statusBase(
  request: WorkerControlRequest,
  state: WorkerControlStatus["state"],
  args: { outcome?: string; message?: string; activeHarness?: string; now: number },
): WorkerControlStatus {
  return {
    id: request.id,
    pid: request.pid,
    kind: request.kind,
    state,
    updatedAt: args.now,
    ...(args.outcome ? { outcome: args.outcome } : {}),
    ...(args.message ? { message: args.message } : {}),
    ...(args.activeHarness ? { activeHarness: args.activeHarness } : {}),
  };
}

/** Execute one request and produce the status the CLI polls. */
export async function handleWorkerControlRequest(
  deps: WorkerControlHandlerDeps,
  request: WorkerControlRequest,
): Promise<WorkerControlStatus> {
  const now = deps.now?.() ?? Date.now();
  if (request.kind === "cancel-task") return handleCancelTask(deps, request, now);
  return handleClearLimit(deps, request, now);
}

async function handleCancelTask(
  deps: WorkerControlHandlerDeps,
  request: CancelTaskControlRequest,
  now: number,
): Promise<CancelStatus> {
  const log = deps.log ?? ((message: string) => console.log(message));
  const task = deps.store.getByTaskKey(request.taskKey);
  const done = (outcome: string, message: string, state: WorkerControlStatus["state"] = "done") =>
    statusBase(request, state, { outcome, message, now }) as CancelStatus;
  if (!task) {
    return done("not_found", `${request.taskKey} not found in this workspace`);
  }
  if (task.status === "pending") {
    const report = cancelInjectedTask(deps.store, request.taskKey, {
      actor: request.actor,
      ...(request.reason ? { reason: request.reason } : {}),
    });
    log(`⛔ [control] ${request.taskKey} was still pending; cancelled it directly.`);
    return done(report.outcome, report.message);
  }
  if (task.status === "cancelled") {
    settleDeadRunsForTask(deps.dbPath, request.taskKey, {
      workspaceDir: deps.workspaceDir,
      ...(deps.now ? { now: now } : {}),
    });
    return done("already_cancelled", `${request.taskKey} is already cancelled`);
  }
  if (task.status !== "running") {
    settleDeadRunsForTask(deps.dbPath, request.taskKey, {
      workspaceDir: deps.workspaceDir,
      ...(deps.now ? { now: now } : {}),
    });
    return done(
      "already_finished",
      `${request.taskKey} already finished (${task.status}); nothing to cancel`,
    );
  }
  deps.store.markCancelRequested(request.taskKey, request.actor, now, request.reason);
  if (
    deps.requestCancel(request.taskKey, {
      actor: request.actor,
      ...(request.reason ? { reason: request.reason } : {}),
      ...(request.graceMs !== undefined ? { graceMs: request.graceMs } : {}),
    })
  ) {
    log(`⛔ [control] stopping ${request.taskKey} (${request.actor}).`);
    return statusBase(request, "accepted", {
      outcome: "cancelling",
      message: `Cancelling ${request.taskKey}; waiting for its child to stop.`,
      now,
    }) as CancelStatus;
  }

  // This worker does not own the child. Either the row belongs to a hard-killed
  // predecessor whose detached child is still alive, or the pid is stale.
  if (task.childPid !== undefined && interruptedChildStillRunning(task)) {
    log(
      `⛔ [control] ${request.taskKey}: stopping the surviving child process group ` +
        `(pid ${task.childPid}) from a previous worker.`,
    );
    await stopProcessTree(task.childPid, {
      ...(request.graceMs !== undefined ? { graceMs: request.graceMs } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
  }
  const report = cancelRunningInjectedTask(deps.store, request.taskKey, {
    actor: request.actor,
    ...(request.reason ? { reason: request.reason } : {}),
    runDbPath: deps.dbPath,
    ...(deps.now ? { now: deps.now() } : {}),
  });
  return done(report.outcome, report.message);
}

function handleClearLimit(
  deps: WorkerControlHandlerDeps,
  request: ClearHarnessLimitControlRequest,
  now: number,
): ClearLimitStatus {
  const log = deps.log ?? ((message: string) => console.log(message));
  const failover = deps.failover();
  if (!failover) {
    // Failover was never started (an automations-only or focused worker). The
    // persisted row is still cleared so the next start picks it up.
    if (request.untilMs !== undefined) deps.persistLimit(request.harness, request.untilMs);
    else deps.clearPersistedLimit(request.harness);
    return statusBase(request, "done", {
      outcome: request.untilMs !== undefined ? "limit_set" : "cleared",
      message: "No in-process harness failover is active; updated the persisted window only.",
      now,
    }) as ClearLimitStatus;
  }
  let active: string;
  if (request.untilMs !== undefined) {
    deps.persistLimit(request.harness, request.untilMs);
    active = failover.setLimit(request.harness, request.untilMs);
  } else {
    deps.clearPersistedLimit(request.harness);
    active = failover.clearLimit(request.harness);
  }
  log(
    `🔓 [control] ${request.untilMs !== undefined ? "set" : "cleared"} the usage limit for ` +
      `${request.harness}; active harness is ${active}.`,
  );
  try {
    assertStateDbWritable(deps.dbPath);
    const db = new Database(deps.dbPath);
    try {
      notifyHarnessLimitChanged(db, {
        harness: request.harness,
        actor: request.actor,
        ...(request.untilMs !== undefined ? { untilMs: request.untilMs } : {}),
        activeHarness: active,
      });
    } finally {
      db.close();
    }
  } catch {
    // The action must not fail because the notification could not be written.
  }
  return statusBase(request, "done", {
    outcome: request.untilMs !== undefined ? "limit_set" : "cleared",
    message:
      request.untilMs !== undefined
        ? `Set ${request.harness}'s usage limit until ${new Date(request.untilMs).toISOString()}.`
        : `Cleared ${request.harness}'s usage limit.`,
    activeHarness: active,
    now,
  }) as ClearLimitStatus;
}

/** Exposed for tests: the cancel status shape. */
export type { CancelStatus };
