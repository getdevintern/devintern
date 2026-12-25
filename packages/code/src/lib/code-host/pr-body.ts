import { extractImplementationSummary } from "../agent/implementation-summary";
import type { StackBase } from "../dependencies/gate";
import {
  isStackBaseReleased,
  parseStackedOnMarker,
  stackBaseFromEnv,
} from "../dependencies/stacked-base";
import {
  APPROVED_PLAN_LABEL,
  isRenderedPlanSection,
  parsePlanDeviations,
  PLAN_DEVIATIONS_LABEL,
  renderApprovedPlanSection,
} from "./approved-plan-section";
import type { ApprovedPlanSectionInput } from "./approved-plan-section";

/**
 * Structured PR-body template.
 *
 * A PR body is a one-minute briefing for a reviewer who already has the diff:
 * why the change exists, what it changed, what it leaves out, what it could
 * break, and how it was verified. The builder always emits every section; a
 * section the agent did not supply is marked `N/A` rather than dropped, so a
 * reviewer can tell "nothing to say" apart from "forgot".
 *
 * When the agent's implementation summary already carries one of these
 * sections (any `##` or `###` heading with a recognized name), it is reused
 * verbatim. Several recognized headings that map to the same section (such as
 * `In scope` and `Out of scope`) are merged, not dropped. Otherwise the
 * summary as a whole becomes "What changed".
 */

/** Canonical section keys in template order. */
export const PR_BODY_SECTION_KEYS = [
  "why",
  "what-changed",
  "scope",
  "tradeoffs",
  "blast-radius",
  "verification",
] as const;

export type PrBodySectionKey = (typeof PR_BODY_SECTION_KEYS)[number];

/** Rendered heading for each canonical section. */
const PR_BODY_SECTION_LABELS: Record<PrBodySectionKey, string> = {
  why: "Why",
  "what-changed": "What changed",
  scope: "Scope",
  tradeoffs: "Tradeoffs",
  "blast-radius": "Blast Radius",
  verification: "Verification",
};

/** Marker used when a section has no content to report. */
const NOT_APPLICABLE = "N/A";

/**
 * Heading for open auto-review findings, which sits after the template
 * sections. Recognized when a body is rebuilt so the findings stay out of
 * Verification and are emitted exactly once instead of being folded into the
 * last section.
 */
export const OPEN_REVIEW_FINDINGS_LABEL = "Open review findings";

/** Normalized form of {@link OPEN_REVIEW_FINDINGS_LABEL}. */
const OPEN_REVIEW_FINDINGS_ALIAS = "open review findings";

/**
 * Heading for requirements this repository cannot satisfy. It opens the body so
 * a reviewer does not read the PR as resolving the whole task.
 */
export const REMAINING_WORK_LABEL = "Remaining work outside this repository";

/** Normalized form of {@link REMAINING_WORK_LABEL}. */
const REMAINING_WORK_ALIAS = "remaining work outside this repository";

/** Landing page (with attribution) linked from the footer of DevIntern PRs. */
const PR_ATTRIBUTION_URL = "https://devintern.com/?ref=pr-footer";

/** Footer emitted before attribution existed; stripped when a body is rebuilt. */
const LEGACY_PR_FOOTER = "*This PR was automatically created by @devintern/code*";

/** A footer line: the attribution marker, optionally naming the source task. */
const PR_ATTRIBUTION_LINE =
  /^🤖 Opened by \[DevIntern\]\(https:\/\/devintern\.com\/\?ref=pr-footer\)(?: from \S+)?$/;

/**
 * Render the one-line footer appended to PR/MR bodies DevIntern opens.
 *
 * @param taskKey - Source task key; omitted from the line when empty
 */
function renderPrAttribution(taskKey: string | undefined): string {
  const from = taskKey?.trim() ? ` from ${taskKey.trim()}` : "";
  return `🤖 Opened by [DevIntern](${PR_ATTRIBUTION_URL})${from}`;
}

/**
 * Remove a trailing attribution footer (and its leading rule) from markdown, so
 * rebuilding an existing PR body cannot duplicate it and section parsing cannot
 * mistake it for section content. Bodies without a footer are returned as-is.
 *
 * @param markdown - A PR body, implementation summary, or any markdown
 */
function stripPrAttribution(markdown: string | undefined): string {
  if (!markdown) return markdown ?? "";
  const lines = markdown.replace(/\s+$/, "").split("\n");
  const last = lines.at(-1)?.trim() ?? "";
  if (!(last === LEGACY_PR_FOOTER || PR_ATTRIBUTION_LINE.test(last))) return markdown;
  lines.pop();
  while (lines.at(-1)?.trim() === "") lines.pop();
  if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(lines.at(-1) ?? "")) lines.pop();
  while (lines.at(-1)?.trim() === "") lines.pop();
  return lines.join("\n");
}

/**
 * Recognized heading names (normalized) mapped to canonical sections.
 *
 * Keys are compared against {@link normalizeHeading} output, so they use
 * spaces (not hyphens), have no apostrophes, and no trailing punctuation.
 * Multiple distinct headings may map to the same canonical section (e.g.
 * `In scope` and `Out of scope`); their contents are merged rather than one
 * silently winning.
 */
const HEADING_ALIASES: Record<string, PrBodySectionKey> = {
  why: "why",
  "what changed": "what-changed",
  "whats changed": "what-changed",
  "what has changed": "what-changed",
  "changes made": "what-changed",
  changes: "what-changed",
  summary: "what-changed",
  implementation: "what-changed",
  "implementation details": "what-changed",
  scope: "scope",
  "in scope": "scope",
  "out of scope": "scope",
  tradeoffs: "tradeoffs",
  "trade offs": "tradeoffs",
  "trade off": "tradeoffs",
  "tradeoffs considered": "tradeoffs",
  "trade offs considered": "tradeoffs",
  "trade off considered": "tradeoffs",
  "blast radius": "blast-radius",
  "blast radius and risk": "blast-radius",
  "blast radius and risks": "blast-radius",
  risks: "blast-radius",
  verification: "verification",
  testing: "verification",
  "test plan": "verification",
  "how verified": "verification",
  "verification steps": "verification",
};

/** Inputs for {@link buildPrBody}. */
export interface PrBodyInput {
  taskKey: string;
  taskSummary: string;
  /** Open Why with the task title alone; the footer still names the key. */
  omitKeyFromWhy?: boolean;
  /** Agent implementation summary; parsed for template sections when present. */
  implementationSummary?: string;
  /** The unmerged PR this one is stacked on (it targets that PR's branch). */
  stackedOn?: StackBase;
  /**
   * Markdown list of blocking findings the local auto-review left open; adds an
   * "Open review findings" section after the template sections.
   */
  openReviewFindings?: string;
  /**
   * The approved plan the run implemented; adds an "Approved plan" section
   * after Why, with the deviations the summary declares.
   */
  approvedPlan?: ApprovedPlanSectionInput;
  /**
   * Append the DevIntern attribution footer (default true). Opt out with
   * `[defaults].pr_attribution = false` or `PR_ATTRIBUTION=false`.
   */
  attribution?: boolean;
  /**
   * Confidential task: the body names only the task key. The summary, agent
   * report, and review findings are all left out.
   */
  confidential?: boolean;
}

/**
 * The PR a task is stacked on, from the generated marker in its description.
 * Accepts the raw tracker description (string or rich document).
 */
export function stackedOnFromDescription(description: unknown): StackBase | undefined {
  // The base merged mid-run and the PR now targets its merge target.
  if (isStackBaseReleased()) return undefined;
  return (
    (typeof description === "string"
      ? (parseStackedOnMarker(description) ?? undefined)
      : undefined) ??
    // A stacked tracker ticket carries its base in the env (see STACKED_ON_ENV).
    stackBaseFromEnv()
  );
}

/** The "stacked on" note opening a stacked PR's Why section. */
export function renderStackedOnNote(base: StackBase): string {
  const pr = base.prUrl ? `[#${base.prNumber}](${base.prUrl})` : `#${base.prNumber}`;
  return (
    `**Stacked on ${pr}** (\`${base.branch}\`, task ${base.taskKey}): ` +
    `this PR targets that branch. Review and merge ${pr} first.`
  );
}

/** Normalize a heading so aliases match regardless of case or punctuation. */
function normalizeHeading(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[`*_#]/g, "")
    .replace(/['\u2019]/g, "")
    .replace(/[-\u2013\u2014/]/g, " ")
    .replace(/[?:!.,;]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Demote an unrecognized `#`/`##` heading that is being kept as section
 * content, so it cannot masquerade as one of the template's own `##` sections
 * in the finished body. Deeper headings (`###`+) are already subordinate and
 * are left untouched.
 */
function demoteHeading(line: string): string {
  if (!/^\s{0,3}#{1,2}\s+/.test(line)) return line;
  return `${line.replace(/^(\s{0,3})#{1,2}\s+/, "$1**").replace(/\s+$/, "")}**`;
}

/** One recognized heading and the content that followed it. */
interface SectionChunk {
  /** Original heading text (trimmed); used to label merged sections. */
  heading: string;
  text: string;
}

interface ParsedPrBody {
  sections: Partial<Record<PrBodySectionKey, SectionChunk[]>>;
  /** Lines seen before the first recognized section heading. */
  preamble: string;
  /** Content of the "Open review findings" section (empty when absent). */
  openReviewFindings: string;
  /** Content of the remaining-work section (empty when absent). */
  remainingWork: string;
  /** A rendered "Approved plan" section (empty when absent). */
  approvedPlan: string;
  /** The agent's own list of deviations from the plan (empty when absent). */
  planDeviations: string;
}

/** A parser target: a canonical section or one of the sections around them. */
const OPEN_REVIEW_FINDINGS_SECTION = "open-review-findings" as const;
const REMAINING_WORK_SECTION = "remaining-work" as const;
const APPROVED_PLAN_SECTION = "approved-plan" as const;
const PLAN_DEVIATIONS_SECTION = "plan-deviations" as const;
type ParsedSectionKey =
  | PrBodySectionKey
  | typeof OPEN_REVIEW_FINDINGS_SECTION
  | typeof REMAINING_WORK_SECTION
  | typeof APPROVED_PLAN_SECTION
  | typeof PLAN_DEVIATIONS_SECTION;

/**
 * The section a heading starts, or `undefined` for one kept as content.
 *
 * @param following - The lines after the heading
 */
function sectionForHeading(
  normalized: string,
  following: readonly string[],
): ParsedSectionKey | undefined {
  if (normalized === OPEN_REVIEW_FINDINGS_ALIAS) return OPEN_REVIEW_FINDINGS_SECTION;
  if (normalized === REMAINING_WORK_ALIAS) return REMAINING_WORK_SECTION;
  if (normalized === normalizeHeading(PLAN_DEVIATIONS_LABEL)) return PLAN_DEVIATIONS_SECTION;
  if (normalized === normalizeHeading(APPROVED_PLAN_LABEL)) {
    return isRenderedPlanSection(following) ? APPROVED_PLAN_SECTION : undefined;
  }
  return HEADING_ALIASES[normalized];
}

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s{0,3}([`~]{3,})\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*\S)\s*$/;

function parsePrBody(markdown: string | undefined): ParsedPrBody {
  // The sections around the template; the first occurrence of each is kept.
  const extra = {
    [OPEN_REVIEW_FINDINGS_SECTION]: "",
    [REMAINING_WORK_SECTION]: "",
    [APPROVED_PLAN_SECTION]: "",
    [PLAN_DEVIATIONS_SECTION]: "",
  };
  const parsed = (sections: ParsedPrBody["sections"], preamble: string): ParsedPrBody => ({
    sections,
    preamble,
    openReviewFindings: extra[OPEN_REVIEW_FINDINGS_SECTION],
    remainingWork: extra[REMAINING_WORK_SECTION],
    approvedPlan: extra[APPROVED_PLAN_SECTION],
    planDeviations: extra[PLAN_DEVIATIONS_SECTION],
  });
  const empty = parsed({}, "");
  if (!markdown) return empty;
  const source = stripPrAttribution(markdown);
  if (!source.trim()) return empty;

  const sections: Partial<Record<PrBodySectionKey, SectionChunk[]>> = {};
  const preamble: string[] = [];
  let current: ParsedSectionKey | undefined;
  let currentHeading: string | undefined;
  let buffer: string[] = [];
  let fence: { marker: string; length: number } | undefined;

  const flush = () => {
    if (!current || currentHeading === undefined) return;
    const text = buffer.join("\n").trim();
    buffer = [];
    if (!text) return;
    if (
      current === OPEN_REVIEW_FINDINGS_SECTION ||
      current === REMAINING_WORK_SECTION ||
      current === APPROVED_PLAN_SECTION ||
      current === PLAN_DEVIATIONS_SECTION
    ) {
      extra[current] ||= text;
      return;
    }
    const chunks = (sections[current] ??= []);
    const normalized = normalizeHeading(currentHeading);
    if (chunks.some((chunk) => normalizeHeading(chunk.heading) === normalized)) return;
    chunks.push({ heading: currentHeading, text });
  };

  const push = (line: string) => {
    if (current) buffer.push(line);
    else preamble.push(line);
  };

  const lines = source.split("\n");
  for (const [index, line] of lines.entries()) {
    const opening = line.match(FENCE_OPEN);

    if (fence) {
      const closing = line.match(FENCE_CLOSE);
      if (closing && closing[1][0] === fence.marker && closing[1].length >= fence.length) {
        fence = undefined;
      }
      push(line);
      continue;
    }

    if (opening) {
      fence = { marker: opening[1][0], length: opening[1].length };
      push(line);
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const rawHeading = heading[1].trim();
      const section = sectionForHeading(normalizeHeading(rawHeading), lines.slice(index + 1));
      if (section) {
        flush();
        current = section;
        currentHeading = rawHeading;
        continue;
      }
      push(demoteHeading(line));
      continue;
    }
    push(line);
  }
  flush();

  return parsed(sections, preamble.join("\n").trim());
}

/**
 * Render one canonical section. When several distinct headings merged into the
 * same section (e.g. `In scope` + `Out of scope`), each chunk keeps its source
 * heading as a bold label so the distinction is not lost.
 */
function renderSection(chunks: SectionChunk[] | undefined): string {
  const meaningful = (chunks ?? []).filter((chunk) => chunk.text.trim());
  if (meaningful.length === 0) return "";
  if (meaningful.length === 1) return meaningful[0].text;
  return meaningful.map((chunk) => `**${chunk.heading}:**\n${chunk.text}`).join("\n\n");
}

/**
 * Map parsed chunks onto canonical section text, folding pre-heading narrative
 * (the preamble) into "What changed".
 *
 * @param parsed - Output of {@link parsePrBody}
 */
function renderParsedSections(parsed: ParsedPrBody): Partial<Record<PrBodySectionKey, string>> {
  const { sections, preamble } = parsed;
  const result: Partial<Record<PrBodySectionKey, string>> = {};
  for (const key of PR_BODY_SECTION_KEYS) {
    const rendered =
      key === "what-changed"
        ? [preamble, renderSection(sections[key])].filter(Boolean).join("\n\n")
        : renderSection(sections[key]);
    if (rendered) result[key] = rendered;
  }
  return result;
}

/**
 * Extract recognized template sections from an implementation summary.
 *
 * @param markdown - Agent output, or any markdown with section headings
 * @returns The content found per canonical section (empty when absent)
 */
export function parsePrBodySections(
  markdown: string | undefined,
): Partial<Record<PrBodySectionKey, string>> {
  const { sections } = parsePrBody(markdown);
  const result: Partial<Record<PrBodySectionKey, string>> = {};
  for (const key of PR_BODY_SECTION_KEYS) {
    const rendered = renderSection(sections[key]);
    if (rendered) result[key] = rendered;
  }
  return result;
}

/** A summary split into canonical sections plus the sections around them. */
export interface ParsedSummary {
  /** Canonical section text, with the preamble folded into "What changed". */
  sections: Partial<Record<PrBodySectionKey, string>>;
  /** Content of the "Open review findings" section (empty when absent). */
  openReviewFindings: string;
  /** Content of the remaining-work section (empty when absent). */
  remainingWork: string;
  /** The agent's own list of deviations from the approved plan (empty when absent). */
  planDeviations: string;
}

/**
 * Extract canonical sections and the trailing "Open review findings" section
 * from a summary, for consumers that compose a summary of their own and must
 * re-emit the findings.
 *
 * @param markdown - A summary (already extracted from agent output)
 */
export function parseSummary(markdown: string | undefined): ParsedSummary {
  const parsed = parsePrBody(markdown);
  return {
    sections: renderParsedSections(parsed),
    openReviewFindings: parsed.openReviewFindings,
    remainingWork: parsed.remainingWork,
    planDeviations: parsed.planDeviations,
  };
}

/** A body that says nothing about the task beyond its key. */
function buildConfidentialPrBody({ taskKey, stackedOn, attribution }: PrBodyInput): string {
  return [
    stackedOn ? renderStackedOnNote(stackedOn) : "",
    `Task ${taskKey} is confidential, so its title, description, and implementation ` +
      "summary are not included here. See the ticket for details.",
    attribution === false ? "" : `---\n\n${renderPrAttribution(taskKey)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The "Approved plan" section: current when the plan is known, else as a rebuilt body has it. */
function approvedPlanLines(
  input: ApprovedPlanSectionInput | undefined,
  { approvedPlan, planDeviations }: ParsedPrBody,
): string[] {
  // A rebuilt body carries its deviations between the approval line and the plan.
  const listed = approvedPlan.split("<details>")[0].split("\n").slice(1).join("\n");
  const section = input
    ? renderApprovedPlanSection(input, parsePlanDeviations(planDeviations || listed))
    : approvedPlan;
  return section ? [`## ${APPROVED_PLAN_LABEL}`, "", section, ""] : [];
}

/** The sections after the template: a deviations list without its plan, and open findings. */
function trailingSectionLines(input: PrBodyInput, parsedBody: ParsedPrBody): string[] {
  const lines: string[] = [];
  // Without the plan there is no section to fold the list into; keep it readable.
  if (!input.approvedPlan && !parsedBody.approvedPlan && parsedBody.planDeviations) {
    lines.push(`## ${PLAN_DEVIATIONS_LABEL}`, "", parsedBody.planDeviations, "");
  }
  // New findings win; otherwise a rebuilt body's own findings are preserved.
  const findings = input.openReviewFindings?.trim() || parsedBody.openReviewFindings;
  if (findings) lines.push(`## ${OPEN_REVIEW_FINDINGS_LABEL}`, "", findings, "");
  return lines;
}

/**
 * Build the PR body from task metadata and the agent's implementation summary.
 *
 * Every canonical section is emitted in order; missing content is marked
 * `N/A`. When the summary already carries an "Open review findings" section
 * (for example when an existing body is rebuilt), it is re-emitted once here
 * unless {@link PrBodyInput.openReviewFindings} overrides it.
 *
 * @param input - Task identity plus the optional agent summary
 */
export function buildPrBody(input: PrBodyInput): string {
  if (input.confidential) return buildConfidentialPrBody(input);
  const { taskKey, taskSummary, implementationSummary, stackedOn, attribution } = input;
  const parsedBody = parsePrBody(
    implementationSummary === undefined
      ? undefined
      : extractImplementationSummary(implementationSummary),
  );
  const parsed = renderParsedSections(parsedBody);

  const taskReference = (
    input.omitKeyFromWhy ? taskSummary : `Task ${taskKey}: ${taskSummary}`
  ).trim();
  const content: Record<PrBodySectionKey, string> = {
    why: [stackedOn ? renderStackedOnNote(stackedOn) : "", taskReference, parsed.why ?? ""]
      .filter(Boolean)
      .join("\n\n"),
    "what-changed": parsed["what-changed"] ?? "",
    scope: parsed.scope ?? "",
    tradeoffs: parsed.tradeoffs ?? "",
    "blast-radius": parsed["blast-radius"] ?? "",
    verification: parsed.verification ?? "",
  };

  const lines: string[] = [];
  if (parsedBody.remainingWork) {
    lines.push(`## ${REMAINING_WORK_LABEL}`, "", parsedBody.remainingWork, "");
  }
  for (const key of PR_BODY_SECTION_KEYS) {
    lines.push(`## ${PR_BODY_SECTION_LABELS[key]}`);
    lines.push("");
    lines.push(content[key] || NOT_APPLICABLE);
    lines.push("");
    if (key === "why") lines.push(...approvedPlanLines(input.approvedPlan, parsedBody));
  }
  lines.push(...trailingSectionLines(input, parsedBody));
  if (attribution !== false) {
    lines.push("---");
    lines.push("");
    lines.push(renderPrAttribution(taskKey));
  }

  return lines.join("\n").trimEnd();
}
