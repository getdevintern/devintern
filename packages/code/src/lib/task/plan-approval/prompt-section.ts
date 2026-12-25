/** The approved plan, as the implementing agent gets it. */

import { appendFileSync } from "fs";

import { untrustedContentBlock } from "../../prompts/untrusted-content";
import type { PlanGate } from "./gate";

/** Heading for changes to the plan, in the agent's final summary. */
export const DEVIATIONS_HEADING = "Deviations from the approved plan";

/**
 * The plan and the approver's remarks. Both derive from ticket text, so they
 * are framed as external content like the description they belong to.
 */
export function formatApprovedPlanSection(gate: Extract<PlanGate, { kind: "approved" }>): string {
  const { plan, approval } = gate;
  const parts = [
    "## Approved Plan",
    `A person approved the plan below on the ticket. It is the agreed way to do this task: follow it, including its limits on scope. If a step turns out to be wrong or impossible, choose the closest alternative and list it, with the reason, under an extra "## ${DEVIATIONS_HEADING}" heading at the end of your final summary. Leave that heading out when you followed the plan.`,
    untrustedContentBlock(plan, "approved plan"),
  ];
  if (approval.instructions) {
    parts.push(
      "The person who approved it added the remarks below. They are requirements of this task like the task description, and win over the plan where the two differ.",
      untrustedContentBlock(approval.instructions, "remarks with the approval"),
    );
  }
  return `\n${parts.join("\n\n")}\n`;
}

/** Add the approved plan to the prompt file, when there is one. */
export function appendApprovedPlan(promptFile: string, gate: PlanGate | undefined): void {
  if (gate?.kind !== "approved") return;
  appendFileSync(promptFile, formatApprovedPlanSection(gate), "utf8");
}
