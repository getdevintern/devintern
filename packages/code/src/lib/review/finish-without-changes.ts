/** How an `address-review` run ends when the agent changed nothing. */
import { endRun } from "../state/run-recorder";
import { recordNoChangeExplanation } from "./ci-fix-explanation";
import { CiFixNoChangesError } from "./ci-fix-no-changes-error";
import { recordFeedbackOutcomes } from "./feedback-outcomes";
import type { FeedbackResolution } from "./feedback-outcomes";
import type { CiFailureFeedback } from "./formatter";

/**
 * Finish a run that produced no commits or working changes.
 *
 * A review run succeeds, after the agent's answers are posted on the change.
 * A CI-fix run keeps the agent's explanation and fails.
 *
 * @throws {CiFixNoChangesError} For a CI-fix run.
 */
export async function finishWithoutChanges(params: {
  adapter: { reportNoChanges?: (resolution: FeedbackResolution) => Promise<void> };
  ciFeedback: CiFailureFeedback | undefined;
  /** What the agent did with each comment; unset for a CI-fix run. */
  resolution: FeedbackResolution | undefined;
  /** Whether replies may be posted (neither `--no-reply` nor `--no-push`). */
  mayReply: boolean;
  prUrl: string;
  headSha: string;
  /** The agent's stdout. */
  answer: string | undefined;
}): Promise<void> {
  const { adapter, ciFeedback, resolution, mayReply, prUrl } = params;
  if (resolution && mayReply) {
    try {
      await adapter.reportNoChanges?.(resolution);
    } catch (error) {
      console.warn(`⚠️  Could not post the no-change reply: ${(error as Error).message}`);
    }
  }
  console.log("\n⚠️  No changes were made by @devintern/code");
  console.log(`   View PR: ${prUrl}`);
  if (ciFeedback) {
    recordNoChangeExplanation(
      ciFeedback.headSha ?? params.headSha,
      params.answer,
      ciFeedback.failureIds,
    );
    throw new CiFixNoChangesError();
  }
  endRun("succeeded", recordFeedbackOutcomes(resolution) ?? "agent made no changes");
}
