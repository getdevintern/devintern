/**
 * Worker-side watcher for the control-request mailbox.
 *
 * Polls `~/.devintern/.worker.control/` for requests addressed to this process,
 * executes each one, and writes the status file the CLI polls. Requests run
 * concurrently (each at most once): a cancel that has to wait out a stale
 * child's 30 s SIGTERM grace must not hold a `clear-limit` behind it. A request
 * from another pid is stale (a previous worker) and is deleted, so a leftover
 * file cannot affect an unrelated worker. Status files nobody collected (a
 * `--no-wait` cancel, a CLI that timed out) are pruned once they are old.
 */

import {
  clearWorkerControlRequest,
  listWorkerControlRequests,
  pruneWorkerControlStatuses,
  writeWorkerControlStatus,
} from "./control-request";
import type { WorkerControlRequest, WorkerControlStatus } from "./control-request";
import { handleWorkerControlRequest } from "./control-handler";
import type { WorkerControlHandlerDeps } from "./control-handler";

/** Default cadence for noticing a control request. */
const WORKER_CONTROL_POLL_INTERVAL_MS = 1_000;

/** How often uncollected status files are swept. */
const PRUNE_INTERVAL_MS = 10 * 60_000;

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
  /** Hook run on each poll tick, reusing this watcher's timer. */
  onTick?: () => void;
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
  let lastPrune = Number.NEGATIVE_INFINITY;
  /** Requests being handled now, so a poll never starts one twice. */
  const handling = new Map<string, Promise<void>>();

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
    if (stopped || options.isShuttingDown?.()) return;
    try {
      options.onTick?.();
    } catch (error) {
      warn(`⚠️  [control] tick hook failed: ${(error as Error).message}`);
    }
    const started: Promise<void>[] = [];
    try {
      if (now() - lastPrune >= PRUNE_INTERVAL_MS) {
        lastPrune = now();
        pruneWorkerControlStatuses(workspaceDir, now());
      }
      for (const request of listWorkerControlRequests(workspaceDir)) {
        if (stopped) break;
        if (request.pid !== pid) {
          // Addressed to a previous worker: never apply it here.
          clearWorkerControlRequest(workspaceDir, request.id);
          continue;
        }
        if (handling.has(request.id)) continue;
        const job = run(request).finally(() => handling.delete(request.id));
        handling.set(request.id, job);
        started.push(job);
      }
    } catch (error) {
      warn(`⚠️  [control] request check failed: ${(error as Error).message}`);
    }
    // Callers (and tests) that await a check see the requests it started
    // finish; the interval tick does not wait, so new requests keep flowing.
    await Promise.all(started);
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
