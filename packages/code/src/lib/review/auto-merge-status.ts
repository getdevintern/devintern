/**
 * What auto-merge shows on the pull request: the status comment and the
 * policy labels. Never touches the PR in dry runs, and a failed update only
 * warns, so reporting cannot change the outcome.
 */

import { buildAutoMergeStatusComment, withOperatorTask } from "./auto-merge-comment";
import type { AutoMergeCommentStatus } from "./auto-merge-comment";
import { ciWaitKey } from "./auto-merge-ci-gate";
import type { GateContext, MergeDecision } from "./auto-merge-decision";
import type { AutoMergeResult } from "./auto-merge-types";

/**
 * Explain on the PR why it was left open: the decision's reason, or, on a
 * head's last attempt, that the check kept failing. Posts nothing for a
 * merge (announced when it happens) or a failure that will be retried.
 */
export async function reportDecision(
  ctx: GateContext,
  decision: MergeDecision,
  result: AutoMergeResult,
): Promise<void> {
  const { options, pr } = ctx;
  const finalFailure = result.outcome === "failed" && options.lastAttempt;
  // A CI wait the PR already shows (same head, same reason) is not re-posted.
  const alreadyPosted =
    decision.kind === "stop" &&
    decision.ciWait === true &&
    ciWaitKey(decision.ciWaitProblem, decision.message) === options.ciWaitPosted;
  // Pending checks usually resolve on their own: the comment explains the
  // wait, but the review label (a call for a human) is not added for it.
  const labelLeftOpen = !(decision.kind === "stop" && decision.ciWaitProblem === "pending");
  if (alreadyPosted) {
    // The status comment is already in place; re-add the label (idempotent)
    // in case it was removed while the PR still waits.
    if (labelLeftOpen) await syncLabel(ctx, options.policy.reviewLabel, true);
  } else if (decision.kind === "stop" && decision.leftOpen && result.outcome !== "failed") {
    // Failures (an unreadable check status) are retried: only the final
    // attempt below posts, like any other failure.
    await postStatus(
      ctx,
      {
        kind: "left-open",
        headSha: pr.head.sha,
        reason: decision.leftOpen,
        // Only an agent review is final for the PR: free rejections are
        // checked again on the next commit.
        ...(options.policy.recheckOnPush === false && decision.reviewed
          ? { recheckOnPush: false }
          : {}),
      },
      { syncLabel: labelLeftOpen },
    );
  } else if (finalFailure) {
    // The worker stops retrying this head after this attempt.
    await postStatus(ctx, {
      kind: "left-open",
      headSha: pr.head.sha,
      reason: {
        kind: "not-evaluable",
        detail: `the automatic check kept failing (${result.message})`,
      },
      // No "not checked again" footer: the worker gives up on this head
      // only, so new commits are checked again whatever recheckOnPush is.
    });
  }
}
/**
 * Create or edit the PR's status comment and sync the review label: added
 * when the PR is left open, removed on merge. Never in dry runs; failures
 * only warn.
 */
export async function postStatus(
  ctx: GateContext,
  status: AutoMergeCommentStatus,
  options: { syncLabel?: boolean } = {},
): Promise<void> {
  if (ctx.options.dryRun || ctx.options.noComment) return;
  const withTask = withOperatorTask(status, ctx.operatorTaskKey);
  try {
    await ctx.github.upsertStatusComment(buildAutoMergeStatusComment(withTask));
  } catch (error) {
    console.warn(`⚠️  Failed to update the auto-merge status comment: ${(error as Error).message}`);
  }
  if (options.syncLabel === false) return;
  await syncLabel(ctx, ctx.options.policy.reviewLabel, status.kind === "left-open");
}

/** Add or remove a policy label; never in dry runs; failures only warn. */
export async function syncLabel(ctx: GateContext, rawLabel: string | undefined, add: boolean) {
  const label = rawLabel?.trim();
  if (ctx.options.dryRun || ctx.options.noComment || !label) return;
  await (add ? ctx.github.addLabel(label) : ctx.github.removeLabel(label)).catch((error: Error) =>
    console.warn(`⚠️  Failed to ${add ? "add" : "remove"} the ${label} label: ${error.message}`),
  );
}
