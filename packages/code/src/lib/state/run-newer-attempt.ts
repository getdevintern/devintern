/**
 * Newer attempts at the same work as a run, for the dashboard run detail.
 *
 * "Same work" mirrors the Runs list's grouping (`runGroupKey` in
 * `packages/dashboard-ui/src/lib/run-groups.ts`): same origin, same repo name
 * (`owner/name` and bare `name` match), and same task key, or same PR number
 * when neither run has a task key.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import type { RunRecord, RunStatus } from "./run-recorder";
import { configureSqliteConnection } from "./sqlite";

/** The newest later run at the same work. */
export interface NewerAttempt {
  id: number;
  status: RunStatus;
  startedAt: number;
  prUrl?: string;
  prNumber?: number;
  /** How many later runs attempted the same work, this one included. */
  count: number;
}

interface AttemptRow {
  id: number;
  status: RunStatus;
  started_at: number;
  repo: string | null;
  pr_url: string | null;
  pr_number: number | null;
}

function repoName(repo: string | null | undefined): string {
  return repo?.split("/").pop()?.toLowerCase() ?? "";
}

function laterRows(db: Database, run: RunRecord): AttemptRow[] {
  const select = "SELECT id, status, started_at, repo, pr_url, pr_number FROM runs";
  if (run.taskKey) {
    return db
      .query<AttemptRow, [string, string, number]>(
        `${select} WHERE task_key = ? AND origin = ? AND id > ? ORDER BY id DESC`,
      )
      .all(run.taskKey, run.origin, run.id);
  }
  if (run.prNumber !== undefined) {
    return db
      .query<AttemptRow, [number, string, number]>(
        `${select} WHERE id > ?3 AND origin = ?2 AND pr_number = ?1
         AND (task_key IS NULL OR task_key = '') ORDER BY id DESC`,
      )
      .all(run.prNumber, run.origin, run.id);
  }
  return [];
}

/**
 * Read the newest later attempt at a run's work over a read-only connection.
 * Best-effort: a missing or unreadable database reads as no newer attempt.
 *
 * @param historyDbPath - DB holding `runs`
 * @param run - The run to look past
 */
export function readNewerAttempt(historyDbPath: string, run: RunRecord): NewerAttempt | undefined {
  if (!run.taskKey && run.prNumber === undefined) return undefined;
  if (!existsSync(historyDbPath)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(historyDbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    const repo = repoName(run.repo);
    const matches = laterRows(db, run).filter((row) => repoName(row.repo) === repo);
    const newest = matches[0];
    if (!newest) return undefined;
    return {
      id: newest.id,
      status: newest.status,
      startedAt: newest.started_at,
      ...(newest.pr_url ? { prUrl: newest.pr_url } : {}),
      ...(newest.pr_number !== null ? { prNumber: newest.pr_number } : {}),
      count: matches.length,
    };
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}
