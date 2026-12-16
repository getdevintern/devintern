/**
 * Newer attempts at the same work as a run, for the dashboard run detail.
 *
 * "Same work" mirrors the Runs list's grouping (`runGroupKey` in
 * `packages/dashboard-ui/src/lib/run-groups.ts`): same origin (`task` and
 * `error_monitor` count as one, since a retry of an error monitor run records
 * as `task`), same repo name (`owner/name` and bare `name` match), and same
 * task key, or same PR number when neither run has a task key.
 *
 * Runs a retry of the run produced count too, whatever their origin or key:
 * an automation re-run records as `manual` under a new occurrence key.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import type { RunOrigin, RunRecord, RunStatus } from "./run-recorder";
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

const SELECT_ATTEMPT = "SELECT id, status, started_at, repo, pr_url, pr_number FROM runs";

/** Origins whose runs can be attempts at the same task key as a run of `origin`. */
function taskOrigins(origin: RunOrigin): [RunOrigin, RunOrigin] {
  return origin === "task" || origin === "error_monitor"
    ? ["task", "error_monitor"]
    : [origin, origin];
}

function laterRows(db: Database, run: RunRecord): AttemptRow[] {
  const select = SELECT_ATTEMPT;
  if (run.taskKey) {
    return db
      .query<AttemptRow, [string, string, string, number]>(
        `${select} WHERE task_key = ? AND origin IN (?, ?) AND id > ? ORDER BY id DESC`,
      )
      .all(run.taskKey, ...taskOrigins(run.origin), run.id);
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
 * @param retryRunIds - Runs that retries of `run` produced
 */
export function readNewerAttempt(
  historyDbPath: string,
  run: RunRecord,
  retryRunIds: readonly number[] = [],
): NewerAttempt | undefined {
  if (!run.taskKey && run.prNumber === undefined && retryRunIds.length === 0) return undefined;
  if (!existsSync(historyDbPath)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(historyDbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    const repo = repoName(run.repo);
    const byId = new Map(
      laterRows(db, run)
        .filter((row) => repoName(row.repo) === repo)
        .map((row) => [row.id, row]),
    );
    const byRunId = db.query<AttemptRow, [number]>(`${SELECT_ATTEMPT} WHERE id = ?`);
    for (const id of retryRunIds) {
      const row = id > run.id ? byRunId.get(id) : null;
      if (row) byId.set(row.id, row);
    }
    const matches = [...byId.values()].sort((a, b) => b.id - a.id);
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
