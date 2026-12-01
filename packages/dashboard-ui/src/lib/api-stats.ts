/** `/api/stats` pieces split out of `api.ts` (see packages/code/src/lib/observability/dashboard-stats.ts). */

import type { RunOrigin } from "@/lib/api";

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

/** Delivered work in a stats window, each unit counted once (`stats.shipped`). */
export interface StatsShipped {
  /** `mergedPrs + teamPrsAutoMerged + automationRuns`. */
  total: number;
  mergedPrs: number;
  /** Of `mergedPrs`, merged by DevIntern's auto-merge; not added to `total`. */
  autoMerged: number;
  /** Teammates' PRs merged by auto-merge. */
  teamPrsAutoMerged: number;
  /** Succeeded automation runs that opened no PR (those count once merged). */
  automationRuns: number;
  perWeek: {
    weekStart: string;
    mergedPrs: number;
    teamPrsAutoMerged: number;
    automationRuns: number;
  }[];
}
