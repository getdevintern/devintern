/** Parser for `GET /api/stats`. */

import type { StatsResponse } from "@/lib/api";
import type { RunActivity, RunActivityCell, StatsShipped, StatsShippedWeek } from "@/lib/api-stats";
import {
  count,
  dict,
  list,
  must,
  nullable,
  num,
  object,
  optionalList,
  or,
  response,
  section,
  str,
  text,
} from "@/lib/parse";
import type { Parser } from "@/lib/parse";
import { runOrigin } from "./runs";

type Stats = NonNullable<StatsResponse["stats"]>;
type Totals = Stats["totals"];
type OriginStatuses = NonNullable<Stats["byOriginStatus"]>;
type OriginStatus = OriginStatuses[keyof OriginStatuses];

const weekCount = object<Stats["runsPerWeek"][number]>({ weekStart: must(str), count });

// The keys of these maps are statuses and origins, including any a newer
// worker adds, so they are kept as sent; only the values are checked.
const counts = dict(num) as Parser<Record<string, number> | undefined>;
const originStatuses = dict(
  object<OriginStatus>({ succeeded: count, failed: count, escalated: count, abandoned: count }),
) as Parser<OriginStatuses | undefined>;

const stats = object<Stats>({
  totals: section<Totals>({
    runs: count,
    byStatus: or(counts, () => ({})) as Parser<Totals["byStatus"]>,
  }),
  successRate: nullable(num),
  escalationRate: nullable(num),
  rateBasis: object<NonNullable<Stats["rateBasis"]>>({
    terminal: count,
    succeeded: count,
    escalated: count,
  }),
  runsPerWeek: list(weekCount),
  mergedPrs: num,
  mergedPrsPerWeek: optionalList(weekCount),
  shipped: object<StatsShipped>({
    total: count,
    mergedPrs: count,
    autoMerged: count,
    teamPrsAutoMerged: count,
    automationRuns: count,
    perWeek: list(
      object<StatsShippedWeek>({
        weekStart: must(str),
        mergedPrs: count,
        teamPrsAutoMerged: count,
        automationRuns: count,
      }),
    ),
  }),
  medianDurationMs: nullable(num),
  byHarness: list(
    object<Stats["byHarness"][number]>({
      harness: must(str),
      runs: count,
      succeeded: count,
      failed: count,
      escalated: count,
      medianDurationMs: nullable(num),
    }),
  ),
  byOrigin: or(counts, () => ({})) as Parser<Stats["byOrigin"]>,
  interruptedByStop: num,
  byOriginStatus: originStatuses,
  activity: object<RunActivity>({
    timezone: text,
    cells: list(
      object<RunActivityCell>({
        origin: runOrigin,
        weekday: must(num),
        hour: must(num),
        starts: count,
        busyMs: count,
      }),
    ),
  }),
});

export const parseStatsResponse = response(
  object<StatsResponse>({
    window: text,
    hostTimeZone: str,
    stats: nullable(stats),
  }),
);
