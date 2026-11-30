/**
 * Presentation of a finished auto-review loop: the run-stage summary and
 * detail, and the PR-body section listing findings the loop left open.
 */
import type { AutoReviewLoopResult } from "../../types/auto-review.js";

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

/** `auto_review` run-stage detail: the outcome, why the loop stopped, and the open findings. */
function autoReviewStageDetail(result: AutoReviewLoopResult) {
  // Per-round SHAs let the dashboard tell which review saw the final head.
  const rounds = result.history.flatMap((round) =>
    round.commitSha === undefined
      ? []
      : [{ iteration: round.iteration, commitSha: round.commitSha }],
  );
  return {
    iterations: result.iterations,
    success: result.success,
    stopReason: result.stopReason,
    ...(result.nonConvergence ? { nonConvergence: result.nonConvergence } : {}),
    ...(result.commitSha ? { commitSha: result.commitSha } : {}),
    ...(rounds.length > 0 ? { rounds } : {}),
    finalFeedback: result.finalFeedback,
    unresolved: result.unresolved,
  };
}

/** The `auto_review` run stage for a finished loop: status, summary, and detail. */
export function autoReviewStage(result: AutoReviewLoopResult) {
  return {
    status: result.success ? ("succeeded" as const) : ("failed" as const),
    summary: summarizeAutoReviewResult(result),
    detail: autoReviewStageDetail(result),
  };
}
