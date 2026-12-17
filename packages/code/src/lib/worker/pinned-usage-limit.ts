import { getWorkerFailover } from "./failover";
import { readReportedUsageLimit, usageLimitRetryAt } from "./usage-limit-protocol";

/**
 * Retry time from the usage limit a pinned child reported without exiting
 * with the usage-limit code (its agent hit the limit after finishing its
 * output). The window is also recorded for the pinned harness.
 *
 * @param hintPath - The child's usage-limit hint file
 * @param harnessPin - Harness the child was pinned to
 * @returns Epoch ms when to retry, or undefined when the child reported no limit
 */
export function reportedPinnedRetryAt(hintPath: string, harnessPin: string): number | undefined {
  const reported = readReportedUsageLimit(hintPath);
  if (!reported) return undefined;
  return (
    getWorkerFailover()?.recordLimit(harnessPin, reported) ??
    usageLimitRetryAt(reported, Date.now())
  );
}
