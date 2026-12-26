/**
 * Free-text search over runs, as part of the WHERE clause the list and count
 * queries of `RunStore` share.
 *
 * Titles are derived from `task_description` and not stored, so SQL cannot
 * match them: the descriptions of the runs the other filters leave are read
 * and their derived titles compared here. Matching the description text
 * instead would return runs whose row shows no trace of the term.
 */
import type { Database } from "bun:sqlite";

import { deriveTaskTitle } from "../observability/task-title";
import { runFilterClause } from "./run-rows";
import type { RunFilter } from "./run-types";
import { notTrialSql } from "./run-trial";

interface WhereClause {
  where: string;
  params: (string | number)[];
}

/** Columns matched as a case-insensitive substring (SQLite folds ASCII only). */
const SEARCH_COLUMNS = ["task_key", "ticket_key", "repo", "automation_id", "branch"] as const;

/** Markup {@link deriveTaskTitle} drops, so `DEV_PORT` still finds its title. */
function withoutTitleMarkup(term: string): string {
  return term.replace(/[*_`]/g, "");
}

/** The PR number a term such as `1222` or `#1222` names, if any. */
function prNumberTerm(term: string): number | undefined {
  const digits = /^#?(\d+)$/.exec(term)?.[1];
  const number = Number(digits);
  return digits && Number.isSafeInteger(number) ? number : undefined;
}

/** Ids of the runs in `base` whose derived title contains the term. */
function runIdsByTitle(db: Database, base: WhereClause, term: string): number[] {
  const needle = withoutTitleMarkup(term).trim().toLowerCase();
  if (!needle) return [];
  const rows = db
    .query<{ id: number; description: string | null }, (string | number)[]>(
      `SELECT id, task_description AS description FROM runs ${base.where}`,
    )
    .all(...base.params);
  return rows
    .filter(({ description }) =>
      deriveTaskTitle(description ?? undefined)
        ?.toLowerCase()
        .includes(needle),
    )
    .map(({ id }) => id);
}

/** `base` narrowed to trials or to every other run; unchanged when neither was asked for. */
function withTrialFilter(db: Database, base: WhereClause, trial: boolean | undefined): WhereClause {
  if (trial === undefined) return base;
  const others = notTrialSql(db);
  const condition = trial ? `NOT (${others})` : others;
  return { ...base, where: `${base.where ? `${base.where} AND` : "WHERE"} ${condition}` };
}

/** WHERE clause and bind params for a {@link RunFilter}, including its search term. */
export function runWhereClause(db: Database, filter: RunFilter): WhereClause {
  const base = withTrialFilter(db, runFilterClause(filter), filter.trial);
  const term = filter.search?.trim();
  if (!term) return base;

  const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  const matches = SEARCH_COLUMNS.map((column) => `${column} LIKE ? ESCAPE '\\'`);
  const params: (string | number)[] = SEARCH_COLUMNS.map(() => pattern);
  const prNumber = prNumberTerm(term);
  if (prNumber !== undefined) {
    matches.push("pr_number = ?");
    params.push(prNumber);
  }
  matches.push("id IN (SELECT value FROM json_each(?))");
  params.push(JSON.stringify(runIdsByTitle(db, base, term)));

  return {
    where: `${base.where ? `${base.where} AND` : "WHERE"} (${matches.join(" OR ")})`,
    params: [...base.params, ...params],
  };
}
