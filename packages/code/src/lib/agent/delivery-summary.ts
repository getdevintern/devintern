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
 * "Verification" under "Verification after review", with checks a later pass
 * could not run (or a `--no-verify` commit) lifted to the top of Verification
 * so an earlier "passes" is never the last word.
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
export interface DeliveryPass {
  /** Reader-facing name, such as "Verification fix 1" or "Auto-review fix 2". */
  label: string;
  /** The pass's agent output (or an already-extracted summary). */
  output: string;
  /** Findings the pass was asked to address, one line each. */
  addressed?: string[];
}

/**
 * Lines in a later pass that say a check did not run or was bypassed. Such a
 * line must stay visible even when an earlier pass reported the check passing.
 */
const CAVEAT_PATTERN =
  /--no-verify|\b(?:could ?n[o']t|can ?n[o']t|cannot|unable to|did ?n[o']t|was ?n[o']t|were ?n[o']t|not) (?:be )?(?:run|ran|execute|executed)\b|\bskipped\b|\bunproven\b/i;

/** Bound on one fallback pass report when the agent wrote no summary block. */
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
 * The summary a pass reported, or a bounded tail of its output when it wrote none.
 *
 * @param output - The pass's agent output
 */
export function summarizePassOutput(output: string): string {
  const summary = extractImplementationSummary(output).trim();
  if (summary !== output.trim()) return summary;
  // No complete summary block: the whole transcript came back. Keep only its
  // tail so a long progress log cannot swamp the briefing.
  return summary.length > FALLBACK_PASS_REPORT_LENGTH
    ? `…${summary.slice(-FALLBACK_PASS_REPORT_LENGTH)}`
    : summary;
}

/** Lines from a pass report that say a check did not run or was bypassed. */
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

interface ParsedPass {
  label: string;
  sections: Partial<Record<PrBodySectionKey, string>>;
  addressed: string[];
  caveats: string[];
}

function parsePass(pass: DeliveryPass): ParsedPass {
  const report = summarizePassOutput(pass.output);
  return {
    label: pass.label,
    sections: parseSummarySections(report),
    addressed: pass.addressed ?? [],
    caveats: caveatLines(report),
  };
}

function renderPassChanges(pass: ParsedPass): string {
  const parts = [`**${pass.label}:**`];
  if (pass.sections["what-changed"]) parts.push(pass.sections["what-changed"]);
  if (pass.addressed.length > 0) {
    parts.push(`Findings addressed:\n${pass.addressed.map((item) => `- ${item}`).join("\n")}`);
  }
  if (parts.length === 1) parts.push("No summary reported.");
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

  const caveats = parsedPasses.flatMap((pass) =>
    pass.caveats.map((line) => `- ${pass.label}: ${line}`),
  );
  const verification = [
    caveats.length > 0
      ? `**Reported by passes after the initial implementation (supersedes earlier results):**\n${caveats.join("\n")}`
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
   * Replace the base with a re-implementation (the plan follow-up) while no
   * later pass has run.
   *
   * @returns The output, for assignment to the delivery state
   */
  rebase(output: string): string {
    if (this.passes.length === 0) this.base = output;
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
    this.add({ label: this.nextLabel(prefix), output });
    return output;
  }

  /** Record the auto-review loop's fix passes (reviews without a fix are skipped). */
  recordAutoReview(history: AutoReviewLoopResult["history"]): void {
    for (const entry of history) {
      if (entry.addressed.length === 0) continue;
      this.add({
        label: this.nextLabel("Auto-review fix"),
        output: entry.fixSummary ?? "",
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
