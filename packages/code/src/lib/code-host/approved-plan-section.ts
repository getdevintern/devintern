/**
 * The "Approved plan" section of a PR body: who approved the plan on the
 * ticket, how the result differs from it, and the plan itself.
 *
 * The plan, the name, and the deviations are ticket or agent text, so they are
 * contained before they are placed in the body.
 */

import { singleLineText } from "../prompts/untrusted-content";
import { containAgentText } from "../utils/agent-text";
import type { CodeHostRepository } from "./provider";
import { normalizeCodeHostUrl } from "./provider";
import type { RepositoryVisibility } from "./shared";

/** Heading of the section in the PR body. */
export const APPROVED_PLAN_LABEL = "Approved plan";

/** Heading under which an agent lists its changes to the plan, in its final summary. */
export const PLAN_DEVIATIONS_LABEL = "Deviations from the approved plan";

/** The plan a run implements, as a person approved it on the ticket. */
export interface ApprovedPlan {
  /** The plan as Markdown. */
  plan: string;
  /** Author name of the approving comment; left out when unknown or not to be published. */
  approvedBy?: string;
  /** Epoch ms. */
  approvedAt: number;
}

export interface ApprovedPlanSectionInput extends ApprovedPlan {
  /**
   * Differences verification found that the agent did not declare. Unset when
   * verification did not compare the result with the plan.
   */
  undeclaredDeviations?: readonly string[];
}

/** The start of a section {@link renderApprovedPlanSection} wrote. */
const RENDERED_SECTION =
  /^Approved (?:by .+ )?on the ticket on \d{4}-\d{2}-\d{2}\. (?:\*\*\d+ deviations? from the plan\.\*\*|No deviations (?:reported|found by verification)\.)$/;

/**
 * Whether the lines after an "Approved plan" heading are a section DevIntern
 * rendered. An agent may use the same heading in its summary, which must not
 * read as an approval.
 */
export function isRenderedPlanSection(following: readonly string[]): boolean {
  return RENDERED_SECTION.test(following.find((line) => line.trim() !== "")?.trim() ?? "");
}

/** "None.", "No deviations", "N/A": the agent says that it has nothing to list. */
const NOTHING_LISTED =
  /^(?:none|n\/a|no (?:remaining |further |other )?deviations?)(?: remain(?:ing)?| left| from the (?:approved )?plan)?\s*(?:[.!].*)?$/i;

/**
 * The items of a "Deviations from the approved plan" section, one line each.
 * Continuation lines and nested lists belong to their item; text without a
 * list is one item per paragraph.
 */
export function parsePlanDeviations(markdown: string): string[] {
  const items: string[] = [];
  let open = false;
  let sawList = false;
  for (const raw of markdown.split("\n")) {
    const bullet = /^ {0,1}(?:[-*+]|\d+[.)])\s+(.*)$/.exec(raw);
    const text = (bullet?.[1] ?? raw.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6})\s+/, "")).trim();
    if (!text) {
      // A blank line ends a paragraph, not a list item with indented text below.
      if (!sawList) open = false;
      continue;
    }
    if (bullet) {
      // "Two changes:" only introduces the list.
      if (!sawList && items.at(-1)?.endsWith(":")) items.pop();
      sawList = true;
    }
    if (bullet || !open) items.push(text);
    else items[items.length - 1] += ` ${text}`;
    open = true;
  }
  return items.filter((item) => !NOTHING_LISTED.test(item.replace(/^[*_]+|[*_]+$/g, "")));
}

/** The approver's name as inline text; empty when the tracker gave none. */
function approverName(name: string | undefined): string {
  const line = singleLineText(name ?? "").slice(0, 100);
  // Tracker clients fill a missing author with "Unknown".
  if (!line || line === "Unknown") return "";
  return containAgentText(line.replace(/[\\`*[\]]/g, "\\$&"));
}

/**
 * Render the section below its heading.
 *
 * @param input - The plan, its approval, and what verification found
 * @param declared - The agent's own deviations, from {@link parsePlanDeviations}
 */
export function renderApprovedPlanSection(
  input: ApprovedPlanSectionInput,
  declared: readonly string[],
): string {
  const { undeclaredDeviations } = input;
  const deviations = [...new Set([...declared, ...(undeclaredDeviations ?? [])])];
  const name = approverName(input.approvedBy);
  const date = new Date(input.approvedAt).toISOString().slice(0, 10);
  const approval = `Approved ${name ? `by ${name} ` : ""}on the ticket on ${date}.`;
  const count = `**${deviations.length} deviation${deviations.length === 1 ? "" : "s"} from the plan.**`;
  const none = undeclaredDeviations
    ? "No deviations found by verification."
    : "No deviations reported.";
  return [
    `${approval} ${deviations.length > 0 ? count : none}`,
    deviations.map((item) => `- ${containAgentText(singleLineText(item))}`).join("\n"),
    "<details>\n<summary>Show the plan</summary>",
    containAgentText(input.plan.trim()),
    "</details>",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Whether the run's ticket is an issue of the repository the PR is opened in. */
function isIssueOfRepository(
  repository: Pick<CodeHostRepository, "provider" | "projectPath" | "instanceUrl">,
  env: Record<string, string | undefined>,
): boolean {
  const { provider, projectPath, instanceUrl } = repository;
  if (env.TASK_TRACKER !== provider) return false;
  const project = provider === "gitlab" ? env.GITLAB_PROJECT : env.GITHUB_REPO;
  if (project?.trim().toLowerCase() !== projectPath.toLowerCase()) return false;
  if (provider !== "gitlab") return provider === "github";
  try {
    const tracker = normalizeCodeHostUrl(env.GITLAB_BASE_URL || "https://gitlab.com");
    return tracker === normalizeCodeHostUrl(instanceUrl);
  } catch {
    return false;
  }
}

/**
 * The approved plan without the approver's name where the PR would publish it:
 * the ticket is in another tracker, and the repository is not confirmed private.
 */
export async function withPublishableApprover<T extends ApprovedPlan>(
  plan: T,
  repository: Parameters<typeof isIssueOfRepository>[0],
  visibility: () => Promise<RepositoryVisibility | undefined>,
  env: Record<string, string | undefined> = process.env,
): Promise<T> {
  if (!plan.approvedBy || isIssueOfRepository(repository, env)) return plan;
  const found = await visibility().catch(() => undefined);
  return found === "private" ? plan : { ...plan, approvedBy: undefined };
}
