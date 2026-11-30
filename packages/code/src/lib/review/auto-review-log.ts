/**
 * Console and artifact output for the auto-review loop.
 *
 * Kept out of `auto-review-loop.ts` so the loop file stays within the
 * repository's size limit; these functions only describe a round, they never
 * change the loop's control flow.
 */

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";

import type { NonConvergenceSignal, ReviewFeedback, ReviewPriority } from "../../types/auto-review";

/**
 * Persist iteration artifacts (feedback JSON and review prompt) to disk.
 *
 * @param outputDir - Base output directory for the auto-review run
 * @param iteration - Iteration number
 * @param feedback - Parsed review feedback
 * @param prompt - Review prompt sent to the agent
 */
export function saveIterationArtifacts(
  outputDir: string,
  iteration: number,
  feedback: ReviewFeedback,
  prompt: string,
): void {
  const iterationDir = join(outputDir, `iteration-${iteration}`);

  if (!existsSync(iterationDir)) {
    mkdirSync(iterationDir, { recursive: true });
  }

  writeFileSync(join(iterationDir, "feedback.json"), JSON.stringify(feedback, null, 2));
  writeFileSync(join(iterationDir, "review-prompt.txt"), prompt);
}

/** Log an iteration's review summary, issue breakdown, and delta from the previous run. */
export function reportIterationFeedback(
  iteration: number,
  feedback: ReviewFeedback,
  history: Array<{ feedback: ReviewFeedback }>,
): void {
  console.log(`\n📊 Review Summary: ${feedback.summary}`);
  console.log(`   Total issues: ${feedback.items.length}`);

  const priorityCounts = feedback.items.reduce<Record<string, number>>((acc, item) => {
    acc[item.priority] = (acc[item.priority] || 0) + 1;
    return acc;
  }, {});
  console.log("   Breakdown:", priorityCounts);

  if (feedback.items.length > 0) {
    console.log("   Issues:");
    for (const item of feedback.items) {
      const location = item.file ? ` (${item.file}${item.line ? `:${item.line}` : ""})` : "";
      console.log(`     [${item.priority}]${location}: ${item.issue}`);
    }
  }

  if (iteration > 1 && history.length > 0) {
    const previousTotal = history[history.length - 1]!.feedback.items.length;
    const delta = feedback.items.length - previousTotal;

    if (delta < 0) {
      console.log(`   ✅ ${Math.abs(delta)} fewer issue(s) than iteration ${iteration - 1}`);
    } else if (delta > 0) {
      console.log(
        `   ⚠️  ${delta} more issue(s) than iteration ${iteration - 1} (fixes may have introduced new issues)`,
      );
    } else {
      console.log(`   ℹ️  Same number of issues as iteration ${iteration - 1}`);
    }
  }
}

/** Iteration banner: reviews 1..cap may be followed by a fix; review cap + 1 only confirms. */
export function logIterationHeader(iteration: number, maxIterations: number): void {
  console.log(
    iteration <= maxIterations
      ? `\n--- Iteration ${iteration}/${maxIterations} ---\n`
      : `\n--- Final review (after ${maxIterations} fix cycle(s)) ---\n`,
  );
}

/** Explain which non-convergence check stopped the loop before the fixer ran. */
export function logNonConvergence(
  signal: NonConvergenceSignal,
  openCount: number,
  minPriority: ReviewPriority,
): void {
  console.log(
    signal === "flat_blocking_count"
      ? `\n⚠️  Stopping early: the number of ${minPriority}+ priority findings has not dropped for two consecutive reviews (${openCount} open); not running the fixer.`
      : `\n⚠️  Stopping early: most of the ${openCount} ${minPriority}+ priority finding(s) repeat ones already addressed in an earlier iteration; not running the fixer.`,
  );
}
