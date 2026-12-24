import { getWorkerFailover } from "./failover";
import { readStepHarnessSuccesses, readStepUsageLimits } from "./usage-limit-protocol";

/**
 * Record how the harnesses that only a child's `verify` or `auto-review` step
 * ran on did: a limit, so later runs do not start on them, and a completed
 * pass, so the next limit is not counted as one more in a row.
 *
 * @param hintPath - The child's usage-limit hint file
 */
export function recordStepHarnessResults(hintPath: string | undefined): void {
  const failover = getWorkerFailover();
  if (!failover) return;
  // Successes first: a harness listed in both was limited after its success.
  for (const harness of readStepHarnessSuccesses(hintPath)) failover.recordSuccess(harness);
  for (const [harness, hint] of Object.entries(readStepUsageLimits(hintPath))) {
    failover.recordLimit(harness, hint);
  }
}
