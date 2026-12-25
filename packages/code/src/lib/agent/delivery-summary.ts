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
 *
 * In a run with an approved plan, the latest pass that lists the deviations from
 * the plan replaces the list before it.
 *
 * Requirements verification found to belong outside this repository open the
 * briefing, and turn a plain success outcome into `partial`.
 */
import { writeFileSync } from "fs";
import { join } from "path";
import {
  IMPLEMENTATION_SUMMARY_END as SUMMARY_END,
  IMPLEMENTATION_SUMMARY_START as SUMMARY_START,
} from "@devintern/agent-harness";
import { parsePlanDeviations, PLAN_DEVIATIONS_LABEL } from "../code-host/approved-plan-section";
import {
  OPEN_REVIEW_FINDINGS_LABEL,
  parseSummary,
  REMAINING_WORK_LABEL,
} from "../code-host/pr-body";
import type { PrBodySectionKey } from "../code-host/pr-body";
import { OUTCOME_REASON_MAX_LENGTH, parseImplementationOutcome } from "./implementation-outcome";
import type { ImplementationOutcome } from "./implementation-outcome";
import { extractImplementationSummary } from "./implementation-summary";
import { extractSuggestionsBlock } from "./run-suggestions";
import { describeRemainingWork, renderRemainingWork } from "./verify-scope";
import type { RemainingWorkItem } from "./verify-scope";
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
  /--no-verify|\b(?:could ?n[o']t|can ?n[o']t|cannot|unable to|did ?n[o']t|was ?n[o']t|were ?n[o']t|not) (?:be )?(?:run|ran|re-?run|re-?ran|execute|executed)\b|\bskipped\b|\bunproven\b/i;

/** {@link CAVEAT_PATTERN} minus `--no-verify`, which {@link usesNoVerify} judges. */
const CAVEAT_PATTERN_WITHOUT_NO_VERIFY = new RegExp(
  CAVEAT_PATTERN.source.replace("--no-verify|", ""),
  "i",
);

/**
 * The text before a caveat phrase, when it negates the caveat ("No tests were
 * not run", "No checks skipped"): a negation word at most two words ahead.
 */
const NEGATED_PREFIX = /^\s*(?:no|none|nothing|zero)\s+(?:[a-z0-9:`'-]+\s+){0,2}$/i;

/**
 * The text before `skipped` when it counts skipped test cases ("3 skipped",
 * "(2 tests skipped"), a test-runner statistic rather than a check that did
 * not run.
 */
const SKIPPED_COUNT_PREFIX = /(?:^|[\s(,])\d+\s+(?:[a-z]+\s+)?$/i;

/**
 * The text before a `--no-verify` mention when it says the flag was not used
 * ("without `--no-verify`", "did not use --no-verify", "no --no-verify"): a
 * negator, then only filler words, right up to the flag.
 */
const NO_VERIFY_NEGATED_PREFIX =
  /(?:\bwithout|\bno|\bnever|\bnot|n['\u2019]t)\s+(?:(?:to|use|used|using|need|needed|any|the|a)\s+)*[`"']?$/i;

/**
 * The text before "without" when it plainly reports a commit or push that
 * happened ("Committed as 73827b9", "tests pass and I pushed"). The verb has
 * to open the clause or follow "and"/"then", with only a subject before it, so
 * "never committed" or "can be committed" do not count.
 */
const COMPLETED_COMMIT_PREFIX =
  /(?:^|\band\s|\bthen\s)\s*(?:(?:i|we)\s+(?:have\s+)?|(?:(?:the|all)\s+)?(?:changes?|fix)\s+(?:(?:was|were)\s+)?)?(?:(?:also|then|successfully|cleanly)\s+)?(?:committed|pushed)(?:\s+(?:and\s+pushed|it|them|the\s+changes?|the\s+fix|as\s+`?[0-9a-f]{7,40}`?|successfully|cleanly|normally))*\s*$/i;

/**
 * Wording that says something could not happen. Anywhere before "without", it
 * overrides {@link COMPLETED_COMMIT_PREFIX}: "could not run the hook and
 * committed without `--no-verify`" is unclear, so it counts as a use.
 */
const BLOCKED_PATTERN =
  /\b(?:could(?: not|n['\u2019]t)|cannot|can(?: not|['\u2019]t)|unable|impossible|fail(?:s|ed|ing)?)\b/i;

/** The text after a `--no-verify` mention when it says the flag was not used. */
const NO_VERIFY_NEGATED_SUFFIX =
  /^[`"']?\s+(?:(?:was|were|is|are)(?:\s+not|n['\u2019]t)|not|never)\s+(?:used|needed|required|necessary|applied)\b/i;

/**
 * Whether a clause says a commit used `--no-verify`. A negated mention does
 * not count. "without" is a negation only when the text before it reports a
 * completed commit or push; any wording that is not clearly negated counts, so
 * a real bypass is never hidden.
 */
function usesNoVerify(clause: string): boolean {
  for (const match of clause.matchAll(/--no-verify/gi)) {
    const prefix = clause.slice(0, match.index);
    const suffix = clause.slice(match.index + match[0].length);
    if (NO_VERIFY_NEGATED_SUFFIX.test(suffix)) continue;
    const negation = NO_VERIFY_NEGATED_PREFIX.exec(prefix);
    if (!negation) return true;
    if (!/^without\b/i.test(negation[0])) continue;
    const before = prefix.slice(0, negation.index);
    if (!COMPLETED_COMMIT_PREFIX.test(before) || BLOCKED_PATTERN.test(before)) return true;
  }
  return false;
}

/** Settings that turn git hooks off without `--no-verify`. */
const HOOKS_DISABLED_PATTERN = /\b(?:HUSKY|LEFTHOOK)=(?:0|false)\b|core\.hooksPath/i;

/**
 * Whether an agent's output mentions getting past git hooks: `--no-verify`
 * that is not clearly negated, or a setting that disables hooks.
 *
 * @param output - Agent output, over any number of lines
 */
export function mentionsHookBypass(output: string): boolean {
  if (HOOKS_DISABLED_PATTERN.test(output)) return true;
  return output.split(/\n|[;,]|\.\s/).some(usesNoVerify);
}

/**
 * Whether a report line says a check did not run or was bypassed. Each clause
 * is judged on its own, so "lint passes; typecheck skipped" is a caveat but
 * "bun run test passes (3 skipped as todo)", "No tests were not run" and
 * "Committed without `--no-verify`" are not.
 */
function isCaveatLine(line: string): boolean {
  return caveatClauses(line).length > 0;
}

/**
 * The clauses of a line that each say a check did not run ("lint passes,
 * typecheck skipped" → `typecheck skipped`), so a caveat is matched against
 * later reports by the checks it is about, not the ones that passed beside it.
 */
function caveatClauses(line: string): string[] {
  return line.split(/[;,]|\.\s/).filter((clause) => {
    if (usesNoVerify(clause)) return true;
    const match = CAVEAT_PATTERN_WITHOUT_NO_VERIFY.exec(clause);
    if (!match) return false;
    const prefix = clause.slice(0, match.index);
    if (NEGATED_PREFIX.test(prefix)) return false;
    if (/^skipped$/i.test(match[0]) && SKIPPED_COUNT_PREFIX.test(prefix)) return false;
    return true;
  });
}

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

/** An auto-review history entry's record of its fix pass report. */
export interface FixPassHistoryFields {
  fixSummary?: string;
  fixOutputTail?: string;
}

/**
 * Split a fix pass's output into the auto-review history fields, omitting the
 * parts it did not produce.
 *
 * @param output - Fix agent stdout
 */
export function fixPassHistoryFields(output: string): FixPassHistoryFields {
  const { summary, unparsedTail } = splitPassOutput(output);
  return {
    ...(summary === undefined ? {} : { fixSummary: summary }),
    ...(unparsedTail === undefined ? {} : { fixOutputTail: unparsedTail }),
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
    if (line && isCaveatLine(line) && !lines.includes(line)) lines.push(line);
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
 * The words naming each check a caveat is about, one list per caveat clause:
 * the clause's text before its reason ("knip could not run in the sandbox" →
 * `knip`, "Not run: offline e2e" → `offline`, `e2e`, "lint passes, typecheck
 * skipped" → `typecheck`). Empty for a `--no-verify` commit, which a later
 * pass cannot undo, and when some clause names no recognizable check.
 */
function caveatCheckTerms(caveat: string): string[][] {
  const clauses = caveatClauses(caveat);
  if (clauses.some(usesNoVerify)) return [];
  const perClause = clauses.map(clauseCheckTerms);
  return perClause.some((terms) => terms.length === 0) ? [] : perClause;
}

/** The words naming the check one caveat clause is about. */
function clauseCheckTerms(clause: string): string[] {
  const subject = clause
    .replace(new RegExp(CAVEAT_PATTERN.source, "gi"), " ")
    .split(/\b(?:in|on|inside|under|because|due|since|as|here|locally)\b|[—(;]/i)[0]
    .toLowerCase();
  return lineTokens(subject).filter((term) => !CHECK_STOPWORDS.has(term));
}

/** Lowercase word tokens of a line, without trailing punctuation ("knip." → `knip`). */
function lineTokens(line: string): string[] {
  return (line.toLowerCase().match(/[a-z0-9][a-z0-9._/-]*/g) ?? [])
    .map((token) => token.replace(/[._/-]+$/, ""))
    .filter(Boolean);
}

/**
 * The words a line mentions: each token, plus the parts of a path or dotted
 * name ("packages/e2e/tests" also mentions `e2e`). Whole words only, so `ci`
 * is not mentioned by "specific".
 */
function mentionedWords(line: string): Set<string> {
  const words = new Set<string>();
  for (const token of lineTokens(line)) {
    words.add(token);
    for (const part of token.split(/[._/-]+/)) if (part) words.add(part);
  }
  return words;
}

/** A word reporting that a check ran and passed ("passes", "green", "3/3"). */
const POSITIVE_RESULT_PATTERN =
  /\b(?:pass|passes|passed|passing|green|ok|succeeded|succeeds)\b|\b\d+\/\d+\b/i;

/**
 * Whether one later line reports the caveat's check again: the line mentions
 * every word naming the check, and either a clause naming it reports a passing
 * result, or the line is itself a caveat (listed under its own pass, so the
 * earlier one would only repeat it). A mention that is neither ("offline e2e
 * still needs network, pending") keeps the earlier caveat at the top.
 */
function mentionedLater(caveat: string, laterReports: readonly string[]): boolean {
  const clauses = caveatCheckTerms(caveat);
  if (clauses.length === 0) return false;
  return clauses.every((terms) => checkMentionedLater(terms, laterReports));
}

/** Whether a later line reports the check named by `terms` again. */
function checkMentionedLater(terms: readonly string[], laterReports: readonly string[]): boolean {
  return laterReports.some((report) =>
    report.split("\n").some((line) => {
      const words = mentionedWords(line);
      if (!terms.every((term) => words.has(term))) return false;
      if (isCaveatLine(line)) return true;
      return line.split(/[;,]|\.\s/).some((clause) => {
        const clauseWords = mentionedWords(clause);
        return terms.some((term) => clauseWords.has(term)) && POSITIVE_RESULT_PATTERN.test(clause);
      });
    }),
  );
}

interface ParsedPass {
  label: string;
  sections: Partial<Record<PrBodySectionKey, string>>;
  /** The pass's own "Open review findings" section, when it reported one. */
  openReviewFindings: string;
  /** The deviations from the approved plan the pass left, when it listed them. */
  planDeviations: string;
  addressed: string[];
  /** Caveat lines with the label they are shown under. */
  caveats: Array<{ label: string; line: string }>;
  /** The text later caveats are checked against (its verification notes). */
  verificationText: string;
}

function parsePass(pass: DeliveryPass): ParsedPass {
  const { sections, openReviewFindings, planDeviations } = parseSummary(pass.summary);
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
    openReviewFindings,
    planDeviations,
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

/** A pass's own findings, labeled when a base's findings precede them. */
function renderPassFindings(pass: ParsedPass): string {
  if (!pass.openReviewFindings) return "";
  return `**${pass.label}:**\n${pass.openReviewFindings}`;
}

/** Heading of the caveats {@link composeDeliverySummary} lifts to the top of Verification. */
const LIFTED_CAVEATS_HEADING =
  "**Checks a later pass could not run or bypassed (no later pass reports them):**";

/** Heading that starts the later passes' verification notes. */
const VERIFICATION_AFTER_REVIEW_HEADING = "### Verification after review";

/**
 * The caveats a delivered summary's Verification section carries: the checks
 * that did not run or were bypassed ("could not run", `--no-verify`), one
 * line each. Lifted caveats from later passes are kept as composed ("Label:
 * line"); a caveat of the original implementation is dropped once a later
 * pass reports that check again, matching how passes' own caveats are lifted.
 *
 * @param verification - The Verification section of an implementation summary
 * @param options - `branchPublished`: the run pushed its branch, so a pass's
 *   interim "Not pushed." sentences are dropped from the caveats
 * @returns Caveat lines, empty when none
 */
export function deliveredVerificationCaveats(
  verification: string | undefined,
  options: { branchPublished?: boolean } = {},
): string[] {
  const caveats = collectDeliveredCaveats(verification);
  if (!options.branchPublished) return caveats;
  return caveats.map(withoutInterimPushStatus);
}

/** A sentence saying the branch was not pushed ("Not pushed.", "I did not push."). */
const NOT_PUSHED_SENTENCE =
  /^(?:i\s+)?(?:(?:did|have|has|had|was|were)\s*(?:n[o']t|not)|not|never)\s+(?:been\s+)?push(?:ed)?\b[^.!?]*[.!?]?$/i;

/**
 * Drop the standalone "Not pushed." sentences of a caveat line: a pass wrote
 * them before the runner published the branch, so on a published branch they
 * are no longer true. The rest of the line stays.
 */
function withoutInterimPushStatus(line: string): string {
  const kept = line
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !NOT_PUSHED_SENTENCE.test(sentence.trim()));
  return kept.join(" ").trim() || line;
}

function collectDeliveredCaveats(verification: string | undefined): string[] {
  if (!verification?.trim()) return [];
  const afterIndex = verification.indexOf(VERIFICATION_AFTER_REVIEW_HEADING);
  const head = afterIndex === -1 ? verification : verification.slice(0, afterIndex);
  const later = afterIndex === -1 ? [] : [verification.slice(afterIndex)];
  let base = head.trimStart();
  const lifted: string[] = [];
  if (base.startsWith(LIFTED_CAVEATS_HEADING)) {
    const rest = base.slice(LIFTED_CAVEATS_HEADING.length);
    const end = rest.search(/\n\s*\n/);
    const block = end === -1 ? rest : rest.slice(0, end);
    base = end === -1 ? "" : rest.slice(end);
    for (const line of block.split("\n")) {
      const item = line.replace(/^\s*[-*+]\s+/, "").trim();
      if (item && !lifted.includes(item)) lifted.push(item);
    }
  }
  const baseCaveats = caveatLines(base).filter(
    (line) => !lifted.includes(line) && !mentionedLater(line, later),
  );
  return [...lifted, ...baseCaveats];
}

/** The deviations from the approved plan as the last session that listed them left them. */
function latestPlanDeviations(
  base: Pick<ParsedPass, "planDeviations">,
  passes: readonly Pick<ParsedPass, "planDeviations">[],
): string {
  const listed = [base, ...passes].map((session) => session.planDeviations).filter(Boolean);
  return listed.at(-1) ?? "";
}

/**
 * Merge the original implementation summary with every later pass.
 *
 * @param base - Output of the original implementation session
 * @param passes - Later code-changing passes, in order
 * @param remaining - Requirements that belong outside this repository
 * @returns Summary markdown with the six briefing headings, preceded by the
 *   remaining work and followed by the "Open review findings" and plan
 *   deviations sections when there are any (no markers); the base summary unchanged when there were no
 *   later passes and no remaining work
 */
export function composeDeliverySummary(
  base: string,
  passes: readonly DeliveryPass[],
  remaining: readonly RemainingWorkItem[] = [],
): string {
  const baseSummary = extractImplementationSummary(base).trim();
  if (passes.length === 0 && remaining.length === 0) return baseSummary;

  const parsedBase = parseSummary(baseSummary);
  const sections = parsedBase.sections;
  const parsedPasses = passes.map(parsePass);

  const afterReview = parsedPasses.length > 0;
  const whatChanged = [
    sections["what-changed"] ?? "",
    afterReview ? "### Changes after review" : "",
    ...parsedPasses.map(renderPassChanges),
  ]
    .filter(Boolean)
    .join("\n\n");

  // A caveat stays only while no later pass reports the same check passing or
  // not run again: "Not run: offline e2e" followed by a pass that ran them 3/3
  // is no longer true, but followed by "offline e2e pending" it still is.
  const caveats = parsedPasses.flatMap((pass, index) => {
    const later = parsedPasses.slice(index + 1).map((next) => next.verificationText);
    return pass.caveats
      .filter((caveat) => !mentionedLater(caveat.line, later))
      .map((caveat) => `- ${caveat.label}: ${caveat.line}`);
  });
  const verification = [
    caveats.length > 0 ? `${LIFTED_CAVEATS_HEADING}\n${caveats.join("\n")}` : "",
    sections.verification ?? "",
    afterReview ? VERIFICATION_AFTER_REVIEW_HEADING : "",
    afterReview ? "Later entries supersede earlier results for the same check." : "",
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
  const openReviewFindings = [
    parsedBase.openReviewFindings,
    ...parsedPasses.map(renderPassFindings),
  ]
    .filter(Boolean)
    .join("\n\n");
  const rendered = (Object.keys(headings) as PrBodySectionKey[])
    .filter((key) => content[key])
    .map((key) => `## ${headings[key]}\n${content[key]}`);
  const remainingWork =
    remaining.length > 0 ? renderRemainingWork(remaining) : parsedBase.remainingWork;
  if (remainingWork) rendered.unshift(`## ${REMAINING_WORK_LABEL}\n${remainingWork}`);
  if (openReviewFindings) {
    rendered.push(`## ${OPEN_REVIEW_FINDINGS_LABEL}\n${openReviewFindings}`);
  }
  const planDeviations = latestPlanDeviations(parsedBase, parsedPasses);
  if (parsePlanDeviations(planDeviations).length > 0) {
    rendered.push(`## ${PLAN_DEVIATIONS_LABEL}\n${planDeviations}`);
  }
  return rendered.join("\n\n");
}

/**
 * Render the cumulative summary as agent-style output: the summary between
 * markers, followed by the outcome marker the latest session reported and the
 * suggestions block (the latest session's, else the original implementation's),
 * so consumers that parse outputs (summary extraction, outcome parsing,
 * suggestion cards, the implementation report file) read it like a single
 * session's report.
 *
 * @param base - Output of the original implementation session
 * @param passes - Later code-changing passes, in order
 * @param latestSessionOutput - Output whose outcome marker stays authoritative
 * @param remaining - Requirements that belong outside this repository
 */
export function renderDeliveryOutput(
  base: string,
  passes: readonly DeliveryPass[],
  latestSessionOutput: string,
  remaining: readonly RemainingWorkItem[] = [],
): string {
  const outcome = deliveryOutcome(parseImplementationOutcome(latestSessionOutput), remaining);
  const marker = outcome
    ? `\n<!-- devintern:outcome status=${outcome.status}${outcome.reason ? ` reason="${outcome.reason.replace(/"/g, "'")}"` : ""} -->`
    : "";
  const block = extractSuggestionsBlock(latestSessionOutput) ?? extractSuggestionsBlock(base);
  const suggestions = block ? `\n${block}` : "";
  return `${SUMMARY_START}\n${composeDeliverySummary(base, passes, remaining)}\n${SUMMARY_END}${marker}${suggestions}\n`;
}

/**
 * The outcome a delivery reports: with work left elsewhere the task is at best
 * partly done. A `blocked` or `partial` the agent reported keeps its reason.
 */
function deliveryOutcome(
  reported: ImplementationOutcome | undefined,
  remaining: readonly RemainingWorkItem[],
): ImplementationOutcome | undefined {
  if (remaining.length === 0 || reported?.status === "blocked" || reported?.status === "partial") {
    return reported;
  }
  const reason = `work remains outside this repository: ${remaining.map(describeRemainingWork).join("; ")}`;
  return {
    status: "partial",
    reason:
      reason.length > OUTCOME_REASON_MAX_LENGTH
        ? `${reason.slice(0, OUTCOME_REASON_MAX_LENGTH - 1)}…`
        : reason,
  };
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
  /** Out-of-repository requirements, per verify step. */
  private readonly remaining = new Map<string, readonly RemainingWorkItem[]>();
  /** Undeclared deviations the latest verification of the plan found, after this many passes. */
  private planCheck?: { undeclared: readonly string[]; passes: number };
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
   * Replace the out-of-repository requirements one verify step reported.
   *
   * @param step - The verify step; its latest verdict wins
   * @param items - Its current remaining work (empty clears it)
   */
  setRemainingWork(step: string, items: readonly RemainingWorkItem[]): void {
    if (items.length === 0 && !this.remaining.has(step)) return;
    this.remaining.set(step, items);
    this.persist();
  }

  /** Remaining work per verify step, for a delivery checkpoint. */
  remainingWorkByStep(): [string, readonly RemainingWorkItem[]][] {
    return [...this.remaining];
  }

  /** Remaining work across all verify steps, without repeats. */
  remainingWork(): RemainingWorkItem[] {
    const unique = new Map<string, RemainingWorkItem>();
    for (const item of [...this.remaining.values()].flat()) unique.set(item.requirement, item);
    return [...unique.values()];
  }

  /** Record what a verification found that the agent had not declared; the latest one wins. */
  setPlanCheck(undeclared: readonly string[]): void {
    this.planCheck = { undeclared, passes: this.passes.length };
  }

  /**
   * Undeclared deviations of the latest verification that compared the plan;
   * undefined without one, or once a later pass replaced them with a list of its own.
   */
  undeclaredDeviations(): readonly string[] | undefined {
    if (!this.planCheck) return undefined;
    const { undeclared, passes } = this.planCheck;
    const replaced = this.passes
      .slice(passes)
      .some((pass) => parseSummary(pass.summary).planDeviations);
    return replaced && undeclared.length > 0 ? undefined : undeclared;
  }

  /** The deviations from the approved plan the implementing sessions declared. */
  declaredDeviations(): string[] {
    const base = parseSummary(extractImplementationSummary(this.base));
    const passes = this.passes.map((pass) => parseSummary(pass.summary));
    return parsePlanDeviations(latestPlanDeviations(base, passes));
  }

  /** Every known deviation from the approved plan. */
  planDeviations(): string[] {
    return [...this.declaredDeviations(), ...(this.undeclaredDeviations() ?? [])];
  }

  /**
   * The briefing as agent-style output: the latest session's output when
   * nothing ran after the implementation, otherwise the merged summary.
   *
   * @param latestOutput - The delivery state's current output; it is the base when no pass was recorded
   */
  render(latestOutput: string): string {
    const remaining = this.remainingWork();
    if (this.passes.length > 0) {
      return renderDeliveryOutput(this.base, this.passes, this.latestSessionOutput, remaining);
    }
    if (remaining.length === 0) return latestOutput;
    return renderDeliveryOutput(latestOutput, [], latestOutput, remaining);
  }

  private nextLabel(prefix: string): string {
    const count = this.passes.filter((pass) => pass.label.startsWith(`${prefix} `)).length;
    return `${prefix} ${count + 1}`;
  }

  private add(pass: DeliveryPass): void {
    this.passes.push(pass);
    this.persist();
  }

  private persist(): void {
    if (!this.summaryDir) return;
    try {
      writeFileSync(
        join(this.summaryDir, "implementation-summary.md"),
        renderDeliveryOutput(
          this.base,
          this.passes,
          this.latestSessionOutput,
          this.remainingWork(),
        ),
        "utf8",
      );
    } catch (error) {
      console.warn(`⚠️  Failed to update implementation summary: ${error}`);
    }
  }
}
