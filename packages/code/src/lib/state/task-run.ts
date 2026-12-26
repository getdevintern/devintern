import type { PrFailureCode } from "../code-host/shared";
import { flushAnalytics, trackWorkerTaskRun } from "../observability/analytics";
import { reportAgentSessionOutcome } from "../task/agent-session-report";
import { recordTrialResult } from "../task/trial-result";
import { isTrialRun } from "../automation/trial-env";
import { endRun, getActiveRunContext, getActiveRunPrUrl, pendingRunFailure } from "./run-recorder";
import type { RunOutcomeDetail, RunStatus } from "./run-recorder";
import { describeRunFailure } from "./run-outcome";
import { VERSION } from "../cli/bootstrap";
import { writeRunOutcomeHint } from "../worker/run-outcome-protocol";

/** Classification, work status, and a note appended to the reason. */
export interface TaskRunOutcome extends RunOutcomeDetail {
  /** Appended after the reason (`<reason>; <note>`), e.g. where unfinished work went. */
  note?: string;
  /** Structured cause when a requested PR could not be created. */
  prFailureCode?: PrFailureCode;
}

/**
 * The outcome reason a non-successful run records: `<stage>: <cause>` when a
 * classified failure carries its cause (instead of the caller's generic
 * phrase), then the note.
 *
 * @param status - Terminal status
 * @param reason - The caller's reason
 * @param outcome - Classification and note
 */
export function composeOutcomeReason(
  status: Exclude<RunStatus, "in_progress">,
  reason: string | undefined,
  outcome: TaskRunOutcome = {},
): string | undefined {
  const failing = status === "failed" || status === "escalated" || status === "abandoned";
  const failure = failing ? (pendingRunFailure() ?? outcome.failure) : undefined;
  const head = describeRunFailure(failure) ?? reason;
  if (!outcome.note) return head;
  return head ? `${head}; ${outcome.note}` : outcome.note;
}

/** Finish the local run record and emit exactly one outcome event for worker tasks. */
export async function finishTaskRun(
  status: Exclude<RunStatus, "in_progress">,
  reason?: string,
  outcome: TaskRunOutcome = {},
): Promise<void> {
  // While the run is open and its worktree still holds the work.
  if (isTrialRun()) await recordTrialResult();
  const recorded = composeOutcomeReason(status, reason, outcome);
  const run = getActiveRunContext();
  const prUrl = getActiveRunPrUrl();
  // Without the note: it can name local paths, which must not reach Linear.
  const shared = composeOutcomeReason(status, reason, { failure: outcome.failure });
  endRun(status, recorded, {
    ...(outcome.failure ? { failure: outcome.failure } : {}),
    ...(outcome.work ? { work: outcome.work } : {}),
  });
  writeRunOutcomeHint({
    status,
    ...(recorded === undefined ? {} : { reason: recorded }),
    ...(prUrl ? { prUrl } : {}),
    ...(outcome.prFailureCode ? { prFailureCode: outcome.prFailureCode } : {}),
  });
  if (run) await reportAgentSessionOutcome(run, status, shared);
  const tracked = trackWorkerTaskRun(status, {
    cliVersion: VERSION,
    tracker: process.env.TASK_TRACKER || "jira",
  });
  if (tracked) {
    await flushAnalytics();
  }
}
