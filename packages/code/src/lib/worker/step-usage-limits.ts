import { getWorkerFailover } from "./failover";
import { readStepUsageLimits } from "./usage-limit-protocol";

/**
 * Record the limits a child hit on harnesses that only its `verify` or
 * `auto-review` step ran on, so later runs do not start on them.
 *
 * @param hintPath - The child's usage-limit hint file
 */
export function recordStepUsageLimits(hintPath: string | undefined): void {
  const failover = getWorkerFailover();
  if (!failover) return;
  for (const [harness, hint] of Object.entries(readStepUsageLimits(hintPath))) {
    failover.recordLimit(harness, hint);
  }
}
