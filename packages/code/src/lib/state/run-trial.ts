/** Leaving automation trials out of a query over `runs`. */

import type { Database } from "bun:sqlite";

import { hasColumn } from "./sqlite";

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
