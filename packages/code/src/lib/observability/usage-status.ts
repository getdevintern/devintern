/**
 * Whether the worker can start agent work right now: per-harness usage-limit
 * pauses and the remaining daily caps.
 *
 * Everything is read from what the worker persists, so this answers while the
 * worker runs in another process: usage-limit windows are the `rate_limit:*`
 * rows the failover writes to the workspace DB (the same ones the overview's
 * harness chain health reads), and daily usage is computed from run records.
 */

import { parseHarnessList } from "@devintern/agent-harness";

import { readDailyCapStatus } from "../worker/daily-cap";
import { evaluateQuota, toHarnessQuotaStatus } from "../worker/harness-quota";
import type { HarnessQuotaStatus } from "../worker/harness-quota";
import { readConfiguredHarnessQuotaReservePercent } from "../worker/harness-quota-config";
import { isUnconfirmedWindow } from "../worker/usage-limit-state";
import { readDashboardFailoverState } from "./dashboard-db";
import { readWorkerHarnessPause, resolveHarnessChainSource } from "./harness-pause";
import type { HarnessChainSource } from "./harness-pause";

export interface HarnessUsageStatus {
  name: string;
  /** Whether a usage-limit window is open now. */
  limited: boolean;
  /** End of the open window (ISO-8601). */
  limitedUntil?: string;
  /** True while the open window is a short, unconfirmed text-only detection. */
  unconfirmed?: boolean;
  /** When the short window will be rechecked (ISO-8601), while `unconfirmed`. */
  recheckAt?: string;
  /** When the last limit was hit (ISO-8601), open or not. */
  lastLimitHitAt?: string;
  /** Latest reported quota windows, when the harness reports quota and it is fresh. */
  quota?: HarnessQuotaStatus;
}

export interface DailyCapUsage {
  maxRunsPerDay?: number;
  runs: number;
  remainingRuns?: number;
  maxAgentMinutesPerDay?: number;
  agentMinutes: number;
  remainingAgentMinutes?: number;
  /** Next local midnight, when the counts reset (ISO-8601). */
  resetsAt: string;
  /** Why new jobs wait, when a cap is reached. */
  reached?: string;
}

export interface UsageStatus {
  checkedAt: string;
  /** The worker's harness chain (`AGENT_HARNESS`), priority first. */
  chain: string[];
  chainSource: HarnessChainSource;
  harnesses: HarnessUsageStatus[];
  /** Every harness in the chain is paused: no agent work starts until `pausedUntil`. */
  allPaused: boolean;
  /** Earliest end of the open windows when every chain entry is paused (ISO-8601). */
  pausedUntil?: string;
  /** Null when no daily cap is configured. */
  dailyCap: DailyCapUsage | null;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function dailyCapUsage(workspaceDir: string, dbPath: string, nowMs: number): DailyCapUsage | null {
  const cap = readDailyCapStatus(workspaceDir, dbPath, nowMs);
  if (!cap) return null;
  return {
    ...(cap.maxRunsPerDay !== undefined
      ? {
          maxRunsPerDay: cap.maxRunsPerDay,
          remainingRuns: Math.max(0, cap.maxRunsPerDay - cap.runs),
        }
      : {}),
    runs: cap.runs,
    ...(cap.maxAgentMinutesPerDay !== undefined
      ? {
          maxAgentMinutesPerDay: cap.maxAgentMinutesPerDay,
          remainingAgentMinutes: Math.max(0, cap.maxAgentMinutesPerDay - cap.agentMinutes),
        }
      : {}),
    agentMinutes: cap.agentMinutes,
    resetsAt: iso(cap.resetsAt),
    ...(cap.reached ? { reached: cap.reached } : {}),
  };
}

/**
 * Read the usage status of a workspace's worker.
 *
 * @param workspaceDir - Workspace home (for `.env` and `workspace.toml`)
 * @param dbPath - Workspace DB
 * @param nowMs - Clock (tests)
 */
export function buildUsageStatus(
  workspaceDir: string,
  dbPath: string,
  nowMs: number = Date.now(),
): UsageStatus {
  const { raw, source } = resolveHarnessChainSource(workspaceDir);
  const chain = parseHarnessList(raw);
  const failover = readDashboardFailoverState(dbPath);
  const rateLimits = failover?.rateLimits ?? {};
  const lastLimits = failover?.lastLimits ?? {};
  const limitStates = failover?.limitStates ?? {};
  const quotaSnapshots = failover?.quotas ?? {};
  const reservePercent = readConfiguredHarnessQuotaReservePercent(workspaceDir);
  // Harnesses outside the chain with an open window still matter to
  // per-entry overrides (an automation pinned to another harness).
  const names = [
    ...new Set([...chain, ...Object.keys(rateLimits), ...Object.keys(quotaSnapshots)]),
  ];
  const harnesses = names.map((name): HarnessUsageStatus => {
    const until = rateLimits[name];
    const rateLimited = until !== undefined && until > nowMs;
    const quotaAssessment = evaluateQuota(quotaSnapshots[name], reservePercent, nowMs);
    const quota = quotaAssessment ? toHarnessQuotaStatus(quotaAssessment) : undefined;
    const quotaUntil =
      quotaAssessment?.blocked && quotaAssessment.blockedUntilMs !== undefined
        ? quotaAssessment.blockedUntilMs
        : 0;
    const blockedUntil = Math.max(rateLimited ? until! : 0, quotaUntil);
    const limited = blockedUntil > nowMs;
    const shortWindow = rateLimited && isUnconfirmedWindow(limitStates[name], until);
    const last = lastLimits[name];
    return {
      name,
      limited,
      ...(limited ? { limitedUntil: iso(blockedUntil) } : {}),
      ...(shortWindow ? { unconfirmed: true, recheckAt: iso(blockedUntil) } : {}),
      ...(last ? { lastLimitHitAt: iso(last.hitAt) } : {}),
      ...(quota ? { quota } : {}),
    };
  });
  // The same check `worker add` uses to warn that a new task cannot start yet.
  const pause = readWorkerHarnessPause(workspaceDir, dbPath, nowMs);
  return {
    checkedAt: iso(nowMs),
    chain,
    chainSource: source,
    harnesses,
    allPaused: pause !== null,
    ...(pause ? { pausedUntil: iso(pause.untilMs) } : {}),
    dailyCap: dailyCapUsage(workspaceDir, dbPath, nowMs),
  };
}
