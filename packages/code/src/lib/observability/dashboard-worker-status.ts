/**
 * Worker liveness for the dashboard, `worker status`, and readiness checks.
 *
 * Kept separate from the large dashboard API module so `resolveWorkerStatus`
 * (and the restart-pending view it adds) can grow without pushing that file
 * over the line limit.
 */

import { LockManager } from "../lock-manager";
import { lastExitView, readWorkerLifecycle, stoppedWorkerExit } from "../worker/lifecycle";
import type { WorkerLastExitView } from "../worker/lifecycle";
import { readWorkerRestartStatus } from "../worker/restart-request";
import { resolveWorkspaceDir } from "../workspace/paths";

/** Name of the worker daemon's lock file (see `startWorker`). */
const WORKER_LOCK_FILE = ".worker.lock";

/** Worker liveness as reported by `GET /api/worker`. */
type WorkerLiveness = "running" | "stopped" | "unknown";

/** A `worker restart --when-idle` that is holding new work while jobs finish. */
export interface WorkerRestartPendingView {
  /** `waiting` for running jobs, `restarting` after the handover began. */
  state: "waiting" | "restarting";
  /** Epoch ms when the CLI asked. */
  requestedAt: number;
  /** Running jobs at the worker's last status update. */
  running: number;
  /** Epoch ms of that update. */
  updatedAt: number;
  /** Why the restart was requested (e.g. `config change ([[teams]])`), when known. */
  reason?: string;
}

export interface WorkerStatusView {
  status: WorkerLiveness;
  pid?: number;
  startedAt?: string;
  /** Lock file the status was read from; absent when undeterminable. */
  lockFile?: string;
  reason?: "pid-namespace"; // `unknown` because the lock owner is in another PID namespace
  /** Additive: how the last worker ended (clean stop or failed start), when stopped. */
  lastExit?: WorkerLastExitView;
  /**
   * Additive: a `worker restart --when-idle` is holding new work while running
   * jobs finish. Present only while the status names the live worker's pid.
   */
  restartPending?: WorkerRestartPendingView;
}

/** The pending-restart view for `pid`, or undefined when none is pending. */
function restartPendingView(
  workspaceDir: string,
  pid: number | undefined,
): WorkerRestartPendingView | undefined {
  if (pid === undefined) return undefined;
  const status = readWorkerRestartStatus(workspaceDir);
  if (!status || status.pid !== pid) return undefined;
  if (status.state !== "waiting" && status.state !== "restarting") return undefined;
  return {
    state: status.state,
    requestedAt: status.requestedAt,
    running: status.running,
    updatedAt: status.updatedAt,
    ...(status.reason ? { reason: status.reason } : {}),
  };
}

/**
 * Resolve worker liveness from the workspace lock (`<workspace>/.worker.lock`).
 *
 * `stopped` when the lock's pid is dead. No readable lock means `unknown`, as
 * does a lock from another PID namespace with a fresh heartbeat (read inside a
 * sandbox), which also reports `reason: "pid-namespace"`. Without a lock, a
 * lifecycle record (clean stop, failed start) makes it `stopped` + `lastExit`.
 *
 * @param workspaceDir - Workspace home holding the worker lock
 */
export function resolveWorkerStatus(
  workspaceDir: string = resolveWorkspaceDir(),
): WorkerStatusView {
  const lock = LockManager.readLockStatus(workspaceDir, WORKER_LOCK_FILE);
  const record = readWorkerLifecycle(workspaceDir);
  if (!lock) {
    if (!record) return { status: "unknown" };
    const lastExit = lastExitView(record);
    return { status: "stopped", ...(lastExit ? { lastExit } : {}) };
  }
  const unknown = lock.running === "unknown";
  const lastExit = lock.running === false ? stoppedWorkerExit(record, lock.startedAt) : undefined;
  const restartPending =
    lock.running === true ? restartPendingView(workspaceDir, lock.pid) : undefined;
  return {
    status: unknown ? "unknown" : lock.running ? "running" : "stopped",
    pid: lock.pid,
    startedAt: lock.startedAt,
    lockFile: lock.path,
    ...(unknown ? { reason: "pid-namespace" as const } : {}),
    ...(lastExit ? { lastExit } : {}),
    ...(restartPending ? { restartPending } : {}),
  };
}
