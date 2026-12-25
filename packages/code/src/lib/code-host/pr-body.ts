import { extractImplementationSummary } from "../agent/implementation-summary";
import {
  isPreExistingOnBaseReason,
  outcomeRunDisposition,
  parseImplementationOutcome,
} from "../agent/implementation-outcome";
import { CONFIDENTIAL_BODY_NOTE } from "../task/confidential";
import type { StackBase } from "../dependencies/gate";
import {
  isStackBaseReleased,
  parseStackedOnMarker,
  stackBaseFromEnv,
} from "../dependencies/stacked-base";
import { breakClosingReferences } from "../utils/inert-text";
import {
  inertIssueTitle,
  renderIssueReference,
  saysPartOfIssue,
  stripIssueReferences,
} from "./issue-reference";
import type { PullRequestIssue } from "./issue-reference";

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
 * @param issue - Source issue; linked as `#12` from its own repository
 */
function renderPrAttribution(taskKey: string | undefined, issue?: PullRequestIssue): string {
  const source = issue?.sameRepository ? `#${issue.number}` : taskKey?.trim();
  const from = source ? ` from ${source}` : "";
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
   * Append the DevIntern attribution footer (default true). Opt out with
   * `[defaults].pr_attribution = false` or `PR_ATTRIBUTION=false`.
   */
  attribution?: boolean;
  /**
   * Confidential task: the body names only the task key. The summary, agent
   * report, and review findings are all left out.
   */
  confidential?: boolean;
  /**
   * The GitHub or GitLab issue the task came from, when the pull request can
   * link it. Leave it unset for every other tracker, whatever the key looks like.
   */
  issue?: PullRequestIssue;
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
}

/** A parser target: a canonical section or one of the sections around them. */
const OPEN_REVIEW_FINDINGS_SECTION = "open-review-findings" as const;
const REMAINING_WORK_SECTION = "remaining-work" as const;
type ParsedSectionKey =
  | PrBodySectionKey
  | typeof OPEN_REVIEW_FINDINGS_SECTION
  | typeof REMAINING_WORK_SECTION;

/** The section a heading starts, or `undefined` for one kept as content. */
function sectionForHeading(normalized: string): ParsedSectionKey | undefined {
  if (normalized === OPEN_REVIEW_FINDINGS_ALIAS) return OPEN_REVIEW_FINDINGS_SECTION;
  if (normalized === REMAINING_WORK_ALIAS) return REMAINING_WORK_SECTION;
  return HEADING_ALIASES[normalized];
}

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s{0,3}([`~]{3,})\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*\S)\s*$/;

function parsePrBody(markdown: string | undefined): ParsedPrBody {
  const empty = { sections: {}, preamble: "", openReviewFindings: "", remainingWork: "" };
  if (!markdown) return empty;
  const source = stripPrAttribution(markdown);
  if (!source.trim()) return empty;

  const sections: Partial<Record<PrBodySectionKey, SectionChunk[]>> = {};
  const preamble: string[] = [];
  let openReviewFindings = "";
  let remainingWork = "";
  let current: ParsedSectionKey | undefined;
  let currentHeading: string | undefined;
  let buffer: string[] = [];
  let fence: { marker: string; length: number } | undefined;

  const flush = () => {
    if (!current || currentHeading === undefined) return;
    const text = buffer.join("\n").trim();
    buffer = [];
    if (!text) return;
    if (current === OPEN_REVIEW_FINDINGS_SECTION) {
      // Keep the first occurrence, mirroring duplicate template sections.
      openReviewFindings ||= text;
      return;
    }
    if (current === REMAINING_WORK_SECTION) {
      remainingWork ||= text;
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

  for (const line of source.split("\n")) {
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
      const section = sectionForHeading(normalizeHeading(rawHeading));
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

  return { sections, preamble: preamble.join("\n").trim(), openReviewFindings, remainingWork };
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

/**
 * A summary split into canonical sections plus its "Open review findings" and
 * remaining-work sections.
 */
export interface ParsedSummary {
  /** Canonical section text, with the preamble folded into "What changed". */
  sections: Partial<Record<PrBodySectionKey, string>>;
  /** Content of the "Open review findings" section (empty when absent). */
  openReviewFindings: string;
  /** Content of the remaining-work section (empty when absent). */
  remainingWork: string;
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
  };
}

/**
 * Whether the pull request leaves part of the ticket undone, so merging it must
 * not close the issue: work remains elsewhere, the agent reported less than its
 * goal, or the body being rebuilt already said so. A gate that already failed on
 * the base commit does not make the ticket unfinished.
 */
function leavesTicketOpen(report: string, remainingWork: string, issue: PullRequestIssue): boolean {
  if (remainingWork || saysPartOfIssue(report, issue)) return true;
  const { reason } = outcomeRunDisposition(parseImplementationOutcome(report));
  return reason !== undefined && !isPreExistingOnBaseReason(reason);
}

/** A body that says nothing about the task beyond its key. */
function buildConfidentialPrBody(input: PrBodyInput): string {
  const { taskKey, stackedOn, attribution, issue, implementationSummary: report = "" } = input;
  const { remainingWork } = parsePrBody(extractImplementationSummary(report));
  return [
    stackedOn ? renderStackedOnNote(stackedOn) : "",
    issue?.sameRepository
      ? renderIssueReference(issue, leavesTicketOpen(report, remainingWork, issue))
      : "",
    `Task ${taskKey} ${CONFIDENTIAL_BODY_NOTE} implementation ` +
      "summary are not included here. See the ticket for details.",
    attribution === false ? "" : `---\n\n${renderPrAttribution(taskKey, issue)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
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
  const {
    taskKey,
    taskSummary,
    implementationSummary,
    stackedOn,
    openReviewFindings,
    attribution,
    issue,
  } = input;
  const parsedBody = parsePrBody(
    implementationSummary === undefined
      ? undefined
      : extractImplementationSummary(implementationSummary),
  );
  const parsed = renderParsedSections(parsedBody);
  const stackedOnNote = stackedOn ? renderStackedOnNote(stackedOn) : "";
  // Only the reference written here may close an issue, not the agent's prose.
  const published = (text: string) => (issue ? breakClosingReferences(text) : text);

  let taskReference = (
    input.omitKeyFromWhy ? taskSummary : `Task ${taskKey}: ${taskSummary}`
  ).trim();
  let why = parsed.why ?? "";
  if (issue) {
    const partial = leavesTicketOpen(implementationSummary ?? "", parsedBody.remainingWork, issue);
    taskReference = `${renderIssueReference(issue, partial)}: ${inertIssueTitle(taskSummary)}`;
    why = stripIssueReferences(why.replace(stackedOnNote, ""), issue, taskSummary);
  }
  const content: Record<PrBodySectionKey, string> = {
    why: [stackedOnNote, taskReference, published(why)].filter(Boolean).join("\n\n"),
    "what-changed": published(parsed["what-changed"] ?? ""),
    scope: published(parsed.scope ?? ""),
    tradeoffs: published(parsed.tradeoffs ?? ""),
    "blast-radius": published(parsed["blast-radius"] ?? ""),
    verification: published(parsed.verification ?? ""),
  };

  const lines: string[] = [];
  if (parsedBody.remainingWork) {
    lines.push(`## ${REMAINING_WORK_LABEL}`, "", published(parsedBody.remainingWork), "");
  }
  for (const key of PR_BODY_SECTION_KEYS) {
    lines.push(`## ${PR_BODY_SECTION_LABELS[key]}`);
    lines.push("");
    lines.push(content[key] || NOT_APPLICABLE);
    lines.push("");
  }
  // New findings win; otherwise a rebuilt body's own findings are preserved.
  const findings = openReviewFindings?.trim() || parsedBody.openReviewFindings;
  if (findings) {
    lines.push(`## ${OPEN_REVIEW_FINDINGS_LABEL}`);
    lines.push("");
    lines.push(published(findings));
    lines.push("");
  }
  if (attribution !== false) {
    lines.push("---");
    lines.push("");
    lines.push(renderPrAttribution(taskKey, issue));
  }

  return lines.join("\n").trimEnd();
}
