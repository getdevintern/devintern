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
  readWorkerRestartRequest,
  readWorkerRestartStatus,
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
   * Cancel the request this scheduler wrote if the watcher has not consumed it
   * yet (e.g. the config edit was reverted or the reload now applies).
   */
  cancelIfQueued(): boolean;
}

function isPendingStatus(status: WorkerRestartStatus | null, pid: number): boolean {
  return (
    status !== null &&
    status.pid === pid &&
    (status.state === "waiting" || status.state === "restarting")
  );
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

  const isPending = (): boolean => {
    if (options.isRestartPending?.()) return true;
    if (isPendingStatus(readStatus(workspaceDir), pid)) return true;
    const request = readRequest(workspaceDir);
    return request !== null && request.pid === pid;
  };

  return {
    schedule(sections: readonly string[]): boolean {
      const label = sections.length > 0 ? sections.join(", ") : "startup-only settings";
      if (isPending()) return false;
      // A leftover request for another pid is stale; replace it so only one
      // request exists in the workspace.
      if (readRequest(workspaceDir) !== null) clearRequest(workspaceDir);
      const request: WorkerRestartRequest = {
        id: randomUUID(),
        pid,
        requestedAt: now(),
        timeoutMs,
        reason: `config change (${label})`,
      };
      if (!writeRequest(workspaceDir, request)) {
        warn(
          `⚠️  [config] Could not schedule a restart for restart-only settings (${label}); ` +
            "restart the worker manually.",
        );
        return false;
      }
      ownRequestId = request.id;
      log(
        `🔄 [config] Restart-only settings changed (${label}); ` +
          "restart scheduled once running jobs finish.",
      );
      return true;
    },

    cancelIfQueued(): boolean {
      if (ownRequestId === null) return false;
      const request = readRequest(workspaceDir);
      if (request?.id !== ownRequestId) {
        // The watcher already consumed the request (or another request
        // replaced it); never clear a request this scheduler does not own.
        ownRequestId = null;
        return false;
      }
      clearRequest(workspaceDir);
      ownRequestId = null;
      log(
        "🔄 [config] Restart-only config change is no longer pending; " +
          "cancelled the scheduled restart.",
      );
      return true;
    },
  };
}
