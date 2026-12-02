/**
 * Worker-side watcher for the control-request mailbox.
 *
 * Polls `~/.devintern/.worker.control/` for requests addressed to this process,
 * executes one at a time, and writes the status file the CLI polls. A request
 * from another pid is stale (a previous worker) and is deleted, so a leftover
 * file cannot affect an unrelated worker.
 */

import {
  clearWorkerControlRequest,
  listWorkerControlRequests,
  writeWorkerControlStatus,
} from "./control-request";
import type { WorkerControlRequest, WorkerControlStatus } from "./control-request";
import { handleWorkerControlRequest } from "./control-handler";
import type { WorkerControlHandlerDeps } from "./control-handler";

/** Default cadence for noticing a control request. */
const WORKER_CONTROL_POLL_INTERVAL_MS = 1_000;

export interface WorkerControlWatcherOptions {
  workspaceDir: string;
  /** Pid requests must name; defaults to this process. */
  pid?: number;
  handler: Omit<WorkerControlHandlerDeps, "workspaceDir">;
  /** Poll cadence (tests). */
  intervalMs?: number;
  now?: () => number;
  /** A shutdown drain began; stop consuming new requests. */
  isShuttingDown?: () => boolean;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface WorkerControlWatcher {
  start(): void;
  stop(): void;
  /** Process every pending request now (also used by tests). */
  check(): Promise<void>;
}

/** Start the watcher. See {@link WorkerControlWatcherOptions}. */
export function startWorkerControlWatcher(
  options: WorkerControlWatcherOptions,
): WorkerControlWatcher {
  const workspaceDir = options.workspaceDir;
  const pid = options.pid ?? process.pid;
  const intervalMs = options.intervalMs ?? WORKER_CONTROL_POLL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const deps: WorkerControlHandlerDeps = { ...options.handler, workspaceDir, now };
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let inProgress = false;

  const run = async (request: WorkerControlRequest): Promise<void> => {
    let status: WorkerControlStatus;
    try {
      status = await handleWorkerControlRequest(deps, request);
    } catch (error) {
      status = {
        id: request.id,
        pid,
        kind: request.kind,
        state: "failed",
        updatedAt: now(),
        message: error instanceof Error ? error.message : String(error),
      };
    }
    writeWorkerControlStatus(workspaceDir, status);
    // Remove the request only after its answer exists, so the CLI can never
    // observe neither file.
    clearWorkerControlRequest(workspaceDir, request.id);
  };

  const check = async (): Promise<void> => {
    if (stopped || inProgress || options.isShuttingDown?.()) return;
    inProgress = true;
    try {
      for (const request of listWorkerControlRequests(workspaceDir)) {
        if (stopped) return;
        if (request.pid !== pid) {
          // Addressed to a previous worker: never apply it here.
          clearWorkerControlRequest(workspaceDir, request.id);
          continue;
        }
        await run(request);
      }
    } catch (error) {
      warn(`⚠️  [control] request check failed: ${(error as Error).message}`);
    } finally {
      inProgress = false;
    }
  };

  return {
    start(): void {
      if (timer || stopped) return;
      void check();
      timer = setInterval(() => void check(), intervalMs);
      timer.unref?.();
    },
    stop(): void {
      stopped = true;
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
    check,
  };
}
