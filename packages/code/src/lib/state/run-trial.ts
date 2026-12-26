/** The trial columns of `runs`, and leaving trials out of a query over it. */

import type { Database } from "bun:sqlite";

import type { RunMeta } from "./run-types";
import { hasColumn } from "./sqlite";

/** Column values that mark a new run as a trial and keep the schedule it was tried with. */
export function trialColumns(meta: RunMeta): { trial: 0 | 1; trialSchedule: string | null } {
  return { trial: meta.trial ? 1 : 0, trialSchedule: meta.trialSchedule ?? null };
}

/**
 * SQL condition that keeps every run except trials, which published nothing
 * and so belong in no delivery or automation statistic. A database opened
 * read-only may predate the column, and then holds no trials.
 *
 * @param alias - Alias of `runs` in the query, when it has one
 */
export function notTrialSql(db: Database, alias?: string): string {
  const column = alias ? `${alias}.trial` : "trial";
  return hasColumn(db, "runs", "trial") ? `${column} = 0` : "1 = 1";
}
