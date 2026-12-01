/**
 * Presentation of a finished auto-review loop: the run-stage summary and
 * detail, and the PR-body section listing findings the loop left open.
 */
import type { AutoReviewLoopResult, ReviewFeedbackItem } from "../../types/auto-review.js";
import { MAX_DETAIL_LENGTH } from "../state/run-recorder";

/**
 * Run-stage summary of a finished loop: iterations, outcome, and the open
 * findings (priority, location, issue) so a reader sees them without the
 * summary file.
 */
function summarizeAutoReviewResult(result: AutoReviewLoopResult): string {
  const head = `${result.iterations} fix cycle(s)`;
  if (result.success) return `${head}, approved`;
  const outcome =
    result.stopReason === "non_convergent" ? "stopped early, not converging" : "incomplete";
  const findings = result.unresolved.map((item) => {
    const location = item.file ? ` ${item.file}${item.line ? `:${item.line}` : ""}` : "";
    return `[${item.priority}]${location}: ${item.issue}`;
  });
  return [`${head}, ${outcome}, ${result.unresolved.length} unresolved`, ...findings].join("\n- ");
}

/**
 * Markdown for the PR body: why the loop stopped and each blocking finding it
 * left open. `undefined` when nothing is open.
 */
export function formatOpenReviewFindings(result: AutoReviewLoopResult): string | undefined {
  if (result.success || result.unresolved.length === 0) return undefined;
  const reason =
    result.stopReason === "non_convergent"
      ? `Auto-review stopped early after ${result.history.length} review(s) and ${result.iterations} fix cycle(s) because the reviews were not converging${result.nonConvergence === "repeated_findings" ? " (mostly repeated findings already addressed)" : result.nonConvergence === "flat_blocking_count" ? " (blocking count stopped decreasing)" : ""}.`
      : result.stopReason === "cap"
        ? `Auto-review reached its limit of ${result.iterations} fix cycle(s) with blocking findings open.`
        : `Auto-review ended (${result.stopReason}) with blocking findings open.`;
  const items = result.unresolved.map((item) => {
    const location = item.file ? ` \`${item.file}${item.line ? `:${item.line}` : ""}\`` : "";
    return `- **${item.priority}**${location}: ${item.issue.replace(/\s*\n\s*/g, " ")}`;
  });
  return [reason, "", ...items].join("\n");
}

/** Longest finding text, round summary, and fix report a stage round keeps. */
const MAX_ROUND_TEXT = 600;
const MAX_ROUND_SUMMARY = 1_000;
const MAX_FIX_SUMMARY = 2_000;
/** Most findings one stage round lists; `total` still counts them all. */
const MAX_ROUND_ITEMS = 25;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** A finding as a stage round lists it: no suggestion, bounded text. */
function roundItem(item: ReviewFeedbackItem) {
  return {
    priority: item.priority,
    category: item.category,
    ...(item.file ? { file: item.file } : {}),
    ...(item.line ? { line: item.line } : {}),
    issue: clip(item.issue, MAX_ROUND_TEXT),
  };
}

type StageRound = {
  iteration: number;
  commitSha?: string;
  approved: boolean;
  summary: string;
  blocking: number;
  total: number;
  items?: ReturnType<typeof roundItem>[];
  fixed?: number;
  fixSummary?: string;
};

/**
 * One entry per review: its verdict, counts, findings, and what the fix pass
 * after it reported. The dashboard renders these as the self-review rounds.
 * Blocking counts come from the loop itself: a fixed round sent its blocking
 * findings to the fixer, and the last round's blocking findings are `unresolved`.
 */
function stageRounds(result: AutoReviewLoopResult): StageRound[] {
  return result.history.map((round, index) => {
    const last = index === result.history.length - 1;
    const fixReport = round.fixSummary ?? round.fixOutputTail;
    return {
      iteration: round.iteration,
      ...(round.commitSha === undefined ? {} : { commitSha: round.commitSha }),
      approved: round.feedback.approved,
      summary: clip(round.feedback.summary, MAX_ROUND_SUMMARY),
      blocking: last ? result.unresolved.length : round.addressed.length,
      total: round.feedback.items.length,
      items: round.feedback.items.slice(0, MAX_ROUND_ITEMS).map(roundItem),
      ...(round.addressed.length > 0 ? { fixed: round.addressed.length } : {}),
      ...(fixReport?.trim() ? { fixSummary: clip(fixReport.trim(), MAX_FIX_SUMMARY) } : {}),
    };
  });
}

/**
 * `auto_review` run-stage detail: the outcome, why the loop stopped, the open
 * findings, and each review round.
 *
 * The recorder truncates a longer detail mid-JSON, which no reader can parse,
 * so round findings are dropped oldest first until the detail fits; counts,
 * SHAs, and fix summaries stay.
 */
function autoReviewStageDetail(result: AutoReviewLoopResult) {
  // Per-round SHAs also let the dashboard tell which review saw the final head.
  const rounds = stageRounds(result);
  const detail = {
    iterations: result.iterations,
    success: result.success,
    stopReason: result.stopReason,
    ...(result.nonConvergence ? { nonConvergence: result.nonConvergence } : {}),
    ...(result.commitSha ? { commitSha: result.commitSha } : {}),
    ...(rounds.length > 0 ? { rounds } : {}),
    finalFeedback: result.finalFeedback,
    unresolved: result.unresolved,
  };
  const budget = MAX_DETAIL_LENGTH - 1_000;
  for (const round of rounds) {
    if (JSON.stringify(detail).length <= budget) break;
    delete round.items;
  }
  return detail;
}

function finishedStage(result: AutoReviewLoopResult) {
  return {
    status: result.success ? ("succeeded" as const) : ("failed" as const),
    summary: summarizeAutoReviewResult(result),
    detail: autoReviewStageDetail(result),
  };
}

function erroredStage(error: unknown) {
  return {
    status: "failed" as const,
    summary: `loop errored: ${errorMessage(error)}`,
    detail: { stopReason: "error" },
  };
}

/** Message of a thrown value; a non-Error throw (a string, a plain object) is stringified. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A finished loop result, as opposed to whatever the loop threw. */
function isLoopResult(outcome: unknown): outcome is AutoReviewLoopResult {
  return (
    typeof outcome === "object" &&
    outcome !== null &&
    !(outcome instanceof Error) &&
    "unresolved" in outcome &&
    Array.isArray(outcome.unresolved) &&
    "history" in outcome &&
    Array.isArray(outcome.history)
  );
}

/**
 * The `auto_review` run stage: status, summary, and detail of a finished loop,
 * or a failure when the loop threw before finishing.
 *
 * @param outcome - The loop result, or what the loop threw (any value, not only an Error)
 * @param startedAt - Epoch ms when the loop began
 */
export function autoReviewStage(
  outcome: AutoReviewLoopResult,
  startedAt?: number,
): ReturnType<typeof finishedStage> & { startedAt?: number };
export function autoReviewStage(
  outcome: unknown,
  startedAt?: number,
): ReturnType<typeof erroredStage> & { startedAt?: number };
export function autoReviewStage(outcome: unknown, startedAt?: number) {
  const stage = isLoopResult(outcome) ? finishedStage(outcome) : erroredStage(outcome);
  return startedAt === undefined ? stage : { ...stage, startedAt };
}
