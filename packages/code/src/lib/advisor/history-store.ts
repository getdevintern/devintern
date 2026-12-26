/**
 * What the workspace database does not keep for the opportunity checks, noted
 * by the worker's daily pass: on which days it ran with which repositories
 * registered, and the tasks people queued by hand (settled queue rows are
 * pruned after 30 days by default). Readers treat a missing table as "nothing noted yet".
 */

import { Database } from "bun:sqlite";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import { DAY_MS } from "./data";

/** Longest look-back of a check that reads this history. */
export const HISTORY_DAYS = 60;

/** A task a person queued, as far as its own queue row tells. */
export interface HandTask {
  taskKey: string;
  repo: string;
  title: string;
  status: string;
  createdAt: number;
}

function initHistorySchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS advisor_worker_days (
      day TEXT NOT NULL,
      repo TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (day, repo)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS advisor_hand_tasks (
      task_key TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
}

export function hasTable(db: Database, name: string): boolean {
  return (
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
  );
}

/** The UTC day of a time. */
export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * Queue rows since `since` that a person added: from the terminal or the
 * dashboard, not by a plan, by a run, from an assistant's proposal, or as a
 * part of a dependency chain.
 */
function queuedHandTasks(db: Database, since: number): HandTask[] {
  if (!hasTable(db, "injected_tasks")) return [];
  return db
    .query(
      `SELECT task_key AS taskKey, repo, title, status, created_at AS createdAt
       FROM injected_tasks
       WHERE created_at >= ? AND parent_run_id IS NULL AND depends_on IS NULL
         AND (actor IN ('local:add', 'local:dashboard')
              OR (actor LIKE 'dashboard:%' AND actor NOT LIKE '%(auto-apply)'))
         AND (idempotency_key IS NULL
              OR (idempotency_key NOT LIKE 'plan:%' AND idempotency_key NOT LIKE 'proposal:%'))`,
    )
    .all(since) as HandTask[];
}

/**
 * Keys of tasks that came from a plan, a run's suggestion, another run, or an
 * automation, by records that outlive the queue row.
 */
function machineTaskKeys(db: Database): Set<string> {
  const sources = [
    ["plan_tasks", "SELECT task_key FROM plan_tasks WHERE task_key IS NOT NULL"],
    ["run_suggestions", "SELECT task_key FROM run_suggestions WHERE task_key IS NOT NULL"],
    [
      "run_outputs",
      "SELECT ref_key AS task_key FROM run_outputs WHERE kind = 'injected_task' AND ref_key IS NOT NULL",
    ],
    [
      "runs",
      "SELECT DISTINCT task_key FROM runs WHERE automation_id IS NOT NULL AND task_key IS NOT NULL",
    ],
  ] as const;
  return new Set(
    sources.flatMap(([table, sql]) =>
      hasTable(db, table)
        ? (db.query(sql).all() as { task_key: string }[]).map((row) => row.task_key)
        : [],
    ),
  );
}

/** Tasks people queued by hand since `since`, oldest first, including pruned ones the worker noted. */
export function readHandTasks(db: Database, since: number): HandTask[] {
  const noted = hasTable(db, "advisor_hand_tasks")
    ? (db
        .query(
          `SELECT task_key AS taskKey, repo, title, status, created_at AS createdAt
           FROM advisor_hand_tasks WHERE created_at >= ?`,
        )
        .all(since) as HandTask[])
    : [];
  // The queue row, while there is one, is newer than the note.
  const byKey = new Map(
    [...noted, ...queuedHandTasks(db, since)].map((task) => [task.taskKey, task]),
  );
  const machine = machineTaskKeys(db);
  return [...byKey.values()]
    .filter((task) => !machine.has(task.taskKey))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** When the worker ran with `repo` registered, one time a day, since `since` and oldest first. */
export function readWorkerDays(db: Database, repo: string, since: number): number[] {
  if (!hasTable(db, "advisor_worker_days")) return [];
  const rows = db
    .query(
      "SELECT seen_at FROM advisor_worker_days WHERE repo = ? AND seen_at >= ? ORDER BY seen_at",
    )
    .all(repo, since) as { seen_at: number }[];
  return rows.map((row) => row.seen_at);
}

/** Note today's facts and drop those no check looks back to. Only the running worker calls this. */
export function recordHistory(dbPath: string, repos: readonly string[], now: number): void {
  assertStateDbWritable(dbPath);
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    initHistorySchema(db);
    db.transaction(() => {
      const since = now - HISTORY_DAYS * DAY_MS;
      db.run("DELETE FROM advisor_worker_days WHERE seen_at < ?", [since]);
      db.run("DELETE FROM advisor_hand_tasks WHERE created_at < ?", [since]);
      const day = db.query(
        "INSERT OR IGNORE INTO advisor_worker_days (day, repo, seen_at) VALUES (?, ?, ?)",
      );
      for (const repo of repos) day.run(dayOf(now), repo, now);
      const task = db.query(
        `INSERT OR REPLACE INTO advisor_hand_tasks (task_key, repo, title, status, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const { taskKey, repo, title, status, createdAt } of queuedHandTasks(db, since)) {
        task.run(taskKey, repo, title, status, createdAt);
      }
    }).immediate();
  } finally {
    db.close();
  }
}
