/** The implementation summary a delivery posts on its ticket. */

import { postImplementationComment } from "../task/implementation-comment";
import type { DeliveryBriefing } from "./delivery-summary";
import { extractImplementationSummary } from "./implementation-summary";
import type { FinalizeContext } from "./run-harness-git";

interface DeliverySummary {
  output: string;
  planRetry?: boolean;
  briefing: DeliveryBriefing;
}

/** Best-effort: a failed comment never fails the delivery. */
export async function postDeliverySummary(
  ctx: FinalizeContext,
  state: DeliverySummary,
): Promise<void> {
  const { taskKey, taskSummary, tracker, skipComments } = ctx;
  if (
    !(state.planRetry && !ctx.createPr) &&
    taskKey &&
    tracker &&
    state.output.trim() &&
    !skipComments
  ) {
    try {
      if (!state.planRetry) console.log("\n💬 Posting implementation summary to task tracker...");
      await postImplementationComment(
        tracker,
        taskKey,
        extractImplementationSummary(state.briefing.render(state.output)),
        taskSummary,
      );
    } catch (error) {
      console.warn(`⚠️  Failed to post implementation comment: ${error}`);
      if (!state.planRetry) {
        console.log(
          ctx.createPr
            ? "   Push succeeded, but task tracker comment failed"
            : "   Commit succeeded, but task tracker comment failed",
        );
      }
    }
  } else if (skipComments && taskKey && !state.planRetry) {
    console.log("\n⏭️  Skipping task tracker comment posting (--skip-comments)");
  }
}
