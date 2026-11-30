/**
 * Cumulative reviewer briefing for everything a run ships.
 *
 * A run can change code several times after the first implementation session:
 * a verification repair, a pipeline loopback, and the auto-review loop's fix
 * passes. Each pass reports only its own delta, so using the last report as
 * the PR body describes the last fix instead of the task ("The verification
 * review found that…") and keeps verification claims that later passes
 * contradicted.
 *
 * The original implementation summary stays the base (its Why, Scope,
 * Tradeoffs, and Blast Radius describe the task as a whole). Every later
 * pass's "What changed" is appended under "Changes after review", and its
 * "Verification" under "Verification after review". A check a later pass
 * reports it could not run (or a `--no-verify` commit) is lifted to the top of
 * Verification, unless a pass after it reports that check again, so an earlier
 * "passes" is never the last word and a later rerun is not hidden either.
 */
import { writeFileSync } from "fs";
import { join } from "path";
import {
  IMPLEMENTATION_SUMMARY_END as SUMMARY_END,
  IMPLEMENTATION_SUMMARY_START as SUMMARY_START,
} from "@devintern/agent-harness";
import { parseSummarySections } from "../code-host/pr-body";
import type { PrBodySectionKey } from "../code-host/pr-body";
import { parseImplementationOutcome } from "./implementation-outcome";
import { extractImplementationSummary } from "./implementation-summary";
import type { AutoReviewLoopResult, ReviewFeedbackItem } from "../../types/auto-review";

/** One code-changing pass after the original implementation session. */
interface DeliveryPass {
  /** Reader-facing name, such as "Verification fix 1" or "Auto-review fix 2". */
  label: string;
  /** The summary block the pass reported (without markers). */
  summary?: string;
  /**
   * A bounded tail of the pass's output when it reported no summary block.
   * It is only scanned for caveats, never shown as the pass's changes.
   */
  unparsedTail?: string;
  /** Findings the pass was asked to address, one line each. */
  addressed?: string[];
}

/**
 * A line that says a check did not run or was bypassed. Such a line must stay
 * visible even when an earlier pass reported the check passing.
 */
const CAVEAT_PATTERN =
  /--no-verify|\b(?:could ?n[o']t|can ?n[o']t|cannot|unable to|did ?n[o']t|was ?n[o']t|were ?n[o']t|not) (?:be )?(?:run|ran|execute|executed)\b|\bskipped\b|\bunproven\b/i;

/** Bound on one fallback pass output when the agent wrote no summary block. */
const FALLBACK_PASS_REPORT_LENGTH = 2_000;

/** Instructions appended to fix-pass prompts so their output can be merged. */
export const FIX_PASS_SUMMARY_INSTRUCTIONS = `## Fix summary
Finish your response with a short summary of this fix pass between these exact marker lines.
Keep progress messages outside the markers. Report facts from the completed work.

${SUMMARY_START}
## What changed
Describe the behavior this pass changed and the key files.
## Verification
List commands actually run and their results. Say plainly when a check could not run, and when you committed with \`--no-verify\`.
${SUMMARY_END}

Do not repeat the instructional placeholder text above in your summary.`;

/**
 * Split a pass's output into the summary it reported, or, when it wrote no
 * complete summary block, a bounded tail of the raw output.
 *
 * @param output - The pass's agent output
 */
export function splitPassOutput(output: string): { summary?: string; unparsedTail?: string } {
  const trimmed = output.trim();
  if (!trimmed) return {};
  const summary = extractImplementationSummary(output).trim();
  // extractImplementationSummary returns the whole output when no block exists.
  if (summary !== trimmed) return { summary };
  return {
    unparsedTail:
      trimmed.length > FALLBACK_PASS_REPORT_LENGTH
        ? `…${trimmed.slice(-FALLBACK_PASS_REPORT_LENGTH)}`
        : trimmed,
  };
}

/** Lines from a report that say a check did not run or was bypassed. */
function caveatLines(report: string): string[] {
  const lines: string[] = [];
  for (const raw of report.split("\n")) {
    const line = raw
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
      .replace(/^#+\s*/, "")
      .trim();
    if (line && CAVEAT_PATTERN.test(line) && !lines.includes(line)) lines.push(line);
  }
  return lines;
}

/** Words that do not identify which check a caveat is about. */
const CHECK_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "the",
  "of",
  "to",
  "for",
  "with",
  "was",
  "were",
  "be",
  "been",
  "it",
  "they",
  "them",
  "this",
  "these",
  "test",
  "tests",
  "check",
  "checks",
  "suite",
  "suites",
  "also",
  "still",
  "yet",
  "run",
  "bun",
]);

/**
 * The words naming the check a caveat is about: the text before its reason
 * ("knip could not run in the sandbox" → `knip`, "Not run: offline e2e" →
 * `offline`, `e2e`). Empty for a `--no-verify` commit, which a later pass
 * cannot undo, and when no check name is recognizable.
 */
function caveatCheckTerms(caveat: string): string[] {
  if (/--no-verify/i.test(caveat)) return [];
  const subject = caveat
    .replace(new RegExp(CAVEAT_PATTERN.source, "gi"), " ")
    .split(/\b(?:in|on|inside|under|because|due|since|as|here|locally)\b|[—(;]/i)[0]
    .toLowerCase();
  return (subject.match(/[a-z0-9][a-z0-9._/-]*/g) ?? []).filter(
    (term) => !CHECK_STOPWORDS.has(term),
  );
}

/** Whether a later report mentions every term naming the caveat's check. */
function mentionedLater(caveat: string, laterReports: readonly string[]): boolean {
  const terms = caveatCheckTerms(caveat);
  if (terms.length === 0) return false;
  return laterReports.some((report) =>
    report
      .toLowerCase()
      .split("\n")
      .some((line) => terms.every((term) => line.includes(term))),
  );
}

interface ParsedPass {
  label: string;
  sections: Partial<Record<PrBodySectionKey, string>>;
  addressed: string[];
  /** Caveat lines with the label they are shown under. */
  caveats: Array<{ label: string; line: string }>;
  /** The text later caveats are checked against (its verification notes). */
  verificationText: string;
}

function parsePass(pass: DeliveryPass): ParsedPass {
  const sections = pass.summary ? parseSummarySections(pass.summary) : {};
  const verificationText = sections.verification ?? pass.unparsedTail ?? "";
  const caveats = sections.verification
    ? caveatLines(sections.verification).map((line) => ({ label: pass.label, line }))
    : caveatLines(pass.unparsedTail ?? "").map((line) => ({
        label: `${pass.label} (unparsed output)`,
        line,
      }));
  return {
    label: pass.label,
    sections,
    addressed: pass.addressed ?? [],
    caveats,
    verificationText,
  };
}

function renderPassChanges(pass: ParsedPass): string {
  const parts = [`**${pass.label}:**`, pass.sections["what-changed"] ?? "No summary reported."];
  if (pass.addressed.length > 0) {
    parts.push(`Findings addressed:\n${pass.addressed.map((item) => `- ${item}`).join("\n")}`);
  }
  return parts.join("\n");
}

function renderPassVerification(pass: ParsedPass): string {
  return `**${pass.label}:**\n${pass.sections.verification ?? "Not reported."}`;
}

/**
 * Merge the original implementation summary with every later pass.
 *
 * @param base - Output of the original implementation session
 * @param passes - Later code-changing passes, in order
 * @returns Summary markdown with the six briefing headings (no markers); the
 *   base summary unchanged when there were no later passes
 */
export function composeDeliverySummary(base: string, passes: readonly DeliveryPass[]): string {
  const baseSummary = extractImplementationSummary(base).trim();
  if (passes.length === 0) return baseSummary;

  const sections = parseSummarySections(baseSummary);
  const parsedPasses = passes.map(parsePass);

  const whatChanged = [
    sections["what-changed"] ?? "",
    "### Changes after review",
    ...parsedPasses.map(renderPassChanges),
  ]
    .filter(Boolean)
    .join("\n\n");

  // A caveat stays only while no later pass mentions the same check: "Not run:
  // offline e2e" followed by a pass that ran them 3/3 is no longer true.
  const caveats = parsedPasses.flatMap((pass, index) => {
    const later = parsedPasses.slice(index + 1).map((next) => next.verificationText);
    return pass.caveats
      .filter((caveat) => !mentionedLater(caveat.line, later))
      .map((caveat) => `- ${caveat.label}: ${caveat.line}`);
  });
  const verification = [
    caveats.length > 0
      ? `**Checks a later pass could not run or bypassed (no later pass reports them):**\n${caveats.join("\n")}`
      : "",
    sections.verification ?? "",
    "### Verification after review",
    "Later entries supersede earlier results for the same check.",
    ...parsedPasses.map(renderPassVerification),
  ]
    .filter(Boolean)
    .join("\n\n");

  const content: Record<PrBodySectionKey, string> = {
    why: sections.why ?? "",
    "what-changed": whatChanged,
    scope: sections.scope ?? "",
    tradeoffs: sections.tradeoffs ?? "",
    "blast-radius": sections["blast-radius"] ?? "",
    verification,
  };
  const headings: Record<PrBodySectionKey, string> = {
    why: "Why",
    "what-changed": "What changed",
    scope: "Scope",
    tradeoffs: "Tradeoffs",
    "blast-radius": "Blast Radius",
    verification: "Verification",
  };
  return (Object.keys(headings) as PrBodySectionKey[])
    .filter((key) => content[key])
    .map((key) => `## ${headings[key]}\n${content[key]}`)
    .join("\n\n");
}

/**
 * Render the cumulative summary as agent-style output: the summary between
 * markers, followed by the outcome marker the latest session reported, so
 * consumers that parse outputs (summary extraction, outcome parsing, the
 * implementation report file) read it like a single session's report.
 *
 * @param base - Output of the original implementation session
 * @param passes - Later code-changing passes, in order
 * @param latestSessionOutput - Output whose outcome marker stays authoritative
 */
export function renderDeliveryOutput(
  base: string,
  passes: readonly DeliveryPass[],
  latestSessionOutput: string,
): string {
  const outcome = parseImplementationOutcome(latestSessionOutput);
  const marker = outcome
    ? `\n<!-- devintern:outcome status=${outcome.status}${outcome.reason ? ` reason="${outcome.reason.replace(/"/g, "'")}"` : ""} -->`
    : "";
  return `${SUMMARY_START}\n${composeDeliverySummary(base, passes)}\n${SUMMARY_END}${marker}\n`;
}

/** One line per finding a fix pass was asked to address. */
function describeAddressedFinding(item: ReviewFeedbackItem): string {
  const location = item.file ? ` in \`${item.file}\`${item.line ? `:${item.line}` : ""}` : "";
  return `[${item.priority}] ${item.issue.split("\n")[0].trim()}${location}`;
}

/**
 * The run's reviewer briefing: the original implementation output plus every
 * later code-changing pass. Each recorded pass rewrites
 * `implementation-summary.md`, so the implementation run stage (recorded from
 * that file after delivery) and session pickup describe what ships rather than
 * the last pass's delta.
 */
export class DeliveryBriefing {
  private readonly passes: DeliveryPass[] = [];
  private base: string;
  private latestSessionOutput: string;

  /**
   * @param implementationOutput - Output of the original implementation session
   * @param summaryDir - Task output directory holding `implementation-summary.md`;
   *   omit to keep the briefing in memory only
   */
  constructor(
    implementationOutput: string,
    private readonly summaryDir?: string,
  ) {
    this.base = implementationOutput;
    this.latestSessionOutput = implementationOutput;
  }

  /**
   * Record a re-implementation (the plan follow-up): it replaces the base
   * while no later pass has run, and is recorded as a pass otherwise (a
   * repair whose output looked like a plan) so its changes are not lost.
   *
   * @returns The output, for assignment to the delivery state
   */
  rebase(output: string): string {
    if (this.passes.length > 0) return this.record("Plan implementation", output);
    this.base = output;
    this.latestSessionOutput = output;
    return output;
  }

  /**
   * Record an implementation session that repaired earlier work.
   *
   * @param prefix - Series name; the pass is numbered within it ("Verification fix 2")
   * @param output - The session's output
   * @returns The output, for assignment to the delivery state
   */
  record(prefix: string, output: string): string {
    this.latestSessionOutput = output;
    this.add({ label: this.nextLabel(prefix), ...splitPassOutput(output) });
    return output;
  }

  /** Record the auto-review loop's fix passes (reviews without a fix are skipped). */
  recordAutoReview(history: AutoReviewLoopResult["history"]): void {
    for (const entry of history) {
      if (entry.addressed.length === 0) continue;
      this.add({
        label: this.nextLabel("Auto-review fix"),
        summary: entry.fixSummary,
        unparsedTail: entry.fixOutputTail,
        addressed: entry.addressed.map(describeAddressedFinding),
      });
    }
  }

  /**
   * The briefing as agent-style output: the latest session's output when
   * nothing ran after the implementation, otherwise the merged summary.
   *
   * @param latestOutput - The delivery state's current output; it wins when no pass was recorded
   */
  render(latestOutput: string): string {
    if (this.passes.length === 0) return latestOutput;
    return renderDeliveryOutput(this.base, this.passes, this.latestSessionOutput);
  }

  private nextLabel(prefix: string): string {
    const count = this.passes.filter((pass) => pass.label.startsWith(`${prefix} `)).length;
    return `${prefix} ${count + 1}`;
  }

  private add(pass: DeliveryPass): void {
    this.passes.push(pass);
    if (!this.summaryDir) return;
    try {
      writeFileSync(
        join(this.summaryDir, "implementation-summary.md"),
        renderDeliveryOutput(this.base, this.passes, this.latestSessionOutput),
        "utf8",
      );
    } catch (error) {
      console.warn(`⚠️  Failed to update implementation summary: ${error}`);
    }
  }
}
