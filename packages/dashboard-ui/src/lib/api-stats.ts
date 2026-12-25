/** `/api/stats` types split out of `api.ts` (see packages/code/src/lib/observability/dashboard-stats.ts). */

import type { RunOrigin } from "@/lib/api";

/** One non-empty local weekday × hour bucket for one origin. */
export interface RunActivityCell {
  origin: RunOrigin;
  /** 0 = Monday … 6 = Sunday. */
  weekday: number;
  hour: number;
  starts: number;
  /** Agent time in this hour; overlapping runs add up. */
  busyMs: number;
}

export interface RunActivity {
  /** IANA timezone the buckets are expressed in. */
  timezone: string;
  cells: RunActivityCell[];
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

/** Tokens as the harness reported them; a count it did not report is absent, not zero. */
export interface AgentTokenCounts {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  /** Input written to the prompt cache; older Codex versions do not report it. */
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

/** Agent calls that share a step, harness, and model. */
export interface AgentUsageGroup {
  step: string;
  harness: string;
  /** Absent when unknown. */
  model?: string;
  calls: number;
  /** Calls whose harness reported tokens; `usage` covers only these. */
  callsWithTokens: number;
  durationMs: number;
  usage?: AgentTokenCounts;
  /** `verify` only: passes matched to these calls; absent when none matched. */
  verifyPasses?: { total: number; approved: number };
}

/** Agent time and tokens of a stats window or one run, most agent time first. */
export interface AgentUsageBreakdown {
  calls: number;
  callsWithTokens: number;
  groups: AgentUsageGroup[];
}

/** Changed lines (added plus removed) of a PR; `unknown` when no size was recorded. */
export type PrSize = "up-to-150" | "151-400" | "401-900" | "over-900" | "unknown";

/** Outcomes of a set of PRs. */
export interface PrOutcomeCounts {
  /** PRs opened: merged, closed, open, and unknown together. */
  prs: number;
  merged: number;
  closed: number;
  open: number;
  /** Closed, but nothing recorded whether they merged. */
  unknownOutcome: number;
  ciFixPrs: number;
  feedbackPrs: number;
  /** Verification rounds over the task's own runs on a PR, for the PRs with any. */
  verify: { prs: number; rounds: number };
  timeToMerge: { prs: number; medianMs: number | null };
}

/** PRs implemented by one harness and model. */
export interface PrOutcomeGroup extends PrOutcomeCounts {
  harness: string;
  /** Absent when unknown. */
  model?: string;
  bySize: ({ size: PrSize } & PrOutcomeCounts)[];
  /** PRs opened per week, without empty weeks. */
  perWeek: { weekStart: string; count: number }[];
}

/** Tokens one harness spent per merged PR it worked on. */
export interface HarnessMergedPrTokens {
  harness: string;
  mergedPrs: number;
  /** Merged PRs where every call reported its tokens; `average` covers only these. */
  prsWithTokens: number;
  average?: AgentTokenCounts;
}

/** Outcomes of the agent PRs opened in a stats window, most PRs first. */
export interface PrOutcomes {
  prs: number;
  groups: PrOutcomeGroup[];
  tokensPerMergedPr: HarnessMergedPrTokens[];
}
