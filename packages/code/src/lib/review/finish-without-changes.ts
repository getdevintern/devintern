/** How an `address-review` run ends when the agent changed nothing. */
import { endRun } from "../state/run-recorder";
import { recordNoChangeExplanation } from "./ci-fix-explanation";
import { CiFixNoChangesError } from "./ci-fix-no-changes-error";
import type { CiFailureFeedback } from "./formatter";

/**
 * Finish a run that produced no commits or working changes.
 *
 * A review run succeeds, after telling whoever asked (a dashboard request).
 * A CI-fix run keeps the agent's explanation and fails.
 *
 * @throws {CiFixNoChangesError} For a CI-fix run.
 */
export async function finishWithoutChanges(params: {
  adapter: { reportNoChanges?: () => Promise<void> };
  ciFeedback: CiFailureFeedback | undefined;
  noReply: boolean;
  prUrl: string;
  headSha: string;
  /** The agent's stdout. */
  answer: string | undefined;
}): Promise<void> {
  const { adapter, ciFeedback, noReply, prUrl } = params;
  if (!ciFeedback && !noReply) {
    try {
      await adapter.reportNoChanges?.();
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
  endRun("succeeded", "agent made no changes");
}
