/**
 * Run a worker's CLI child on the failover chain ({@link WorkerFailover}), or
 * once on the harness the job pinned.
 */

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { pinnedHarnessChildEnv } from "../agent/selection";
import { getWorkerFailover } from "./failover";
import type { WorkerFailover } from "./failover";
import { waitingRoute } from "./harness-route";
import type { UsageLimitWaitOptions } from "./harness-route";
import { recordStepHarnessResults } from "./step-usage-limits";
import {
  AUTOMATION_ACCESS_EXIT_CODE,
  HARNESS_UNAVAILABLE_EXIT_CODE,
  PROVIDER_BLOCKED_EXIT_CODE,
  readReportedUsageLimit,
  readUsageLimitHint,
  TASK_SKIP_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  USAGE_LIMIT_FILE_ENV,
  WORKTREE_BUSY_EXIT_CODE,
} from "./usage-limit-protocol";

export type CliFailoverResult = "ok" | "failed" | "deferred" | "skipped";

/** Result of a child whose exit does not move the job to another harness. */
function resultFromExit(code: number): CliFailoverResult {
  switch (code) {
    case 0:
      return "ok";
    case AUTOMATION_ACCESS_EXIT_CODE:
    case HARNESS_UNAVAILABLE_EXIT_CODE:
    case PROVIDER_BLOCKED_EXIT_CODE:
    case WORKTREE_BUSY_EXIT_CODE:
      return "deferred";
    case TASK_SKIP_EXIT_CODE:
      return "skipped";
    default:
      return "failed";
  }
}

/**
 * Run a CLI child, retrying on usage-limit exit 75, harness-startup exit 78 or
 * provider-block exit 79 until the chain is exhausted. A retry-gate skip
 * ({@link TASK_SKIP_EXIT_CODE}) is reported as `"skipped"` immediately:
 * another harness would make the same decision. When failover has not been
 * started, the spawn runs once with the caller's env (one-shot / tests).
 *
 * With `options.harnessPin` the job named its own agent: the child runs once
 * pinned to that harness, outside the failover chain, and a usage-limit or
 * harness-startup exit is reported as `"deferred"` instead of failing over.
 * A usage limit is still recorded for the pinned harness
 * ({@link WorkerFailover.recordLimit}) so later runs see its reset time.
 *
 * With `options.usageLimitWait` (`usage_limit_resume = "wait"`) the run never
 * fails over after a usage limit: the limit is recorded, `onWait` is told the
 * harness that hit it, and the run is `"deferred"`. Passing that harness back
 * as `usageLimitWait.harness` runs the retry on it alone, as long as it is
 * still in the run's chain.
 *
 * @param spawnOnce - Spawn the child with the given env; return its exit code
 * @param baseEnv - Environment to pin the active harness onto
 * @param options.harnessPin - Harness the job pinned (skips failover)
 * @param options.usageLimitWait - Wait for the interrupted harness instead of failing over
 */
export async function runWithFailover(
  spawnOnce: (env: Record<string, string | undefined>) => Promise<number>,
  baseEnv: Record<string, string | undefined> = { ...process.env },
  options: { harnessPin?: string; usageLimitWait?: UsageLimitWaitOptions } = {},
): Promise<CliFailoverResult> {
  const failover = getWorkerFailover();
  if (options.harnessPin) return runPinned(spawnOnce, baseEnv, options.harnessPin, failover);
  if (!failover) {
    const code = await spawnOnce(baseEnv);
    return resultFromExit(code);
  }

  const wait = options.usageLimitWait;
  const route = waitingRoute(failover, baseEnv, wait);
  const attempts = Math.max(1, route.size);
  for (let attempt = 0; attempt < attempts; attempt++) {
    // Captured before the spawn: concurrent runs can fail over while this
    // child runs, and its exit must be charged to the harness it ran on.
    const harness = route.next();
    if (harness === undefined) {
      return "deferred";
    }
    const hintDir = mkdtempSync(join(tmpdir(), "devintern-usage-limit-"));
    const hintPath = join(hintDir, "hint.json");
    try {
      const code = await spawnOnce(failover.childEnv(baseEnv, hintPath, route.waitingFor));
      recordStepHarnessResults(hintPath);
      // A limit hit after the agent finished: the run went on without exiting 75.
      const reported =
        code === USAGE_LIMIT_EXIT_CODE ? undefined : readReportedUsageLimit(hintPath);
      if (reported) route.usageLimit(harness, reported);
      if (code === HARNESS_UNAVAILABLE_EXIT_CODE) {
        // The child never started: skip this entry for the process and try
        // the next one without recording a usage-limit window.
        if (route.startFailure(harness)) {
          return "deferred";
        }
        continue;
      }
      if (code === PROVIDER_BLOCKED_EXIT_CODE) {
        if (route.providerBlocked(harness)) return "deferred";
        continue;
      }
      if (code !== USAGE_LIMIT_EXIT_CODE) {
        if (code === 0 && !reported) failover.recordSuccess(harness);
        return resultFromExit(code);
      }
      const exhausted = route.usageLimit(harness, readUsageLimitHint(hintPath));
      if (wait) {
        console.log(
          `⏸️  ${harness} hit a usage limit; usage_limit_resume = "wait", so this task waits ` +
            `for ${harness} instead of failing over.`,
        );
        wait.onWait(harness);
        return "deferred";
      }
      if (exhausted) {
        return "deferred";
      }
    } finally {
      rmSync(hintDir, { recursive: true, force: true });
    }
  }
  return "deferred";
}

/** {@link runWithFailover} for a job that named its own agent: one spawn, outside the chain. */
async function runPinned(
  spawnOnce: (env: Record<string, string | undefined>) => Promise<number>,
  baseEnv: Record<string, string | undefined>,
  harnessPin: string,
  failover: WorkerFailover | null,
): Promise<CliFailoverResult> {
  failover?.refreshQuotas();
  if (failover?.manager.quotaBlockedUntil(harnessPin) != null) return "deferred";
  if (failover?.manager.isNetworkBlocked(harnessPin)) return "deferred";
  const hintDir = mkdtempSync(join(tmpdir(), "devintern-usage-limit-"));
  const hintPath = join(hintDir, "hint.json");
  try {
    const code = await spawnOnce(pinnedChildEnvWithHint(baseEnv, harnessPin, hintPath));
    recordStepHarnessResults(hintPath);
    if (code === USAGE_LIMIT_EXIT_CODE) {
      // Never re-spawn elsewhere, but record the window so later runs
      // pinned to (or failing over onto) this harness wait for its reset.
      failover?.recordLimit(harnessPin, readUsageLimitHint(hintPath));
      return "deferred";
    }
    if (code === PROVIDER_BLOCKED_EXIT_CODE) failover?.reportProviderBlocked(harnessPin);
    // A limit hit after the agent finished: the run went on without exiting 75.
    const reported = readReportedUsageLimit(hintPath);
    if (reported) failover?.recordLimit(harnessPin, reported);
    else if (code === 0) failover?.recordSuccess(harnessPin);
    return resultFromExit(code);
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
