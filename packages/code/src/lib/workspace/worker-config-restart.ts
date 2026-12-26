/**
 * Schedule a when-idle worker restart after a live reload changes only
 * startup-only settings.
 *
 * The worker cannot rebuild tracker clients, team identities, the dashboard,
 * or the pickup gate in place, so the reload is still rejected and the running
 * process keeps its previous config. The new config is picked up by the
 * successor. Scheduling reuses the existing restart-request file watched by
 * `worker/restart-watcher.ts`: the watcher holds admissions, waits for running
 * jobs (up to the shared 3600s timeout), then hands over through the normal
 * shutdown path, so the dashboard and `worker restart` status see the same
 * pending restart.
 */

import { randomUUID } from "node:crypto";

import {
  clearWorkerRestartRequest,
  DEFAULT_WORKER_RESTART_TIMEOUT_MS,
  readWorkerRestartCancel,
  readWorkerRestartRequest,
  readWorkerRestartStatus,
  writeWorkerRestartCancel,
  writeWorkerRestartRequest,
} from "../worker/restart-request";
import type { WorkerRestartRequest, WorkerRestartStatus } from "../worker/restart-request";

export interface ConfigRestartSchedulerOptions {
  workspaceDir: string;
  /** Pid that must answer the request; defaults to this process. */
  pid?: number;
  now?: () => number;
  /** How long the worker may wait for running jobs (default 3600s). */
  timeoutMs?: number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** True when another path (e.g. the idle auto-updater) already owns shutdown. */
  isRestartPending?: () => boolean;
  /** Injectable request I/O (tests). */
  readRequest?: (workspaceDir: string) => WorkerRestartRequest | null;
  readStatus?: (workspaceDir: string) => WorkerRestartStatus | null;
  writeRequest?: (workspaceDir: string, request: WorkerRestartRequest) => boolean;
  clearRequest?: (workspaceDir: string) => void;
}

export interface ConfigRestartScheduler {
  /**
   * Request a restart for the changed startup-only sections, unless one is
   * already pending. Returns true when this call wrote the request.
   */
  schedule(sections: readonly string[]): boolean;
  /**
   * Cancel the request this scheduler wrote: removes it while still queued, or
   * signals the watcher's accepted wait/follow-up to release its hold and stop
   * (e.g. the config edit was reverted or the reload now applies).
   */
  cancelIfQueued(): boolean;
}

/** Build the config-triggered restart scheduler for one workspace worker. */
export function createConfigRestartScheduler(
  options: ConfigRestartSchedulerOptions,
): ConfigRestartScheduler {
  const workspaceDir = options.workspaceDir;
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WORKER_RESTART_TIMEOUT_MS;
  const log = options.log ?? ((message: string) => console.log(message));
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const readRequest = options.readRequest ?? readWorkerRestartRequest;
  const readStatus = options.readStatus ?? readWorkerRestartStatus;
  const writeRequest = options.writeRequest ?? writeWorkerRestartRequest;
  const clearRequest = options.clearRequest ?? clearWorkerRestartRequest;
  let ownRequestId: string | null = null;
  /** Original CLI request when schedule() upgraded one in place. */
  let ownOriginalCliRequest: WorkerRestartRequest | null = null;

  const logAlreadyPending = (label: string): void => {
    log(
      `🔄 [config] Restart-only settings changed (${label}); ` +
        "a restart is already pending, so no new request was scheduled.",
    );
  };

  const logScheduled = (label: string): void => {
    log(
      `🔄 [config] Restart-only settings changed (${label}); ` +
        "restart scheduled once running jobs finish.",
    );
  };

  const warnNotScheduled = (label: string): void => {
    warn(
      `⚠️  [config] Could not schedule a restart for restart-only settings (${label}); ` +
        "restart the worker manually.",
    );
  };

  const isStatusBeingCancelled = (status: WorkerRestartStatus): boolean => {
    const cancel = readWorkerRestartCancel(workspaceDir);
    return cancel !== null && cancel.pid === pid && cancel.id === status.id;
  };

  return {
    schedule(sections: readonly string[]): boolean {
      const label = sections.length > 0 ? sections.join(", ") : "startup-only settings";
      if (options.isRestartPending?.()) {
        logAlreadyPending(label);
        return false;
      }
      const existingRequest = readRequest(workspaceDir);
      if (existingRequest !== null && existingRequest.pid === pid) {
        if (existingRequest.retryAfterTimeout === true || existingRequest.id === ownRequestId) {
          logAlreadyPending(label);
          return false;
        }
        // A queued `worker restart --when-idle` request keeps its id (the CLI
        // is watching it) but gains the config follow-up so a timeout does not
        // silently drop this edit.
        const upgraded: WorkerRestartRequest = {
          ...existingRequest,
          reason: existingRequest.reason
            ? `${existingRequest.reason}; config change (${label})`
            : `config change (${label})`,
          retryAfterTimeout: true,
        };
        if (!writeRequest(workspaceDir, upgraded)) {
          warnNotScheduled(label);
          return false;
        }
        ownRequestId = upgraded.id;
        ownOriginalCliRequest = existingRequest;
        logScheduled(label);
        return true;
      }
      const existingStatus = readStatus(workspaceDir);
      if (
        existingStatus !== null &&
        existingStatus.pid === pid &&
        !isStatusBeingCancelled(existingStatus)
      ) {
        const alreadyArmed =
          existingStatus.state === "restarting" ||
          ((existingStatus.state === "waiting" || existingStatus.state === "released") &&
            existingStatus.retryAfterTimeout === true);
        if (alreadyArmed) {
          logAlreadyPending(label);
          return false;
        }
        // A CLI wait without retryAfterTimeout may release at its timeout
        // without restarting; queue this request alongside it instead of
        // treating the wait as satisfying the config edit. The watcher leaves
        // the request queued until its current wait finishes.
      }
      // A leftover request for another pid is stale; replace it so only one
      // request exists in the workspace.
      if (existingRequest !== null) clearRequest(workspaceDir);
      const request: WorkerRestartRequest = {
        id: randomUUID(),
        pid,
        requestedAt: now(),
        timeoutMs,
        reason: `config change (${label})`,
        retryAfterTimeout: true,
      };
      if (!writeRequest(workspaceDir, request)) {
        warnNotScheduled(label);
        return false;
      }
      ownRequestId = request.id;
      ownOriginalCliRequest = null;
      logScheduled(label);
      return true;
    },

    cancelIfQueued(): boolean {
      if (ownRequestId === null) return false;
      const id = ownRequestId;
      const originalCliRequest = ownOriginalCliRequest;
      const request = readRequest(workspaceDir);
      if (request?.id === id) {
        if (originalCliRequest !== null) {
          // Drop only the config follow-up from a queued CLI request; the
          // operator's own restart request must survive the revert.
          if (!writeRequest(workspaceDir, originalCliRequest)) {
            warn(
              "⚠️  [config] Could not cancel the scheduled restart; " +
                "restart the worker manually if it still restarts.",
            );
            return false;
          }
        } else {
          clearRequest(workspaceDir);
        }
        ownRequestId = null;
        ownOriginalCliRequest = null;
        log(
          "🔄 [config] Restart-only config change is no longer pending; " +
            "cancelled the scheduled restart.",
        );
        return true;
      }
      // The watcher consumed the request: signal an accepted wait (or a
      // post-timeout follow-up) to release admissions and stop. Never cancel a
      // request that already moved on to `restarting` or that we do not own.
      const status = readStatus(workspaceDir);
      if (
        status !== null &&
        status.pid === pid &&
        status.id === id &&
        (status.state === "waiting" || status.state === "released")
      ) {
        // While an upgraded CLI request is still in its own idle wait, only
        // the config follow-up is cancelled; the CLI's wait keeps running.
        const followUpOnly = originalCliRequest !== null && status.state === "waiting";
        const written = writeWorkerRestartCancel(workspaceDir, {
          id,
          pid,
          requestedAt: now(),
          ...(followUpOnly ? { followUpOnly: true } : {}),
        });
        if (!written) {
          warn(
            "⚠️  [config] Could not cancel the scheduled restart; " +
              "restart the worker manually if it still restarts.",
          );
          return false;
        }
        ownRequestId = null;
        ownOriginalCliRequest = null;
        log(
          "🔄 [config] Restart-only config change is no longer pending; " +
            "cancelled the scheduled restart.",
        );
        return true;
      }
      ownRequestId = null;
      ownOriginalCliRequest = null;
      return false;
    },
  };
}
