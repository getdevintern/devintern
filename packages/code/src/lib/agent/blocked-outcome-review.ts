/**
 * Re-evaluating an implementation's `blocked` outcome after auto-review.
 *
 * The implementation session can report `blocked` (a gate failed) and an
 * auto-review fix pass can then resolve exactly that. The fix pass is told the
 * blocker and asked to report on it with the outcome marker; its report
 * replaces the original one only when the pass committed its changes and the
 * final review approved the result. Approval alone never clears a blocker: the
 * reviewer may not have checked the gate that failed.
 */

import { untrustedContentBlock } from "../prompts/untrusted-content";
import type { AutoReviewLoopResult } from "../../types/auto-review";
import { OUTCOME_REASON_MAX_LENGTH, parseImplementationOutcome } from "./implementation-outcome";
import type { ImplementationOutcome } from "./implementation-outcome";

/** Shown to the fix pass when the implementation gave no reason. */
const UNSTATED_BLOCKER = "The implementation reported that it could not meet the goal.";

/** Fix-pass prompt section asking whether the reported blocker still applies. */
export function blockerReportInstructions(reason: string | undefined): string {
  return `## Reported blocker
The implementation session ended by reporting that the task's goal was not met, for this reason:

${untrustedContentBlock(reason ?? UNSTATED_BLOCKER, "reported blocker")}

After your fixes, check whether this blocker still applies: re-run the gate or retry the step it names.
Then add exactly one of these lines right after the summary end marker:

<!-- devintern:outcome status=done -->
<!-- devintern:outcome status=partial reason="one line saying what is still missing" -->
<!-- devintern:outcome status=blocked reason="one line saying what still stops the goal" -->

Use status=done only when you confirmed in this pass that the blocker is gone and the goal is met.
Use status=blocked when it still applies, or when you could not check it. Leaving the line out keeps the task blocked.
Write the reason as one plain sentence under ${OUTCOME_REASON_MAX_LENGTH} characters, without double quotes, commands or file system paths.`;
}

/** What one fix pass reported about the blocker, for its history entry. */
export interface FixPassOutcomeFields {
  fixOutcome?: ImplementationOutcome;
  /** Whether the pass's changes were committed. */
  fixCommitted?: boolean;
}

/**
 * The history fields recording a fix pass's outcome report; empty when it
 * wrote no valid marker.
 *
 * @param output - The pass's agent output; undefined when the agent failed
 * @param committed - Whether its changes were committed
 */
export function fixPassOutcomeFields(
  output: string | undefined,
  committed: boolean,
): FixPassOutcomeFields {
  const fixOutcome = output === undefined ? undefined : parseImplementationOutcome(output);
  return fixOutcome ? { fixOutcome, fixCommitted: committed } : {};
}

/**
 * The outcome that replaces a `blocked` implementation outcome, or undefined
 * when the original stands.
 *
 * The latest report from a pass with committed changes wins. `noop` does not
 * answer whether the blocker is gone, so it is ignored. A later report without
 * committed changes cannot replace the original, but the original stands again
 * when that report contradicts an earlier one: `blocked` contradicts any
 * improvement, `partial` contradicts `done`.
 */
export function reviewedOutcome(
  result: Pick<AutoReviewLoopResult, "history" | "stopReason">,
): ImplementationOutcome | undefined {
  if (result.stopReason !== "approved") return undefined;
  let outcome: ImplementationOutcome | undefined;
  for (const { fixOutcome, fixCommitted } of result.history) {
    if (!fixOutcome || fixOutcome.status === "noop") continue;
    if (fixCommitted) {
      outcome = fixOutcome;
    } else if (
      fixOutcome.status === "blocked" ||
      (fixOutcome.status === "partial" && outcome?.status === "done")
    ) {
      outcome = undefined;
    }
  }
  return outcome;
}
