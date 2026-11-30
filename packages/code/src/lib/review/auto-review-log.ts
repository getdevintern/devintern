/**
 * Console output for the auto-review loop.
 *
 * Kept out of `auto-review-loop.ts` so the loop file stays within the
 * repository's size limit; these functions only describe a round, they never
 * change the loop's control flow.
 */

import type { NonConvergenceSignal, ReviewPriority } from "../../types/auto-review";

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
