/**
 * Batched `runs` lookups for lists of tasks and pull requests, behind the
 * `RunStore` methods of the same purpose: one query however long the list is.
 */

import type { Database } from "bun:sqlite";

import { runFromRow } from "./run-rows";
import type { RunRecord } from "./run-types";

/** Latest run per task key or PR web URL; see `RunStore.latestRunBy`. */
export function latestRunBy(
  db: Database,
  column: "task_key" | "pr_url",
  values: readonly string[],
): Map<string, RunRecord> {
  const map = new Map<string, RunRecord>();
  const keys = [...new Set(values)];
  if (keys.length === 0) {
    return map;
  }
  const placeholders = keys.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY ${column} ORDER BY started_at DESC, id DESC
         ) AS rn
         FROM runs WHERE ${column} IN (${placeholders})
       ) WHERE rn = 1`,
    )
    .all(...keys) as Record<string, unknown>[];
  for (const row of rows) {
    map.set(row[column] as string, runFromRow(row));
  }
  return map;
}

/**
 * A run that carries a task description. Only the run that worked on the task
 * has one: follow-up runs on its PR (auto-merge, CI fix, conflict resolution)
 * are recorded without it.
 */
export interface DescribedRun {
  description: string;
  prUrl?: string;
  taskKey?: string;
  /** As recorded: a workspace repo name, or the code host's project path. */
  repo?: string;
}

const optionalText = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * Runs with a task description that match any of the PR URLs or task keys,
 * most recent first, in one query. Only the latest run per PR URL, task key,
 * and repo is returned. A key match says nothing about the repository: task
 * keys can repeat across repositories, so the caller has to check it.
 *
 * @param db - Runs database
 * @param wanted - PR web URLs and task keys to look up
 */
export function listDescribedRuns(
  db: Database,
  wanted: { prUrls: readonly string[]; taskKeys: readonly string[] },
): DescribedRun[] {
  const prUrls = [...new Set(wanted.prUrls)];
  const taskKeys = [...new Set(wanted.taskKeys)];
  if (prUrls.length === 0 && taskKeys.length === 0) return [];
  const placeholders = (values: string[]): string => values.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT pr_url, task_key, repo, task_description FROM (
         SELECT id, started_at, pr_url, task_key, repo, task_description, ROW_NUMBER() OVER (
           PARTITION BY pr_url, task_key, repo ORDER BY started_at DESC, id DESC
         ) AS rn
         FROM runs
         WHERE task_description IS NOT NULL
           AND (pr_url IN (${placeholders(prUrls)}) OR task_key IN (${placeholders(taskKeys)}))
       ) WHERE rn = 1
       ORDER BY started_at DESC, id DESC`,
    )
    .all(...prUrls, ...taskKeys) as Record<string, unknown>[];
  return rows.flatMap((row) => {
    // SQLite does not enforce column types: skip a corrupted description.
    const description = optionalText(row.task_description);
    if (description === undefined) return [];
    return [
      {
        description,
        prUrl: optionalText(row.pr_url),
        taskKey: optionalText(row.task_key),
        repo: optionalText(row.repo),
      },
    ];
  });
}
