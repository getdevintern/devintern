/**
 * Tasks waiting for the harness a usage limit interrupted them on
 * (`usage_limit_waits` in the workspace DB, `usage_limit_resume = "wait"`).
 *
 * One row per `(team, task_key)`, written by the fleet executor when a run
 * exits on a usage limit and removed when a later run of the task settles, its
 * harness fails to start, its ad-hoc row is cancelled, or its ticket leaves the
 * poll results.
 * When the wait ends is not stored: it is the harness's own persisted
 * usage-limit window, so clearing that window releases the task.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "fs";
import { dirname } from "path";

import {
  DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
  normalizeQuotaReservePercent,
  quotaBlockedUntilMs,
} from "../worker/harness-quota";
import { configureSqliteConnection } from "./sqlite";
import { WebhookQueue } from "./webhook-queue";
import { assertStateDbWritable } from "./state-write-guard";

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
  assertStateDbWritable(dbPath);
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
        polled INTEGER NOT NULL DEFAULT 0,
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

/** Forget an ad-hoc task's wait, on the connection that cancels its queue row. */
export function clearAdHocUsageLimitWait(db: Database, taskKey: string): void {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(TABLE);
  if (table) db.run(`DELETE FROM ${TABLE} WHERE task_key = ? AND ad_hoc = 1`, [taskKey]);
}

/**
 * Forget the waits of one source's tickets that its poll search used to return
 * and no longer does (closed, or moved out of the query). A ticket the search
 * never returned (delegated over the relay) keeps its wait.
 *
 * @param search.startedAt - Epoch ms the search began; a wait recorded since
 *   may belong to a ticket that was still out of the query when it ran.
 * @param search.isActive - Whether a run of the ticket is queued or running.
 */
export function pruneUnpolledUsageLimitWaits(
  dbPath: string,
  search: {
    team?: string;
    keys: ReadonlySet<string>;
    startedAt: number;
    isActive: (taskKey: string) => boolean;
  },
): void {
  const team = search.team ?? "";
  const waits = readRows(dbPath, "WHERE team = ? AND ad_hoc = 0", [team]);
  if (waits.length === 0) return;
  withWritableDb(dbPath, (db) => {
    for (const { taskKey, since } of waits) {
      if (search.keys.has(taskKey)) {
        db.run(`UPDATE ${TABLE} SET polled = 1 WHERE task_key = ? AND team = ?`, [taskKey, team]);
      } else if (since < search.startedAt && !search.isActive(taskKey)) {
        db.run(
          `DELETE FROM ${TABLE} WHERE task_key = ? AND team = ? AND polled = 1 AND since = ?`,
          [taskKey, team, since],
        );
      }
    }
  });
}

/** Ad-hoc tasks that can still run; a settled or cancelled one waits for nothing. */
function liveAdHocKeys(dbPath: string): Set<string> {
  const db = new Database(dbPath, { readonly: true });
  try {
    configureSqliteConnection(db, { readonly: true });
    const rows = db
      .query("SELECT task_key FROM injected_tasks WHERE status IN ('pending', 'running')")
      .all();
    return new Set(
      rows.flatMap((row) =>
        typeof row === "object" && row !== null && "task_key" in row ? [String(row.task_key)] : [],
      ),
    );
  } catch {
    // No ad-hoc queue in this DB.
    return new Set();
  } finally {
    db.close();
  }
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
  quotaReservePercent: number = DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
): OpenUsageLimitWait[] {
  const recorded = readRows(dbPath, "", []);
  if (recorded.length === 0) return [];
  const live = recorded.some((wait) => wait.adHoc) ? liveAdHocKeys(dbPath) : new Set<string>();
  const waits = recorded.filter((wait) => !wait.adHoc || live.has(wait.taskKey));
  let queue: WebhookQueue | null = null;
  try {
    queue = new WebhookQueue({ dbPath, readonly: true });
    const windows = queue.getAllRateLimits();
    const quotas = queue.getAllQuotaSnapshots();
    const reserve = normalizeQuotaReservePercent(quotaReservePercent);
    return waits.flatMap((wait) => {
      const window = windows[wait.harness];
      const rateUntil = window !== undefined && window > now ? window : 0;
      const quotaUntil = quotaBlockedUntilMs(quotas[wait.harness], reserve, now) ?? 0;
      const until = Math.max(rateUntil, quotaUntil);
      return until > now ? [{ ...wait, until }] : [];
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
