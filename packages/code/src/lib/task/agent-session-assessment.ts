/** Feasibility assessment Markdown for a Linear agent session. */

import type { ClarityAssessment } from "../agent/clarity";

function section(title: string, items: string[]): string[] {
  return items.length > 0 ? ["", `**${title}**`, ...items.map((item) => `- ${item}`)] : [];
}

function issueLines(assessment: ClarityAssessment): string[] {
  return assessment.issues.map((issue) => `${issue.category}: ${issue.description}`);
}

/**
 * The assessment as a `thought`. For an issue that is not ready, what is
 * missing is left to {@link formatMissingDetails}, which follows it.
 */
export function formatAssessmentThought(assessment: ClarityAssessment): string {
  const ready = assessment.isImplementable;
  return [
    `**Feasibility: ${ready ? "ready" : "not ready"}** (clarity ${assessment.clarityScore}/10)`,
    "",
    assessment.summary,
    ...(ready ? section("Issues", issueLines(assessment)) : []),
    ...(ready ? section("Recommendations", assessment.recommendations) : []),
    ...section("Assumptions", assessment.assumptions),
    ...section("Out of scope", assessment.outOfScope),
  ].join("\n");
}

/** The question that ends the session of an issue that is not ready. */
export function formatMissingDetails(taskKey: string, assessment: ClarityAssessment): string {
  return [
    `DevIntern needs more detail before it can implement ${taskKey}.`,
    ...section("Missing or unclear", issueLines(assessment)),
    ...section("What would help", assessment.recommendations),
    "",
    "Add the details to the issue description or a comment, then delegate the issue to " +
      "DevIntern again.",
  ].join("\n");
}
