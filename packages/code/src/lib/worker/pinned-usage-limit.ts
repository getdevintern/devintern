import { getWorkerFailover } from "./failover";
import { readReportedUsageLimit, usageLimitRetryAt } from "./usage-limit-protocol";
import type { UsageLimitHint } from "./usage-limit-protocol";

/**
 * Retry time for a child pinned to `harnessPin` that hit a usage limit. The
 * limit is recorded with this process's failover when there is one, so an
 * unconfirmed limit is retried after its short window.
 *
 * @param hint - Hint read from the child's usage-limit file
 * @param harnessPin - Harness the child was pinned to
 */
export function pinnedRetryAt(hint: UsageLimitHint, harnessPin: string): number {
  return getWorkerFailover()?.recordLimit(harnessPin, hint) ?? usageLimitRetryAt(hint, Date.now());
}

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
  return reported ? pinnedRetryAt(reported, harnessPin) : undefined;
}
