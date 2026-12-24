import type { TaskStep } from "./step-runner";

/** Steps whose results publish reads: open findings and remaining work. */
function producesDeliveryResults(name: string): boolean {
  return name === "verify" || name.startsWith("__verify-") || name === "auto-review";
}

/**
 * For a delivery resumed after a usage limit, skip the steps that had already
 * finished when the limit hit: each step before `resumeFrom` passes on its
 * first execution and runs normally when a later step loops back to it. The
 * commit step always runs, because it establishes what is being delivered. An
 * unknown `resumeFrom` (the pipeline changed since) skips nothing, and without
 * the earlier run's results (`resultsRestored`) verify and auto-review run
 * again, since the pull request reports their findings.
 */
export function skipCompletedSteps<Context>(
  steps: readonly TaskStep<Context>[],
  resumeFrom: string | undefined,
  options: { resultsRestored: boolean },
): readonly TaskStep<Context>[] {
  const resumeIndex = steps.findIndex((step) => step.name === resumeFrom);
  if (resumeIndex < 0) return steps;
  return steps.map((step, index): TaskStep<Context> => {
    if (index >= resumeIndex || step.name === "commit" || step.name === "implement") return step;
    if (!options.resultsRestored && producesDeliveryResults(step.name)) return step;
    let skipped = false;
    return {
      name: step.name,
      run: async (context) => {
        if (skipped) return step.run(context);
        skipped = true;
        console.log(`⏭️  ${step.name}: completed before the run was deferred; skipping`);
      },
    };
  });
}
