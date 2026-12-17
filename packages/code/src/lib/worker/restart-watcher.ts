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
  clearWorkerRestartCancel,
  clearWorkerRestartRequest,
  readWorkerRestartCancel,
  readWorkerRestartRequest,
  writeWorkerRestartStatus,
} from "./restart-request";
import type {
  WorkerRestartCancel,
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

type StatusWriter = (
  request: WorkerRestartRequest,
  state: WorkerRestartState,
  counts: { running: number; queued: number },
  message?: string,
  followUpArmed?: boolean,
) => void;

interface FollowUpRestart {
  request: WorkerRestartRequest;
  running: number;
  queued: number;
}

interface FollowUpContext {
  workspaceDir: string;
  pid: number;
  handoff: WorkerRestartHandoff;
  isShuttingDown?: () => boolean;
  log: (message: string) => void;
  write: StatusWriter;
  run: (request: WorkerRestartRequest, resumed?: boolean) => Promise<void>;
  setFollowUp: (next: FollowUpRestart | null) => void;
}

function createStatusWriter(workspaceDir: string, pid: number, now: () => number): StatusWriter {
  return (request, state, counts, message, followUpArmed) => {
    const retryAfterTimeout = followUpArmed ?? request.retryAfterTimeout === true;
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
      ...(retryAfterTimeout ? { retryAfterTimeout: true } : {}),
      ...(message ? { message } : {}),
    };
    writeWorkerRestartStatus(workspaceDir, status);
  };
}

function matchingCancel(
  workspaceDir: string,
  pid: number,
  request: WorkerRestartRequest,
): WorkerRestartCancel | null {
  const cancel = readWorkerRestartCancel(workspaceDir);
  return cancel !== null && cancel.id === request.id && cancel.pid === pid ? cancel : null;
}

/** A full cancel aborts the current wait; a follow-up-only cancel does not. */
function cancelMatches(workspaceDir: string, pid: number, request: WorkerRestartRequest): boolean {
  const cancel = matchingCancel(workspaceDir, pid, request);
  return cancel !== null && cancel.followUpOnly !== true;
}

function consumeCancel(workspaceDir: string, pid: number, request: WorkerRestartRequest): boolean {
  if (!cancelMatches(workspaceDir, pid, request)) return false;
  clearWorkerRestartCancel(workspaceDir);
  return true;
}

function consumeFollowUpOnlyCancel(
  workspaceDir: string,
  pid: number,
  request: WorkerRestartRequest,
): boolean {
  if (matchingCancel(workspaceDir, pid, request)?.followUpOnly !== true) return false;
  clearWorkerRestartCancel(workspaceDir);
  return true;
}

function clearMatchingCancel(
  workspaceDir: string,
  pid: number,
  request: WorkerRestartRequest,
): void {
  if (matchingCancel(workspaceDir, pid, request) !== null) {
    clearWorkerRestartCancel(workspaceDir);
  }
}

function logCancelled(log: (message: string) => void): void {
  log("[restart] request was cancelled; released the admission hold and kept the worker running.");
}

async function stepFollowUp(context: FollowUpContext, current: FollowUpRestart): Promise<void> {
  const { workspaceDir, pid, handoff, log, write, setFollowUp } = context;
  const { request } = current;
  if (handoff.isRestartPending()) {
    setFollowUp(null);
    return;
  }
  if (context.isShuttingDown?.()) {
    setFollowUp(null);
    return;
  }
  if (consumeCancel(workspaceDir, pid, request)) {
    setFollowUp(null);
    write(
      request,
      "released",
      { running: current.running, queued: current.queued },
      "cancelled",
      false,
    );
    logCancelled(log);
    return;
  }
  let counts = { running: current.running, queued: current.queued };
  const state = await handoff.waitForIdle({
    timeoutMs: 0,
    isShuttingDown: context.isShuttingDown,
    isCancelled: () => cancelMatches(workspaceDir, pid, request),
    onProgress: ({ running, queued }) => {
      counts = { running, queued };
    },
  });
  if (state === "cancelled") {
    consumeCancel(workspaceDir, pid, request);
    setFollowUp(null);
    write(request, "released", counts, "cancelled", false);
    logCancelled(log);
    return;
  }
  if (state === "aborted") {
    setFollowUp(null);
    return;
  }
  if (state !== "idle") {
    current.running = counts.running;
    current.queued = counts.queued;
    return;
  }
  setFollowUp(null);
  await context.run(request, true);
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
  let followUp: FollowUpRestart | null = null;

  const write = createStatusWriter(workspaceDir, pid, now);

  const run = async (request: WorkerRestartRequest, resumed = false): Promise<void> => {
    // Write the first status before clearing the request: a second CLI command
    // in this window sees either the request or the status, never neither.
    let lastRunning = -1;
    let lastQueued = 0;
    write(request, "waiting", { running: 0, queued: 0 });
    if (resumed) {
      log(
        `[restart] worker is idle; resuming the scheduled restart ` +
          `(timeout ${Math.round(request.timeoutMs / 1000)}s).`,
      );
    } else {
      clearWorkerRestartRequest(workspaceDir);
      log(
        `[restart] request received; holding new admissions until running jobs finish ` +
          `(timeout ${Math.round(request.timeoutMs / 1000)}s).`,
      );
    }

    const result = await handoff.holdAndWaitForIdle({
      timeoutMs: request.timeoutMs,
      isShuttingDown: options.isShuttingDown,
      isCancelled: () => cancelMatches(workspaceDir, pid, request),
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
      if (consumeCancel(workspaceDir, pid, request)) {
        handoff.releaseAdmissions();
        write(request, "released", { running: 0, queued: lastQueued }, "cancelled", false);
        followUp = null;
        logCancelled(log);
        return;
      }
      // A CLI wait may have carried a config follow-up that was cancelled;
      // the CLI's own restart still proceeds.
      clearMatchingCancel(workspaceDir, pid, request);
      const counts = { running: 0, queued: lastQueued };
      followUp = null;
      write(request, "restarting", counts);
      handoff.requestRestart();
      log("[restart] no jobs are running; restarting the worker on the current binary.");
      return;
    }

    if (result === "cancelled") {
      consumeCancel(workspaceDir, pid, request);
      followUp = null;
      write(
        request,
        "released",
        { running: Math.max(0, lastRunning), queued: lastQueued },
        "cancelled",
        false,
      );
      logCancelled(log);
      return;
    }

    if (result === "timeout") {
      const counts = { running: Math.max(0, lastRunning), queued: lastQueued };
      const followUpCancelled = consumeFollowUpOnlyCancel(workspaceDir, pid, request);
      const followUpArmed = request.retryAfterTimeout === true && !followUpCancelled;
      write(request, "released", counts, "jobs did not finish", followUpArmed);
      warn(
        `⚠️  [restart] jobs were still running after ${Math.round(request.timeoutMs / 1000)}s; ` +
          "released the admission hold and kept the worker running.",
      );
      if (followUpArmed) {
        followUp = { request, ...counts };
        log("[restart] will restart once the worker is idle.");
      } else {
        followUp = null;
      }
      return;
    }

    followUp = null;
    write(
      request,
      "released",
      { running: 0, queued: lastQueued },
      "the worker is shutting down",
      false,
    );
  };

  const followUpContext: FollowUpContext = {
    workspaceDir,
    pid,
    handoff,
    ...(options.isShuttingDown !== undefined ? { isShuttingDown: options.isShuttingDown } : {}),
    log,
    write,
    run,
    setFollowUp: (next) => {
      followUp = next;
    },
  };

  const check = async (): Promise<void> => {
    if (stopped) return;
    const request = readWorkerRestartRequest(workspaceDir);
    if (!request) {
      if (!followUp || inProgress) return;
      inProgress = true;
      try {
        await stepFollowUp(followUpContext, followUp);
      } catch (error) {
        warn(`⚠️  [restart] request failed: ${(error as Error).message}`);
      } finally {
        inProgress = false;
      }
      return;
    }
    // A request from a previous worker must never restart this process.
    if (request.pid !== pid) {
      clearWorkerRestartRequest(workspaceDir);
      return;
    }
    if (handoff.isRestartPending()) {
      clearWorkerRestartRequest(workspaceDir);
      return;
    }
    // While this watcher is handling a request, a new same-pid request stays
    // queued (e.g. a config restart written during a CLI --when-idle wait);
    // the next check runs it once the current wait ends. A second CLI command
    // never writes here because it sees the waiting status.
    if (inProgress) return;
    // A new accepted request supersedes a config follow-up waiting to restart.
    followUp = null;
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
