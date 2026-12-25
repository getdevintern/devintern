/** How a run that ended at plan approval is recorded; read by stats and the advisor. */

/** Failure stage of a run that waits for a plan's approval, or failed to post one. */
export const PLAN_APPROVAL_STAGE = "plan_approval";

/** Outcome reason of a run whose plan nobody approved yet. */
export const PLAN_WAIT_REASON = "plan waits for approval on the ticket";

/** Outcome reason when the plan has nowhere to go. */
export const PLAN_COMMENTS_OFF_REASON =
  "a plan has to be approved on the ticket first, but ticket comments are off (--skip-comments)";

/** Whether a run ended by asking for a plan's approval, which is not a failure. */
export function endedAtPlanApproval(run: {
  status: string;
  outcomeClass?: string | null;
  failureStage?: string | null;
}): boolean {
  return (
    run.status === "escalated" &&
    run.outcomeClass === "review_hold" &&
    run.failureStage === PLAN_APPROVAL_STAGE
  );
}
