/**
 * The option a supervisor recommends for a question it asks: checked when the
 * question is recorded, and written the same way wherever it is shown as text.
 */

import { redactText } from "@devintern/utils";

import type { QuestionRecommendation } from "../state/plan-supervision";

/** Longest stored reason; a longer one is cut, not refused. */
export const MAX_RECOMMENDATION_REASON_CHARS = 300;

/** What the supervisor passed about its recommendation. */
export interface RecommendationInput {
  options?: readonly string[];
  recommendedOption?: string;
  recommendationReason?: string;
}

/** One line of at most the stored length; redacted first, so a cut cannot leave half a secret. */
function shortReason(reason: string): string {
  const line = reason.replace(/\s+/g, " ").trim();
  if (line.length <= MAX_RECOMMENDATION_REASON_CHARS) return line;
  return `${redactText(line).slice(0, MAX_RECOMMENDATION_REASON_CHARS - 1)}…`;
}

/**
 * The recommendation to store with a question. An unusable one never costs the
 * question: it is left out, and `problem` says why.
 */
export function checkRecommendation(input: RecommendationInput): {
  recommendation?: QuestionRecommendation;
  problem?: string;
} {
  const { options, recommendedOption: option } = input;
  const reason = shortReason(input.recommendationReason ?? "");
  if (option === undefined) {
    return reason ? { problem: "recommendationReason needs a recommendedOption" } : {};
  }
  if (!options?.includes(option)) {
    return { problem: "recommendedOption must be one of the options" };
  }
  return { recommendation: { option, ...(reason ? { reason } : {}) } };
}

/**
 * The text lines that show a recommendation; none without one. Separate from
 * the option list, so an option is always listed exactly as it is answered.
 */
export function recommendationLines(recommendation: QuestionRecommendation | undefined): string[] {
  if (!recommendation) return [];
  const { option, reason } = recommendation;
  return [`Recommended: ${option}`, ...(reason ? [`Why: ${reason}`] : [])];
}
