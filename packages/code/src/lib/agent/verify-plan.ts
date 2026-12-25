/**
 * Checking a run against the plan a person approved on the ticket: what the
 * verifier is asked, what its answer means, and what later passes are told so
 * that the list of deviations stays current.
 */

import { z } from "zod";

import type { AutoReviewLoopOptions, ReviewFeedbackItem } from "../../types/auto-review";
import { parsePlanDeviations, PLAN_DEVIATIONS_LABEL } from "../code-host/approved-plan-section";
import type { ApprovedPlan, ApprovedPlanSectionInput } from "../code-host/approved-plan-section";
import { parseSummary } from "../code-host/pr-body";
import { singleLineText, untrustedContentBlock } from "../prompts/untrusted-content";
import { readTreeSha } from "../utils/git-head";
import type { DeliveryBriefing } from "./delivery-summary";

const STATUSES = ["followed", "changed", "missing", "not-included"] as const;

/** One step of the plan, or one thing done that the plan leaves out, as the verifier saw it. */
const planEntrySchema = z.object({
  step: z.union([z.string(), z.number()]).transform(String).catch(""),
  status: z
    .string()
    .transform((status) => status.trim().toLowerCase().replace(/\s+/g, "-"))
    .pipe(z.enum(STATUSES)),
  declared: z.boolean().catch(false),
  difference: z.string().transform(singleLineText).catch(""),
});
const planVerdictSchema = z.array(planEntrySchema).min(1);

type PlanEntry = z.infer<typeof planEntrySchema>;

/** What a verification says about the approved plan. */
export interface PlanCheck {
  /** Differences the implementing agent did not declare, for the PR body. */
  undeclared: string[];
  /** The undeclared differences that count as findings. */
  findings: ReviewFeedbackItem[];
}

/** Appended to the verify prompt of a run with an approved plan, after the task that holds the plan. */
export function planCheckSection(declared: readonly string[]): string {
  const list = declared.length > 0 ? declared.map((item) => `- ${item}`).join("\n") : "(none)";
  return `## Approved plan check
The task above contains an "Approved Plan" that a person agreed to before the work started. Compare the implementation with it and add a "plan" array to your JSON: "plan":[{"step":"1","status":"followed|changed|missing|not-included","declared":true,"difference":"one sentence"}].
- Give one entry for every numbered step of the plan's approach. "followed": done as planned. "changed": done another way. "missing": not done. The approver's remarks win over the plan, so work that follows them is "followed".
- Give one more entry, with status "not-included" and an empty step, for each thing the diff does although the plan lists it under "Not included".
- "difference" says what differs from the plan; leave it empty for a followed step.
- "declared" is true only when the implementing agent lists that same difference below and gives a reason for it.
- "Files likely to change" is a guess. Never report extra, different, or untouched files, here or in "items".
- Do not repeat differences from the plan in "items", and do not withhold approval because of them; undeclared missing steps and not-included work are turned into findings from this array. The ticket's requirements still decide: when one of them is not met, report it in "items" as usual, declared or not.

Deviations the implementing agent declared:
${untrustedContentBlock(list, "declared deviations")}`;
}

/** The difference as one line of the PR body's list. */
function describe({ step, status, difference }: PlanEntry): string {
  if (status === "not-included") {
    return `Outside the plan: ${difference || "work the plan lists as not included."}`;
  }
  const number = /\d+/.exec(step)?.[0];
  const subject = number ? `Step ${number}` : singleLineText(step) || "A step";
  const text = difference.replace(/^step \d+\s*[:.-]\s*/i, "");
  if (status === "missing") return `${subject} (not done)${text ? `: ${text}` : ""}`;
  return `${subject}: ${text || "done differently from the plan."}`;
}

function finding(entry: PlanEntry): ReviewFeedbackItem {
  return {
    priority: "high",
    category: "bug",
    issue: `The result differs from the approved plan and the difference was not declared. ${describe(entry)}`,
    suggestion:
      entry.status === "missing"
        ? `Do the step as planned. If it is wrong or impossible, list it with the reason under "## ${PLAN_DEVIATIONS_LABEL}" in your final summary.`
        : `Remove the work the plan leaves out. If the task needs it, list it with the reason under "## ${PLAN_DEVIATIONS_LABEL}" in your final summary.`,
  };
}

/** How many numbered steps the plan has. */
function countSteps(plan: string): number {
  return plan.match(/^\d+\. /gm)?.length ?? 0;
}

/**
 * Read the verdict's optional `plan` field.
 *
 * @param raw - The field as the agent wrote it
 * @param plan - The approved plan
 * @param declared - The deviations the implementing agent declared; without
 *   any, the verifier's claim that one was declared does not count
 * @returns The check, or undefined when the verdict does not compare the plan
 */
export function readPlanCheck(
  raw: unknown,
  plan: string,
  declared: readonly string[],
): PlanCheck | undefined {
  const parsed = planVerdictSchema.safeParse(raw);
  if (!parsed.success) {
    if (raw !== undefined) {
      console.warn(
        "⚠️  Verification's comparison with the approved plan is unreadable; ignoring it",
      );
    }
    return undefined;
  }
  const undeclared = parsed.data.filter(
    (entry) => entry.status !== "followed" && !(entry.declared && declared.length > 0),
  );
  const steps = new Set(
    parsed.data.filter(({ status }) => status !== "not-included").map(({ step }) => step.trim()),
  );
  // "Nothing found" holds only when every step was looked at.
  if (undeclared.length === 0 && steps.size < countSteps(plan)) return undefined;
  return {
    undeclared: undeclared.map(describe),
    findings: undeclared.filter(({ status }) => status !== "changed").map(finding),
  };
}

/**
 * Tell a pass that changes code after the implementation to report the
 * deviations that are left, so that its list can replace the earlier one.
 *
 * @param current - The deviations known so far
 * @param hasRemarks - Whether the approver added remarks, which can overrule a step
 */
function planDeviationsNote(current: readonly string[], hasRemarks: boolean): string {
  const known =
    current.length > 0
      ? `Known deviations so far:\n${untrustedContentBlock(current.map((item) => `- ${item}`).join("\n"), "known deviations")}`
      : "No deviations are known so far.";
  const remarks = hasRemarks
    ? " The remarks that person added with the approval win over the plan where the two differ: follow them there, and do not list doing so as a deviation."
    : "";
  return `## Deviations from the plan
This task follows a plan a person approved. Keep to it.${remarks} End your final summary, inside the markers, with a "## ${PLAN_DEVIATIONS_LABEL}" section that lists every deviation that exists after your changes, one bullet each, with the step and the reason: the known ones that still apply, and new ones. Leave out those you resolved. Write "None" when there are none.

${known}`;
}

/** The parts of the delivery state the notes read. */
interface PlanRun {
  context: { approvedPlan?: ApprovedPlan };
  briefing: DeliveryBriefing;
}

/** Ask a repair session for the deviations it leaves; its task text already holds the plan. */
export function withPlanNote({ context, briefing }: PlanRun, prompt: string): string {
  if (!context.approvedPlan) return prompt;
  return `${prompt}\n\n${planDeviationsNote(briefing.planDeviations(), Boolean(context.approvedPlan.instructions))}`;
}

/** The note for auto-review's fix prompts, which carry neither the task nor the plan. */
export function planFixNote({
  context,
  briefing,
}: PlanRun): AutoReviewLoopOptions["fixNote"] | undefined {
  if (!context.approvedPlan) return undefined;
  const { plan, instructions } = context.approvedPlan;
  const before = briefing.planDeviations();
  return (history) => {
    // The loop reports its passes only when it ends normally, so a pass before
    // a crash or a usage limit has to count from here.
    briefing.planCheck.expireClean();
    // The latest fix pass that reported a list knows best.
    const reported = history
      .map((entry) => parseSummary(entry.fixSummary).planDeviations)
      .filter(Boolean)
      .at(-1);
    const known = reported === undefined ? before : parsePlanDeviations(reported);
    const parts = [
      planDeviationsNote(known, Boolean(instructions)),
      `The approved plan:\n${untrustedContentBlock(plan, "approved plan")}`,
    ];
    if (instructions) {
      parts.push(
        `The approver's remarks, which win over the plan:\n${untrustedContentBlock(instructions, "remarks with the approval")}`,
      );
    }
    return parts.join("\n\n");
  };
}

/**
 * The plan with what verification found, for the PR body.
 *
 * @param headTree - Tree hash of the commit the PR ships
 */
export function approvedPlanForPr(
  { context, briefing }: PlanRun,
  headTree: string | undefined = readTreeSha("HEAD"),
): ApprovedPlanSectionInput | undefined {
  if (!context.approvedPlan) return undefined;
  return {
    ...context.approvedPlan,
    undeclaredDeviations: briefing.planCheck.undeclaredAt(headTree),
  };
}
