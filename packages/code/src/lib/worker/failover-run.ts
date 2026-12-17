/**
 * Pinned-harness child runs and result mapping split out of `failover.ts`.
 */

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { pinnedHarnessChildEnv } from "../agent/selection";
import {
  AUTOMATION_ACCESS_EXIT_CODE,
  HARNESS_UNAVAILABLE_EXIT_CODE,
  readReportedUsageLimit,
  readUsageLimitHint,
  TASK_SKIP_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  USAGE_LIMIT_FILE_ENV,
  WORKTREE_BUSY_EXIT_CODE,
} from "./usage-limit-protocol";
import type { UsageLimitHint } from "./usage-limit-protocol";

export type CliFailoverResult = "ok" | "failed" | "deferred" | "skipped";

/** Records a usage-limit window for a pinned harness. */
export interface PinnedLimitRecorder {
  recordLimit(harness: string, hint?: UsageLimitHint): unknown;
}

/**
 * {@link runWithFailover} for a job that named its own agent: one spawn,
 * outside the chain.
 */
export async function runPinned(
  spawnOnce: (env: Record<string, string | undefined>) => Promise<number>,
  baseEnv: Record<string, string | undefined>,
  harnessPin: string,
  failover: PinnedLimitRecorder | null,
): Promise<CliFailoverResult> {
  const hintDir = mkdtempSync(join(tmpdir(), "devintern-usage-limit-"));
  const hintPath = join(hintDir, "hint.json");
  try {
    const code = await spawnOnce(pinnedChildEnvWithHint(baseEnv, harnessPin, hintPath));
    if (code === USAGE_LIMIT_EXIT_CODE) {
      // Never re-spawn elsewhere, but record the window so later runs
      // pinned to (or failing over onto) this harness wait for its reset.
      failover?.recordLimit(harnessPin, readUsageLimitHint(hintPath));
      return "deferred";
    }
    // A limit hit after the agent finished: the run went on without exiting 75.
    const reported = readReportedUsageLimit(hintPath);
    if (reported) failover?.recordLimit(harnessPin, reported);
    if (code === AUTOMATION_ACCESS_EXIT_CODE) return "deferred";
    if (code === HARNESS_UNAVAILABLE_EXIT_CODE) return "deferred";
    if (code === WORKTREE_BUSY_EXIT_CODE) return "deferred";
    if (code === TASK_SKIP_EXIT_CODE) return "skipped";
    return code === 0 ? "ok" : "failed";
  } finally {
    rmSync(hintDir, { recursive: true, force: true });
  }
}

/**
 * Child env for a run pinned to `harnessPin` that still reports its usage
 * limit: {@link pinnedHarnessChildEnv} (pinned `AGENT_HARNESS`, worker-child
 * marker so a limit exits 75) plus a hint file for the reset time. The
 * failover child-env overlay is deliberately not applied.
 *
 * @param base - Composed environment
 * @param harnessPin - Harness the job pinned
 * @param hintPath - File the child writes its usage-limit hint into
 */
export function pinnedChildEnvWithHint(
  base: Record<string, string | undefined>,
  harnessPin: string,
  hintPath: string,
): Record<string, string | undefined> {
  return { ...pinnedHarnessChildEnv(base, harnessPin), [USAGE_LIMIT_FILE_ENV]: hintPath };
}

/**
 * Map {@link runWithFailover} onto the poller's `TaskExecutionResult`
 * (`boolean | "deferred" | "skipped"`). The union is spelled out here rather
 * than imported so this module stays free of an import cycle with the acquirer.
 */
export function cliResultToTaskResult(result: CliFailoverResult): boolean | "deferred" | "skipped" {
  if (result === "ok") {
    return true;
  }
  if (result === "deferred") {
    return "deferred";
  }
  if (result === "skipped") {
    return "skipped";
  }
  return false;
}
