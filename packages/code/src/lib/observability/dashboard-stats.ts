/**
 * Merged agent-PR and "shipped" metrics for `GET /api/stats`.
 *
 * `RunStats` counts runs by start time. These fields instead count the
 * `agent_prs` registry (the Agent PRs view) by merge time, so the dashboard
 * can report "PRs merged" for the same window as the run totals, and combine
 * them with auto-merged teammate PRs and automation runs into `shipped`.
 */

import { NOOP_OUTCOME_REASON_PREFIX } from "../agent/implementation-outcome";
import { computeAutomationStats } from "./dashboard-automation-stats";
import type { AutomationStats } from "./dashboard-automation-stats";
import { computePrOutcomes } from "./dashboard-pr-outcomes";
import type { PrOutcomes } from "./dashboard-pr-outcomes";
import { computeSplitComparisons } from "./dashboard-split-comparison";
import type { SplitComparisons } from "./dashboard-split-comparison";
import type { MergedAgentPr } from "../state/agent-pr-stats";
import { weekStartIso } from "../state/run-stats-math";
import type { AgentUsageBreakdown } from "../state/run-agent-usage-breakdown";
import type { RunStore } from "../state/run-recorder";
import type { RunStats, RunStatsWeek } from "../state/run-stats";
import type { ShippedRunCandidates } from "../state/run-shipped";
import type { WorkerState } from "../state/worker-state";

/**
 * Merged agent-PR metrics added on top of {@linkcode RunStats}. They are not
 * run statistics: they count the `agent_prs` registry, windowed by merge time.
 */
export interface StatsMergedPrs {
  /** Agent PRs merged inside the window (all-time includes rows with no recorded merge time). */
  mergedPrs: number;
  /**
   * Merged PRs per week: every `runsPerWeek` bucket plus any week that only
   * has merges, zero-filled and sorted by week start.
   */
  mergedPrsPerWeek: RunStatsWeek[];
}

/** One week of {@linkcode StatsShipped}; buckets match `mergedPrsPerWeek`. */
export interface StatsShippedWeek {
  /** ISO date (Monday, UTC) of the week's start. */
  weekStart: string;
  mergedPrs: number;
  teamPrsAutoMerged: number;
  automationRuns: number;
}

/**
 * Everything DevIntern delivered in the window, each unit of work once.
 * `total` is `mergedPrs + teamPrsAutoMerged + automationRuns`; `autoMerged`
 * is a subset of `mergedPrs` and is not added again.
 */
export interface StatsShipped {
  total: number;
  /** Same as `stats.mergedPrs`: agent PRs merged in the window. */
  mergedPrs: number;
  /** Of `mergedPrs`, the agent PRs DevIntern's auto-merge merged itself. */
  autoMerged: number;
  /** Distinct teammate (non-agent) PRs merged by auto-merge in the window. */
  teamPrsAutoMerged: number;
  /** Succeeded automation runs in the window that produced no PR. */
  automationRuns: number;
  /** Weekly split: every `mergedPrsPerWeek` bucket plus any other shipped week, zero-filled. */
  perWeek: StatsShippedWeek[];
}

/** What `GET /api/stats` serves for `stats`. */
export type DashboardStats = RunStats &
  StatsMergedPrs & {
    shipped?: StatsShipped;
    /** Agent time and tokens of the runs in the window; absent when it cannot be read. */
    agentUsage?: AgentUsageBreakdown;
    /** Outcomes of the PRs opened in the window, by implementation model; absent when unreadable. */
    prOutcomes?: PrOutcomes;
    /** The models of each routing split; absent when no split assigned a task in the window. */
    splitComparisons?: SplitComparisons;
    /** Automations by total run time; absent when none ran in the window. */
    automations?: AutomationStats[];
  };

/** Largest value `Date` accepts (`±8.64e15` ms); beyond it `toISOString` throws. */
const MAX_EPOCH_MS = 8.64e15;

/**
 * Read run statistics and add merged-PR counts, agent usage, PR outcomes by
 * implementation model, routing split comparisons, the work of each automation,
 * and the shipped metric for the same window.
 *
 * Merge times come from the `agent_prs` registry: the host-reported merge
 * time when known, else the worker's first-seen time (the `mergedAt` the
 * merged list exposes). A PR merged before merge times were recorded has none,
 * so windowed counts leave it out and only `all` counts it — the same rule the
 * merged list follows. Weekly counts cover the union of `runsPerWeek`'s week
 * starts and the weeks merges landed in, so summing the series matches
 * `mergedPrs` for dated merges.
 *
 * @param runs - Run store (for the existing stats and shipped runs)
 * @param state - Worker state (for the agent-PR registry)
 * @param windowMs - Window in milliseconds, or null for all time
 * @param timeZone - IANA zone for the run-activity buckets
 */
export function readStats(
  runs: Pick<
    RunStore,
    | "getStats"
    | "listShippedRunCandidates"
    | "agentUsageBreakdown"
    | "prWork"
    | "listSplitTasks"
    | "automationWork"
  >,
  state: Pick<
    WorkerState,
    | "listMergedAgentPrMerges"
    | "listAgentChangeRequestRefs"
    | "listAgentPrStatsRows"
    | "listMergedPrUrls"
  >,
  windowMs: number | null,
  timeZone?: string,
): DashboardStats {
  const stats = runs.getStats(windowMs, timeZone);
  let merged: MergedAgentPr[];
  let agentRefs: { repo: string; prNumber: number }[];
  try {
    merged = state.listMergedAgentPrMerges();
    agentRefs = state.listAgentChangeRequestRefs();
  } catch {
    // A database from an older version may not have `agent_prs` at all.
    merged = [];
    agentRefs = [];
  }
  const withMerged: DashboardStats = withMergedPrStats(stats, merged, windowMs);
  try {
    withMerged.agentUsage = runs.agentUsageBreakdown({ since: sinceFor(windowMs) });
  } catch {
    // Recorded best effort: an unexpected row must not cost the stats body.
  }
  try {
    const opened = state.listAgentPrStatsRows(sinceFor(windowMs));
    withMerged.prOutcomes = computePrOutcomes(opened, runs.prWork);
    const splits = computeSplitComparisons(
      runs.listSplitTasks(sinceFor(windowMs)),
      opened,
      runs.prWork,
    );
    if (splits) withMerged.splitComparisons = splits;
  } catch {
    // Same: an older or damaged database costs only this field.
  }
  try {
    const automations = computeAutomationStats(runs.automationWork(sinceFor(windowMs)), (urls) =>
      state.listMergedPrUrls(urls),
    );
    if (automations.length > 0) withMerged.automations = automations;
  } catch {
    // Same: costs only this field.
  }
  let shipped: StatsShipped;
  try {
    const candidates = runs.listShippedRunCandidates(sinceFor(windowMs));
    shipped = shippedStats(withMerged, merged, agentRefs, candidates, windowMs);
  } catch {
    // An older readonly runs table (no `automation_id`) cannot be classified,
    // and an unexpected row must not cost the whole stats body: leave the
    // optional metric out instead.
    return withMerged;
  }
  return { ...withMerged, shipped };
}

/** Same boundary as RunStore.getStats: runs starting at or after `since`. */
function sinceFor(windowMs: number | null): number {
  return windowMs === null ? 0 : Date.now() - windowMs;
}

/** Whether a stored epoch time can be bucketed (`weekStartIso` throws otherwise). */
function isValidTime(value: number): boolean {
  return Number.isFinite(value) && value <= MAX_EPOCH_MS;
}

/**
 * Whether a merged PR counts in the window: dated merges by merge time, and
 * undated (legacy) merges only in all-time results.
 */
function mergedInWindow(mergedAt: number | null, since: number, windowMs: number | null): boolean {
  if (mergedAt === null) return windowMs === null;
  // A corrupted row can hold a non-numeric or out-of-range time (SQLite does
  // not enforce the column type). Skip it like the other per-row tolerant
  // registry reads do instead of throwing from `toISOString`.
  return isValidTime(mergedAt) && mergedAt >= since;
}

/** Dedupe key for a PR: repository (case-insensitive) and number. */
function prKey(repo: string, prNumber: number): string {
  return `${repo.toLowerCase()}#${prNumber}`;
}

/**
 * Add merged-PR counts to run statistics.
 *
 * `merged` holds one entry per merged PR with the host merge time when known,
 * the worker's first-seen time otherwise, or `null` when the row was merged
 * before merge times were recorded. Null entries cannot be placed in a window,
 * so only `all` counts them. Weekly counts use the union of the
 * `runsPerWeek` buckets and the weeks merges landed in, so no merge is lost
 * when its week had no run starts.
 *
 * @param stats - Run statistics for the window
 * @param merged - Merged PRs from the agent-PR registry
 * @param windowMs - Window in milliseconds, or null for all time
 */
function withMergedPrStats(
  stats: RunStats,
  merged: MergedAgentPr[],
  windowMs: number | null,
): RunStats & StatsMergedPrs {
  const since = sinceFor(windowMs);
  const byWeek = new Map<string, number>();
  let mergedPrs = 0;
  for (const { mergedAt } of merged) {
    if (!mergedInWindow(mergedAt, since, windowMs)) continue;
    mergedPrs += 1;
    if (mergedAt === null) continue;
    const week = weekStartIso(mergedAt);
    byWeek.set(week, (byWeek.get(week) ?? 0) + 1);
  }
  // A merge can land in a week with no run starts. Emit those weeks too, or
  // the weekly series would silently sum to less than `mergedPrs`.
  const weeks = new Set(stats.runsPerWeek.map(({ weekStart }) => weekStart));
  for (const weekStart of byWeek.keys()) weeks.add(weekStart);
  return {
    ...stats,
    mergedPrs,
    mergedPrsPerWeek: [...weeks]
      .sort((a, b) => a.localeCompare(b))
      .map((weekStart) => ({ weekStart, count: byWeek.get(weekStart) ?? 0 })),
  };
}

/**
 * The deduplicated "shipped" metric: agent PRs merged, teammates' PRs
 * DevIntern auto-merged, and automation runs that produced no PR.
 *
 * Rules, so nothing is counted twice:
 * - Agent PRs are `stats.mergedPrs` (the registry, by merge time).
 * - A succeeded `auto_merge` run is a merge: the watcher records `succeeded`
 *   only for the `merged` outcome (holds are `escalated`, dry runs are
 *   discarded). Runs are deduped by (repo, PR number) and placed by the first
 *   successful run's start, the same start-time window rule as run stats, so
 *   a retried auto-merge counts once.
 * - An auto-merged PR in the agent-PR registry (open or closed) is the
 *   agent's own: it is already in `mergedPrs` once the registry sees the
 *   merge, and only adds to `autoMerged`. Every other auto-merged PR is a
 *   teammate's (`teamPrsAutoMerged`).
 * - Automation runs are succeeded `scheduled`/`manual` runs of an
 *   automation. A run that opened or attached a PR is left out (that PR is
 *   counted when merged), and so is a run the agent reported as a no-op
 *   (`noop: …` outcome reason). A no-change run accepted only through
 *   `allow_no_changes` records no distinguishable reason and still counts.
 *
 * @param stats - Run statistics with merged-PR counts for the window
 * @param merged - Merged agent PRs from the registry
 * @param agentRefs - Every agent PR in the registry
 * @param candidates - Succeeded auto-merge and automation runs
 * @param windowMs - Window in milliseconds, or null for all time
 */
function shippedStats(
  stats: RunStats & StatsMergedPrs,
  merged: MergedAgentPr[],
  agentRefs: { repo: string; prNumber: number }[],
  candidates: ShippedRunCandidates,
  windowMs: number | null,
): StatsShipped {
  const since = sinceFor(windowMs);
  const agentKeys = new Set(agentRefs.map((pr) => prKey(pr.repo, pr.prNumber)));

  // First successful auto-merge per PR; later successes are retries.
  const firstAutoMerge = new Map<string, number>();
  for (const run of candidates.autoMerges) {
    if (!isValidTime(run.startedAt)) continue;
    const key = prKey(run.repo, run.prNumber);
    const prior = firstAutoMerge.get(key);
    if (prior === undefined || run.startedAt < prior) firstAutoMerge.set(key, run.startedAt);
  }

  let autoMerged = 0;
  const countedAgent = new Set<string>();
  for (const pr of merged) {
    const key = prKey(pr.repo, pr.prNumber);
    if (countedAgent.has(key) || !mergedInWindow(pr.mergedAt, since, windowMs)) continue;
    countedAgent.add(key);
    if (firstAutoMerge.has(key)) autoMerged += 1;
  }

  const teamByWeek = new Map<string, number>();
  let teamPrsAutoMerged = 0;
  for (const [key, startedAt] of firstAutoMerge) {
    if (agentKeys.has(key) || startedAt < since) continue;
    teamPrsAutoMerged += 1;
    const week = weekStartIso(startedAt);
    teamByWeek.set(week, (teamByWeek.get(week) ?? 0) + 1);
  }

  const automationByWeek = new Map<string, number>();
  let automationRuns = 0;
  for (const run of candidates.automationRuns) {
    if (run.hasPr || run.outcomeReason?.startsWith(NOOP_OUTCOME_REASON_PREFIX)) continue;
    if (!isValidTime(run.startedAt) || run.startedAt < since) continue;
    automationRuns += 1;
    const week = weekStartIso(run.startedAt);
    automationByWeek.set(week, (automationByWeek.get(week) ?? 0) + 1);
  }

  const mergedByWeek = new Map(stats.mergedPrsPerWeek.map((w) => [w.weekStart, w.count]));
  const weeks = new Set([...mergedByWeek.keys(), ...teamByWeek.keys(), ...automationByWeek.keys()]);
  return {
    total: stats.mergedPrs + teamPrsAutoMerged + automationRuns,
    mergedPrs: stats.mergedPrs,
    autoMerged,
    teamPrsAutoMerged,
    automationRuns,
    perWeek: [...weeks]
      .sort((a, b) => a.localeCompare(b))
      .map((weekStart) => ({
        weekStart,
        mergedPrs: mergedByWeek.get(weekStart) ?? 0,
        teamPrsAutoMerged: teamByWeek.get(weekStart) ?? 0,
        automationRuns: automationByWeek.get(weekStart) ?? 0,
      })),
  };
}
