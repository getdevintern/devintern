/** `/api/stats` "shipped" types (see packages/code/src/lib/observability/dashboard-stats.ts). */

/** One week of {@linkcode StatsShipped}; buckets match `mergedPrsPerWeek`. */
export interface StatsShippedWeek {
  /** ISO date (Monday, UTC) of the week's start. */
  weekStart: string;
  mergedPrs: number;
  teamPrsAutoMerged: number;
  automationRuns: number;
}

/**
 * Everything DevIntern delivered in the stats window, each unit of work once
 * (`stats.shipped`; absent from older workers).
 */
export interface StatsShipped {
  /** `mergedPrs + teamPrsAutoMerged + automationRuns`. */
  total: number;
  /** Same as `stats.mergedPrs`: agent PRs merged in the window. */
  mergedPrs: number;
  /** Of `mergedPrs`, the agent PRs DevIntern's auto-merge merged itself; not added to `total`. */
  autoMerged: number;
  /** Distinct teammate (non-agent) PRs merged by auto-merge in the window. */
  teamPrsAutoMerged: number;
  /** Succeeded automation runs in the window that opened no PR and were not a no-op. */
  automationRuns: number;
  /** Weekly split: every `mergedPrsPerWeek` bucket plus any other shipped week, zero-filled. */
  perWeek: StatsShippedWeek[];
}
