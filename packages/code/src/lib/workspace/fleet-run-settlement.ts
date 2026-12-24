/**
 * How a fleet task run that was stopped, or never started, settles: the run
 * record, the usage-limit wait, and the outcome reported to the caller.
 */

import type { TaskExecutionResult, TaskPollOutcome } from "../acquirers/task-polling";
import { clearUsageLimitWait } from "../state/usage-limit-waits";
import { JobNotStartedError, JobWithdrawnError } from "../worker/supervisor";
import type { TeamConfig } from "./config";
import { abandonStoppedRun } from "./fleet-run-records";
import { workspaceDbPath } from "./paths";

/**
 * Bookkeeping once a task's process is gone: a task stopped from Linear has its
 * run abandoned, and a settled or withdrawn task stops waiting for a usage
 * limit (a shutdown drain keeps the wait).
 */
export function settleStoppedOrWaiting(
  deps: { workspaceDir: string; team?: TeamConfig },
  options: { signal?: AbortSignal },
  run: {
    taskKey: string;
    startedAt: number;
    stopper: AbortController;
    result: TaskExecutionResult;
  },
): void {
  const dbPath = workspaceDbPath(deps.workspaceDir);
  if (run.stopper.signal.aborted) abandonStoppedRun(dbPath, run.taskKey, run.startedAt);
  const withdrawn = run.stopper.signal.aborted || options.signal?.aborted;
  if (withdrawn || (run.result !== "deferred" && run.result !== "interrupted")) {
    clearUsageLimitWait(dbPath, run.taskKey, deps.team?.name);
  }
}

/** Outcome of a task whose supervisor job rejected. */
export function settleScheduleError(
  error: unknown,
  deps: { workspaceDir: string; team?: TeamConfig },
  options: { onNotAdmitted?: () => void },
  run: { taskKey: string; repo: string; scope: string },
): TaskPollOutcome {
  if (error instanceof JobWithdrawnError) {
    clearUsageLimitWait(workspaceDbPath(deps.workspaceDir), run.taskKey, deps.team?.name);
    return "interrupted";
  }
  if (error instanceof JobNotStartedError) {
    options.onNotAdmitted?.();
    return "deferred";
  }
  console.error(
    `❌ ${run.scope} ${run.taskKey} failed in repo "${run.repo}": ${(error as Error).message}`,
  );
  return false;
}
