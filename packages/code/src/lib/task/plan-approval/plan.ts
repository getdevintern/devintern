/** The plan an agent proposes: its prompt, its JSON answer, and how it reads on the ticket. */

import {
  detectMaxTurnsReached,
  isConstrainedMode,
  resolveExecutablePathWithRetry,
} from "@devintern/agent-harness";
import type { ResolvedHarness } from "@devintern/agent-harness";
import { z } from "zod";

import type { Comment, FormattedTaskDetails } from "../../../types/task-tracker";
import { runAnalysisAgent } from "../../agent/analysis-agent";
import { ReadonlyAnalysisError, runAnalysisWithFallback } from "../../agent/analysis-mode";
import { parseAgentJsonObject } from "../../agent/json";
import { loadPrompt } from "../../prompts/loader";
import type { LoadPromptOptions } from "../../prompts/loader";
import { singleLineText, untrustedContentBlock } from "../../prompts/untrusted-content";
import { TaskFormatter } from "../formatter";
import { commentText } from "./comment-text";

/** Enough to read a repository; a plan is not an implementation. */
const PLAN_MAX_TURNS = 60;

/** Far above the 300 words asked for, and below every tracker's comment limit. */
const MAX_PLAN_LENGTH = 10_000;

const line = z.string().transform(singleLineText);
const lines = z
  .array(line)
  .catch([])
  .transform((items) => items.filter(Boolean));

const planSchema = z.object({
  change: line.catch(""),
  summary: line.refine((text) => text !== "", "the summary is empty"),
  approach: z
    .array(line)
    .transform((steps) => steps.filter(Boolean))
    .refine((steps) => steps.length > 0, "the approach is empty"),
  files: z
    .array(z.object({ path: line, isNew: z.boolean().catch(false) }))
    .catch([])
    .transform((files) => files.filter(({ path }) => path !== "")),
  tests: line.catch(""),
  notIncluded: lines,
  decisions: lines,
});

type ProposedPlan = z.infer<typeof planSchema>;

/** The plan before the one being written, and why it is not the last one. */
export interface PreviousPlan {
  plan: string;
  /** Comments since that plan, oldest first. */
  feedback: readonly Comment[];
  descriptionChanged: boolean;
}

/** `- one` / `- two` below a bold label, or the only item next to it. */
function labeled(label: string, items: readonly string[]): string | undefined {
  if (items.length === 0) return undefined;
  if (items.length === 1) return `**${label}:** ${items[0]}`;
  return [`**${label}:**`, "", ...items.map((item) => `- ${item}`)].join("\n");
}

/** The plan as Markdown, without the comment's heading and reply line. */
export function renderPlan(plan: ProposedPlan): string {
  const files = plan.files
    .map(({ path, isNew }) => `\`${path.replaceAll("`", "")}\`${isNew ? " (new)" : ""}`)
    .join(", ");
  return [
    plan.change ? `**Changed since the last plan:** ${plan.change}` : undefined,
    plan.summary,
    ["**Approach**", "", ...plan.approach.map((step, index) => `${index + 1}. ${step}`)].join("\n"),
    files ? `**Files likely to change:** ${files}` : undefined,
    plan.tests ? `**Tests:** ${plan.tests}` : undefined,
    labeled("Not included", plan.notIncluded),
    labeled("Decisions to check", plan.decisions),
  ]
    .filter((part) => part !== undefined)
    .join("\n\n");
}

/**
 * Read the plan from an agent's output.
 *
 * @returns The plan as Markdown
 * @throws When the output holds no usable plan
 */
export function parsePlan(output: string): string {
  if (detectMaxTurnsReached(output, "")) throw new Error("the agent reached its turn limit");
  if (output.trim() === "") throw new Error("the agent returned nothing");
  const parsed = planSchema.safeParse(parseAgentJsonObject(output, "approach"));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const plan = renderPlan(parsed.data);
  if (plan.length > MAX_PLAN_LENGTH) throw new Error("the plan is too long for a comment");
  return plan;
}

function previousPlanSection(previous: PreviousPlan | undefined): string {
  if (!previous) return "";
  const parts = [
    "## Previous Plan",
    previous.descriptionChanged
      ? "The task description changed after this plan was posted. Write a new plan for the current description."
      : "A person read this plan and did not approve it. Write a new plan that answers their comments.",
    untrustedContentBlock(previous.plan, "previous plan"),
  ];
  const feedback = previous.feedback
    .map((comment) => `**${comment.author}**: ${commentText(comment)}`)
    .join("\n\n");
  if (feedback) {
    parts.push("## Comments Since That Plan", untrustedContentBlock(feedback, "plan feedback"));
  }
  return parts.join("\n\n");
}

/** Build the prompt that asks for a plan. */
export function formatPlanPrompt(
  input: {
    taskDetails: FormattedTaskDetails;
    trackerBaseUrl?: string;
    attachmentMap?: Map<string, string>;
    previous?: PreviousPlan;
  },
  promptOptions: LoadPromptOptions = {},
): string {
  return loadPrompt(
    "plan-approval",
    {
      ...TaskFormatter.ticketPromptFields(
        input.taskDetails,
        input.trackerBaseUrl,
        input.attachmentMap,
      ),
      previousPlan: previousPlanSection(input.previous),
    },
    promptOptions,
  );
}

/**
 * Let the agent study the repository and propose a plan.
 *
 * @returns The plan as Markdown
 * @throws When the agent fails or its output holds no usable plan; usage limits
 *   and start failures keep their types so the worker can fail over
 */
export async function proposePlan(
  agent: ResolvedHarness,
  taskKey: string,
  prompt: string,
): Promise<string> {
  const { harness, path: executablePath } = agent;
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    displayName: harness.displayName,
  });
  console.log(`\n📝 Writing a plan for approval with ${harness.displayName}...`);
  return runAnalysisWithFallback(harness, PLAN_MAX_TURNS, async (runOptions) => {
    const { stdout } = await runAnalysisAgent({
      harness,
      executablePath,
      resolvedPath,
      prompt,
      taskKey,
      activity: "plan",
      logLabel: "plan-approval",
      step: "plan-approval",
      runOptions,
      parse: parsePlan,
    });
    try {
      return parsePlan(stdout);
    } catch (error) {
      const reason = `no usable plan: ${(error as Error).message}`;
      throw isConstrainedMode(runOptions.mode)
        ? new ReadonlyAnalysisError(reason)
        : new Error(reason);
    }
  });
}
