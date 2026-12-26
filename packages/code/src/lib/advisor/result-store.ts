/**
 * Dismissed automation results, in `advisor_result_dismissals`. The install
 * time is part of the key: an automation removed and added again is a new one.
 * Readers treat a missing table as "nothing dismissed".
 */

import { Database } from "bun:sqlite";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";

export interface ResultDismissal {
  key: string;
  addedAt: number;
  reason?: string;
}

export function readResultDismissals(db: Database): ResultDismissal[] {
  const table = db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'advisor_result_dismissals'",
    )
    .get();
  if (!table) return [];
  const rows = db.query("SELECT key, added_at, reason FROM advisor_result_dismissals").all() as {
    key: string;
    added_at: number;
    reason: string | null;
  }[];
  return rows.map(({ key, added_at: addedAt, reason }) => ({
    key,
    addedAt,
    ...(reason ? { reason } : {}),
  }));
}

/** Store a dismissal, or take it back. */
export function writeResultDismissal(
  dbPath: string,
  { key, addedAt, reason }: ResultDismissal,
  dismissed: boolean,
  now: number,
): void {
  assertStateDbWritable(dbPath);
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    db.run(`
      CREATE TABLE IF NOT EXISTS advisor_result_dismissals (
        key TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        reason TEXT,
        dismissed_at INTEGER NOT NULL,
        PRIMARY KEY (key, added_at)
      )
    `);
    if (dismissed) {
      db.run(
        `INSERT OR REPLACE INTO advisor_result_dismissals (key, added_at, reason, dismissed_at)
         VALUES (?, ?, ?, ?)`,
        [key, addedAt, reason ?? null, now],
      );
    } else {
      db.run("DELETE FROM advisor_result_dismissals WHERE key = ? AND added_at = ?", [
        key,
        addedAt,
      ]);
    }
  } finally {
    db.close();
  }
}
