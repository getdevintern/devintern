/**
 * Merged agent-PR metrics for `GET /api/stats`.
 *
 * `RunStats` counts runs by start time. These fields instead count the
 * `agent_prs` registry (the Agent PRs view) by merge time, so the dashboard
 * can report "PRs merged" for the same window as the run totals.
 */

import { weekStartIso } from "../state/run-stats-math";
import type { RunStats, RunStatsWeek, RunStore } from "../state/run-recorder";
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

/** What `GET /api/stats` serves for `stats`. */
export type DashboardStats = RunStats & StatsMergedPrs;

/** Largest value `Date` accepts (`±8.64e15` ms); beyond it `toISOString` throws. */
const MAX_EPOCH_MS = 8.64e15;

/**
 * Read run statistics and add merged-PR counts for the same window.
 *
 * Merge times come from the `agent_prs` registry: the host-reported merge
 * time when known, else the worker's first-seen time (the `mergedAt` the
 * merged list exposes). A PR merged before merge times were recorded has none,
 * so windowed counts leave it out and only `all` counts it — the same rule the
 * merged list follows. Weekly counts cover the union of `runsPerWeek`'s week
 * starts and the weeks merges landed in, so summing the series matches
 * `mergedPrs` for dated merges.
 *
 * @param runs - Run store (for the existing stats)
 * @param state - Worker state (for the agent-PR registry)
 * @param windowMs - Window in milliseconds, or null for all time
 * @param timeZone - IANA zone for the run-activity buckets
 */
export function readStats(
  runs: Pick<RunStore, "getStats">,
  state: Pick<WorkerState, "listMergedAgentChangeRequestTimes">,
  windowMs: number | null,
  timeZone?: string,
): DashboardStats {
  const stats = runs.getStats(windowMs, timeZone);
  let mergeTimes: (number | null)[];
  try {
    mergeTimes = state.listMergedAgentChangeRequestTimes();
  } catch {
    // A database from an older version may not have `agent_prs` at all.
    mergeTimes = [];
  }
  return withMergedPrStats(stats, mergeTimes, windowMs);
}

/**
 * Add merged-PR counts to run statistics.
 *
 * `mergeTimes` holds one entry per merged PR: the host merge time when known,
 * the worker's first-seen time otherwise, or `null` when the row was merged
 * before merge times were recorded. Null entries cannot be placed in a window,
 * so only `all` counts them. Weekly counts use the union of the
 * `runsPerWeek` buckets and the weeks merges landed in, so no merge is lost
 * when its week had no run starts.
 *
 * @param stats - Run statistics for the window
 * @param mergeTimes - Merge times from the agent-PR registry
 * @param windowMs - Window in milliseconds, or null for all time
 */
function withMergedPrStats(
  stats: RunStats,
  mergeTimes: (number | null)[],
  windowMs: number | null,
): DashboardStats {
  // Same boundary as RunStore.getStats: runs starting at or after `since`.
  const since = windowMs === null ? 0 : Date.now() - windowMs;
  const byWeek = new Map<string, number>();
  let mergedPrs = 0;
  for (const mergedAt of mergeTimes) {
    if (mergedAt === null) {
      if (windowMs === null) mergedPrs += 1;
      continue;
    }
    // A corrupted row can hold a non-numeric or out-of-range time (SQLite does
    // not enforce the column type). `Date#toISOString` throws for such values,
    // which would null the whole stats body; skip the row like the other
    // per-row tolerant registry reads do instead.
    if (!Number.isFinite(mergedAt) || mergedAt > MAX_EPOCH_MS) continue;
    if (mergedAt < since) continue;
    mergedPrs += 1;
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
