/** Parses the JSON verdict of a review or verification agent. */

import type { ReviewFeedback, ReviewPriority } from "../../types/auto-review";
import { parseAgentJsonObject } from "../agent/json";
import {
  downgradeContradictoryApproval,
  validateReviewFeedback,
  validateReviewFeedbackStructure,
} from "./feedback";

/** Options for {@link parseReviewFeedback}. */
export interface ParseReviewFeedbackOptions {
  /** Lowest finding priority that invalidates an approval. Defaults to `medium`. */
  minPriority?: ReviewPriority;
  /**
   * Whether an approval that contradicts `minPriority` is rejected. Defaults to
   * `true`, which is what the auto-review loop wants. A step that owns the
   * policy passes `false`, gets the verdict, and decides for itself — `verify`
   * downgrades the contradiction to a rejection so `onFail` governs.
   */
  enforceApproval?: boolean;
  /**
   * Resolve a contradictory approval as `approved: false` (findings kept)
   * instead of rejecting it. Defaults to `false`. The auto-review loop sets
   * this so the findings reach the fix step rather than erroring the loop.
   * Ignored when `enforceApproval` is `false`.
   */
  downgradeContradictoryApproval?: boolean;
}

/**
 * Parse structured JSON review feedback from agent output.
 *
 * @param agentOutput - Raw stdout from the review agent
 * @param options - Approval policy for this caller
 * @returns Validated {@link ReviewFeedback} object
 * @throws When no JSON is found or the structure is invalid
 */
export function parseReviewFeedback(
  agentOutput: string,
  options: ParseReviewFeedbackOptions = {},
): ReviewFeedback {
  try {
    const feedback = parseAgentJsonObject(agentOutput, "approved");

    if (options.enforceApproval === false) {
      // Schema only: the caller resolves contradictions against its own policy.
      validateReviewFeedbackStructure(feedback);
    } else if (options.downgradeContradictoryApproval) {
      validateReviewFeedbackStructure(feedback);
      const minPriority = options.minPriority ?? "medium";
      if (downgradeContradictoryApproval(feedback, minPriority)) {
        console.log(
          `⚠️  Review approved with unresolved ${minPriority}-or-higher findings; treating it as not approved.`,
        );
      }
    } else {
      validateReviewFeedback(feedback, options.minPriority);
    }
    return feedback;
  } catch (error) {
    throw new Error(`Failed to parse review feedback JSON: ${error}`);
  }
}
