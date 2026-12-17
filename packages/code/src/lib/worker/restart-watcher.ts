/**
 * Worker-side watcher for `devintern worker restart --when-idle`.
 *
 * Polls the request file written by the CLI. On a request that names this
 * process, it holds admissions, waits for running jobs to finish (the CLI's
 * timeout releases the hold), then marks a restart pending so the normal
 * shutdown path hands over to a successor or lets the service manager restart
 * the worker. A request from another pid is stale and is discarded, so a
 * leftover file cannot restart an unrelated worker.
 */

import type { WorkerRestartHandoff } from "./restart-handoff";
import {
  clearWorkerRestartRequest,
  readWorkerRestartRequest,
  writeWorkerRestartStatus,
} from "./restart-request";
import type {
  WorkerRestartRequest,
  WorkerRestartState,
  WorkerRestartStatus,
} from "./restart-request";

/** Default cadence for noticing a request (and for progress updates). */
const WORKER_RESTART_POLL_INTERVAL_MS = 1_000;

interface WorkerRestartWatcherOptions {
  workspaceDir: string;
  /** Pid the request must name; defaults to this process. */
  pid?: number;
  handoff: WorkerRestartHandoff;
  /** Poll cadence (tests). */
  intervalMs?: number;
  now?: () => number;
  /** A graceful shutdown already began; release the hold and stop waiting. */
  isShuttingDown?: () => boolean;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface WorkerRestartWatcher {
  /** Begin polling (idempotent). */
  start(): void;
  /** Stop polling; a request already accepted keeps its restart pending. */
  stop(): void;
  /** Evaluate one request now (also used by tests). */
  check(): Promise<void>;
}

/** Start the watcher. See {@link WorkerRestartWatcherOptions}. */
export function startWorkerRestartWatcher(
  options: WorkerRestartWatcherOptions,
): WorkerRestartWatcher {
  const workspaceDir = options.workspaceDir;
  const pid = options.pid ?? process.pid;
  const handoff = options.handoff;
  const intervalMs = options.intervalMs ?? WORKER_RESTART_POLL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.log(message));
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let inProgress = false;

  const write = (
    request: WorkerRestartRequest,
    state: WorkerRestartState,
    counts: { running: number; queued: number },
    message?: string,
  ): void => {
    const status: WorkerRestartStatus = {
      id: request.id,
      pid,
      state,
      requestedAt: request.requestedAt,
      updatedAt: now(),
      running: counts.running,
      queued: counts.queued,
      timeoutAt: request.requestedAt + request.timeoutMs,
      ...(request.reason ? { reason: request.reason } : {}),
      ...(message ? { message } : {}),
    };
    writeWorkerRestartStatus(workspaceDir, status);
  };

  const run = async (request: WorkerRestartRequest): Promise<void> => {
    // Write the first status before clearing the request: a second CLI command
    // in this window sees either the request or the status, never neither.
    let lastRunning = -1;
    let lastQueued = 0;
    write(request, "waiting", { running: 0, queued: 0 });
    clearWorkerRestartRequest(workspaceDir);
    log(
      `[restart] request received; holding new admissions until running jobs finish ` +
        `(timeout ${Math.round(request.timeoutMs / 1000)}s).`,
    );

    const result = await handoff.holdAndWaitForIdle({
      timeoutMs: request.timeoutMs,
      isShuttingDown: options.isShuttingDown,
      onProgress: ({ running, queued }) => {
        lastQueued = queued;
        if (running === lastRunning) return;
        lastRunning = running;
        write(request, "waiting", { running, queued });
        if (running > 0) {
          log(
            `[restart] waiting for ${running} running job${running === 1 ? "" : "s"} to finish ` +
              `before restarting.`,
          );
        }
      },
    });

    if (result === "idle") {
      const counts = { running: 0, queued: lastQueued };
      write(request, "restarting", counts);
      handoff.requestRestart();
      log("[restart] no jobs are running; restarting the worker on the current binary.");
      return;
    }

    if (result === "timeout") {
      write(
        request,
        "released",
        { running: Math.max(0, lastRunning), queued: lastQueued },
        "jobs did not finish",
      );
      warn(
        `⚠️  [restart] jobs were still running after ${Math.round(request.timeoutMs / 1000)}s; ` +
          "released the admission hold and kept the worker running.",
      );
      return;
    }

    write(request, "released", { running: 0, queued: lastQueued }, "the worker is shutting down");
  };

  const check = async (): Promise<void> => {
    if (stopped) return;
    const request = readWorkerRestartRequest(workspaceDir);
    if (!request) return;
    // A request from a previous worker must never restart this process.
    if (request.pid !== pid) {
      clearWorkerRestartRequest(workspaceDir);
      return;
    }
    // A second request while one is waiting/restarting is a no-op; the status
    // file already tells the CLI what is happening.
    if (inProgress || handoff.isRestartPending()) {
      clearWorkerRestartRequest(workspaceDir);
      return;
    }
    inProgress = true;
    try {
      await run(request);
    } catch (error) {
      warn(`⚠️  [restart] request failed: ${(error as Error).message}`);
    } finally {
      inProgress = false;
    }
  };

  return {
    start(): void {
      if (timer || stopped) return;
      void check().catch((error) => warn(`⚠️  [restart] request check failed: ${error.message}`));
      timer = setInterval(() => {
        void check().catch((error) => warn(`⚠️  [restart] request check failed: ${error.message}`));
      }, intervalMs);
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
