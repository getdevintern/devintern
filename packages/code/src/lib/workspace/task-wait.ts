/**
 * Waiting for ad-hoc tasks to settle, shared by `worker add --wait` and
 * `worker wait`.
 *
 * Each awaited row is polled until it settles. A settled row and a worker that
 * disappeared are the fast exits; an overall deadline bounds the wait because
 * a live worker can keep deferring a row (usage limits, a saturated repo).
 *
 * Worker liveness follows `docs/code/delegation-runs.md`: a lock from another
 * PID namespace (the waiter runs in a sandbox) counts as alive, a claimed
 * (`running`) row survives a worker restart within {@link WORKER_RESTART_GRACE_MS},
 * a fresh `.worker.starting` marker proves a replacement is on its way, and a
 * `pending` row with no worker fails at once because nobody will claim it.
 */

import { errorDetails, harnessPausedSteps, waitAgainStep } from "../cli/error-codes";
import type { ErrorDetails, StepContext } from "../cli/error-codes";
import { LockManager } from "../lock-manager";
import type { LockProbes, PidLiveness } from "../lock-manager";
import type { InjectedTask, InjectedTaskStatus, InjectedTaskStore } from "../state/injected-tasks";
import { readWorkerStartMarker } from "./paths";
import type { WorkerStartMarker } from "./paths";

/**
 * Exit code of `worker add --wait` and `worker wait` when the task was
 * cancelled (`worker cancel` or the dashboard), distinct from a failure (1).
 */
export const WAIT_CANCELLED_EXIT_CODE = 3;

/** Exit code of `worker wait` when its deadline elapsed before the tasks settled. */
export const WAIT_TIMEOUT_EXIT_CODE = 4;

/** How often a wait re-reads the task rows. */
export const WAIT_POLL_INTERVAL_MS = 1_000;

/**
 * Default wait deadline (`--wait-timeout`, `--timeout`), in seconds. `0` opts
 * into waiting without a limit.
 */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 6 * 60 * 60;

/**
 * How long a wait tolerates a missing worker for an already-claimed task.
 *
 * A claimed (`running`) row is mid-run, so the worker may have just been
 * restarted and startup recovery can auto-resume it. A worker that never
 * returns (crash without a restart, or a permanently stopped daemon) must
 * still fail in bounded time instead of waiting out the overall deadline.
 */
export const WORKER_RESTART_GRACE_MS = 5 * 60 * 1_000;

/** One task to wait on. */
export interface WaitTarget {
  id: number;
  taskKey: string;
  repo: string;
}

/** A settled row's facts, from the live row or a pruned row's retained outcome. */
export type SettledTaskRow = Pick<InjectedTask, "id" | "taskKey" | "repo" | "status" | "message"> &
  Partial<InjectedTask>;

/** How one awaited task's wait ended. */
export type TaskWaitEnd =
  | { kind: "settled"; task: SettledTaskRow }
  /** The row was pruned after it settled; its retained outcome is reported. */
  | { kind: "pruned"; task: SettledTaskRow }
  /** The deadline elapsed with the row still `pending` or `running`. */
  | { kind: "timeout"; status: InjectedTaskStatus; repo: string; error: string; lines: string[] }
  /** The worker went away (or the row vanished) before the task settled. */
  | {
      kind: "failed";
      /** `disappeared`: the row vanished without a retained outcome. */
      reason: "worker_stopped" | "disappeared";
      repo?: string;
      error: string;
      lines: string[];
    };

/** Settings of one wait. */
export interface TaskWaitSettings {
  store: InjectedTaskStore;
  /** Workspace home: holds `.worker.lock` and `.worker.starting`. */
  selectedDir: string;
  /** Progress sink (stderr under `--json`). */
  status: (message: string) => void;
  /** Deadline in seconds; `0` = no limit, undefined = the default. */
  timeoutSeconds?: number;
  /** Flag named in the timeout hint (`--wait-timeout` or `--timeout`). */
  timeoutFlag: string;
  restartGraceMs?: number;
  pollIntervalMs?: number;
  /** `any` returns once one task ends; `all` (default) waits for every task. */
  mode?: "all" | "any";
  /** Stop early: the tasks that ended so far are returned (possibly none). */
  signal?: AbortSignal;
}

/**
 * Whether the `.worker.starting` marker proves a replacement worker is
 * starting. Only a marker written after the task was claimed can belong to the
 * replacement (an older one is the dead worker's, and its pid may be recycled).
 * The pid is probed namespace-aware via {@link LockManager.probeLiveness}: a
 * marker from another PID namespace cannot be probed (its pid may collide with
 * an unrelated local process), so it counts only while `startedAt` is within
 * `LOCK_HEARTBEAT_STALE_MS`. The marker is never refreshed, so after that
 * window the normal restart grace takes over and still bounds the wait.
 */
export function isReplacementWorkerStarting(
  marker: WorkerStartMarker | null,
  taskStartedAt: number | undefined,
  probes: LockProbes = {},
): boolean {
  if (marker === null) return false;
  if (taskStartedAt !== undefined && marker.startedAt < taskStartedAt) return false;
  return (
    LockManager.probeLiveness(marker.pid, marker.pidNamespace, marker.startedAt, probes) !== false
  );
}

function isSettled(status: InjectedTaskStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

/** Per-task wait state across polls. */
interface TaskWaitState {
  target: WaitTarget;
  /** When the worker was first seen missing for this task (restart grace start). */
  workerGapSince: number | null;
  end?: TaskWaitEnd;
}

/** The end for a row that disappeared: its retained outcome, or a failure. */
function prunedEnd(target: WaitTarget, store: InjectedTaskStore): TaskWaitEnd {
  const outcome = store.getPrunedOutcome(target.id);
  if (!outcome || outcome.repo !== target.repo) {
    const error = `Injected task #${target.id} disappeared while waiting.`;
    return { kind: "failed", reason: "disappeared", error, lines: [`❌ ${error}`] };
  }
  return {
    kind: "pruned",
    task: {
      id: target.id,
      taskKey: target.taskKey,
      repo: outcome.repo,
      status: outcome.status,
      message: outcome.message,
    },
  };
}

/** Facts shared by every task in one poll. */
interface PollFacts {
  now: number;
  workerRunning: PidLiveness;
  marker: WorkerStartMarker | null;
  restartGraceMs: number;
  status: (message: string) => void;
}

/**
 * Apply one poll's worker facts to an unsettled row. Returns the end when the
 * worker is gone for good (or, for a pending row, gone at all).
 */
function checkWorker(
  state: TaskWaitState,
  task: InjectedTask,
  facts: PollFacts,
): TaskWaitEnd | undefined {
  const id = task.id;
  if (facts.workerRunning !== false) {
    // A replacement worker came back within the grace: a later restart gets
    // its own grace window rather than inheriting an old one.
    state.workerGapSince = null;
    return undefined;
  }
  // The replacement worker writes this marker before its slow pre-lock
  // startup, so a live replacement is evidence the worker is coming back even
  // while the lock is still absent.
  const replacementStarting = isReplacementWorkerStarting(facts.marker, task.startedAt);
  if (replacementStarting) {
    // Restart grace measures from evidence of a new worker, not from the lock
    // disappearing while that process is still in startup.
    state.workerGapSince = facts.now;
  } else if (state.workerGapSince === null) {
    state.workerGapSince = facts.now;
    if (task.status === "running") {
      facts.status(
        `ℹ️  No worker is running; task #${id} is still running and may auto-resume when ` +
          "the worker restarts. Still waiting within the restart grace period.",
      );
    }
  }
  if (!replacementStarting && facts.now - state.workerGapSince >= facts.restartGraceMs) {
    const graceSeconds = Math.max(1, Math.round(facts.restartGraceMs / 1_000));
    const error =
      `The worker stopped and did not restart within ${graceSeconds}s while task #${id} ` +
      "was running.";
    return {
      kind: "failed",
      reason: "worker_stopped",
      repo: task.repo,
      error,
      lines: [
        `❌ ${error}`,
        "   Start the worker again to auto-resume the task, or inspect the dashboard run history.",
      ],
    };
  }
  if (task.status !== "running" && !replacementStarting) {
    // A `pending` row has nobody to claim it, so fail fast. While a
    // replacement is starting it will be claimed, so it waits through the
    // same bounded grace instead of reporting a transient restart failure.
    return {
      kind: "failed",
      reason: "worker_stopped",
      repo: task.repo,
      error: "The worker stopped before the task finished.",
      lines: [
        "❌ The worker stopped before the task finished; it remains queued/failed.",
        "   Start the worker again and inspect the dashboard run history.",
      ],
    };
  }
  return undefined;
}

function timeoutEnd(task: InjectedTask, timeoutSeconds: number, flag: string): TaskWaitEnd {
  const error = `Timed out after ${timeoutSeconds}s waiting for task #${task.id} (still ${task.status}).`;
  return {
    kind: "timeout",
    status: task.status,
    repo: task.repo,
    error,
    lines: [
      `❌ ${error}`,
      `   It remains queued/running; check the worker dashboard, or raise ${flag} (0 disables it).`,
    ],
  };
}

/** Advance every unsettled task by one poll. */
function pollOnce(
  states: readonly TaskWaitState[],
  settings: TaskWaitSettings,
  deadline: number,
): void {
  const timeoutSeconds = settings.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
  let facts: PollFacts | undefined;
  for (const state of states) {
    if (state.end) continue;
    const task = settings.store.getById(state.target.id);
    if (!task) {
      state.end = prunedEnd(state.target, settings.store);
      continue;
    }
    if (isSettled(task.status)) {
      state.end = { kind: "settled", task };
      continue;
    }
    if (Date.now() >= deadline) {
      state.end = timeoutEnd(task, timeoutSeconds, settings.timeoutFlag);
      continue;
    }
    // Read the lock (and the start marker) once per poll for every task.
    facts ??= {
      now: Date.now(),
      workerRunning:
        LockManager.readLockStatus(settings.selectedDir, ".worker.lock")?.running ?? false,
      marker: null,
      restartGraceMs: settings.restartGraceMs ?? WORKER_RESTART_GRACE_MS,
      status: settings.status,
    };
    if (facts.workerRunning === false && facts.marker === null) {
      facts.marker = readWorkerStartMarker(settings.selectedDir);
    }
    state.end = checkWorker(state, task, facts);
  }
}

/**
 * Wait until the tasks end: every one (`all`) or the first (`any`).
 *
 * @param targets - Tasks to wait on, in the caller's order
 * @param settings - Store, workspace, sinks, deadline, and mode
 * @returns Each target's end, keyed by row id; with `any`, only the tasks that
 *   ended (at least one). After `signal` aborts, only the tasks that ended.
 */
export async function waitForTasks(
  targets: readonly WaitTarget[],
  settings: TaskWaitSettings,
): Promise<Map<number, TaskWaitEnd>> {
  const timeoutSeconds = settings.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
  const deadline = timeoutSeconds > 0 ? Date.now() + timeoutSeconds * 1_000 : Infinity;
  const pollIntervalMs = settings.pollIntervalMs ?? WAIT_POLL_INTERVAL_MS;
  const states: TaskWaitState[] = targets.map((target) => ({ target, workerGapSince: null }));
  for (;;) {
    pollOnce(states, settings, deadline);
    const ended = states.filter((state) => state.end);
    const done = settings.mode === "any" ? ended.length > 0 : ended.length === states.length;
    if (done || settings.signal?.aborted) {
      return new Map(ended.map((state) => [state.target.id, state.end!]));
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, pollIntervalMs));
  }
}

/**
 * The `errorCode`/`nextSteps` of a wait that ended without a settled row.
 *
 * @param end - Timeout or failure
 * @param steps - Workspace the next steps name
 * @param taskKeys - The awaited tasks
 * @param pause - The worker's harness-chain pause, when every harness is usage-limited
 */
export function waitEndDetails(
  end: Extract<TaskWaitEnd, { kind: "timeout" | "failed" }>,
  steps: StepContext,
  taskKeys: readonly string[],
  pause: { chain: readonly string[]; untilMs: number } | null,
): ErrorDetails {
  if (end.kind === "timeout") {
    if (pause && end.status === "pending") {
      return errorDetails("harness_paused", steps, {
        nextSteps: harnessPausedSteps(steps, pause, taskKeys),
      });
    }
    return errorDetails("wait_timeout", steps, { nextSteps: [waitAgainStep(steps, taskKeys)] });
  }
  return errorDetails(end.reason === "disappeared" ? "not_found" : "no_worker", steps);
}
