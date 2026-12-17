/**
 * Tasks waiting for the harness a usage limit interrupted them on
 * (`usage_limit_waits` in the workspace DB, `usage_limit_resume = "wait"`).
 *
 * One row per `(team, task_key)`, written by the fleet executor when a run
 * exits on a usage limit and removed when a later run of the task settles.
 * When the wait ends is not stored: it is the harness's own persisted
 * usage-limit window, so clearing that window releases the task.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "fs";
import { dirname } from "path";

import { configureSqliteConnection } from "./sqlite";
import { WebhookQueue } from "./webhook-queue";

/** A task pinned to the harness it was running on when the limit hit. */
export interface UsageLimitWait {
  taskKey: string;
  /** Team that acquired the task; unset for ad-hoc and single-tracker tasks. */
  team?: string;
  /** Repo the task ran in. */
  repo: string;
  harness: string;
  /** Ad-hoc (`worker add`) task, which also has a queue row of its own. */
  adHoc: boolean;
  /** When the usage limit interrupted the task (epoch ms). */
  since: number;
}

/** A wait whose harness is still usage-limited. */
export interface OpenUsageLimitWait extends UsageLimitWait {
  /** Epoch ms when the harness's limit window ends. */
  until: number;
}

const TABLE = "usage_limit_waits";

function withWritableDb<T>(dbPath: string, run: (db: Database) => T): T {
  const dir = dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    db.run(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        task_key TEXT NOT NULL,
        team TEXT NOT NULL DEFAULT '',
        repo TEXT NOT NULL,
        harness TEXT NOT NULL,
        ad_hoc INTEGER NOT NULL DEFAULT 0,
        since INTEGER NOT NULL,
        PRIMARY KEY (task_key, team)
      )
    `);
    return run(db);
  } finally {
    db.close();
  }
}

function parseRow(row: unknown): UsageLimitWait | null {
  if (typeof row !== "object" || row === null) return null;
  if (!("task_key" in row) || !("team" in row) || !("repo" in row)) return null;
  if (!("harness" in row) || !("ad_hoc" in row) || !("since" in row)) return null;
  const { task_key: taskKey, team, repo, harness, since } = row;
  if (typeof taskKey !== "string" || typeof repo !== "string") return null;
  if (typeof harness !== "string" || harness === "" || typeof since !== "number") return null;
  return {
    taskKey,
    ...(typeof team === "string" && team !== "" ? { team } : {}),
    repo,
    harness,
    adHoc: row.ad_hoc === 1,
    since,
  };
}

function readRows(dbPath: string, where: string, params: string[]): UsageLimitWait[] {
  if (!existsSync(dbPath)) return [];
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    return db
      .query(`SELECT * FROM ${TABLE} ${where} ORDER BY since ASC`)
      .all(...params)
      .map(parseRow)
      .filter((wait): wait is UsageLimitWait => wait !== null);
  } catch {
    // No wait was ever recorded (missing table), or the DB cannot be read.
    return [];
  } finally {
    db?.close();
  }
}

/** Record (or move) a task's wait to `wait.harness`. */
export function recordUsageLimitWait(dbPath: string, wait: Omit<UsageLimitWait, "since">): void {
  withWritableDb(dbPath, (db) =>
    db.run(
      `INSERT INTO ${TABLE} (task_key, team, repo, harness, ad_hoc, since)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_key, team) DO UPDATE
       SET repo = excluded.repo, harness = excluded.harness,
           ad_hoc = excluded.ad_hoc, since = excluded.since`,
      [wait.taskKey, wait.team ?? "", wait.repo, wait.harness, wait.adHoc ? 1 : 0, Date.now()],
    ),
  );
}

/** Forget a task's wait; a no-op when it has none. */
export function clearUsageLimitWait(dbPath: string, taskKey: string, team?: string): void {
  if (!readUsageLimitWait(dbPath, taskKey, team)) return;
  withWritableDb(dbPath, (db) =>
    db.run(`DELETE FROM ${TABLE} WHERE task_key = ? AND team = ?`, [taskKey, team ?? ""]),
  );
}

/** The wait recorded for one task, if any. */
export function readUsageLimitWait(
  dbPath: string,
  taskKey: string,
  team?: string,
): UsageLimitWait | undefined {
  return readRows(dbPath, "WHERE task_key = ? AND team = ?", [taskKey, team ?? ""])[0];
}

/**
 * Recorded waits whose harness is still usage-limited, oldest first. Read-only,
 * for `worker queue`, `worker status`, and the dashboard.
 */
export function listOpenUsageLimitWaits(
  dbPath: string,
  now: number = Date.now(),
): OpenUsageLimitWait[] {
  const waits = readRows(dbPath, "", []);
  if (waits.length === 0) return [];
  let queue: WebhookQueue | null = null;
  try {
    queue = new WebhookQueue({ dbPath, readonly: true });
    const windows = queue.getAllRateLimits();
    return waits.flatMap((wait) => {
      const until = windows[wait.harness];
      return until !== undefined && until > now ? [{ ...wait, until }] : [];
    });
  } catch {
    return [];
  } finally {
    queue?.close();
  }
}

/** `waiting for claude-code usage limit to reset at 2026-12-17T18:00:00.000Z` */
export function usageLimitWaitMessage(wait: Pick<OpenUsageLimitWait, "harness" | "until">): string {
  return `waiting for ${wait.harness} usage limit to reset at ${new Date(wait.until).toISOString()}`;
}
