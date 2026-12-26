/**
 * The `advisor_host_activity` table: the numbers of the last lookup of each
 * repository. Readers treat a missing table as "nothing looked up yet".
 */

import type { Database } from "bun:sqlite";
import { createHash } from "crypto";

import { HostActivitySchema } from "./host-activity";
import type { HostActivity } from "./host-activity";

/** Numbers older than this (the worker was stopped) no longer describe the repository. */
const MAX_AGE_MS = 3 * 24 * 60 * 60_000;

type Repo = { name: string; remote: string };

interface HostRow {
  remote_hash: string;
  attempted_at: number;
  activity: string | null;
}

/** Tells a changed remote. Hashed because a remote may carry credentials. */
const hashOf = ({ remote }: Repo) => createHash("sha256").update(remote).digest("hex");

export function initHostSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS advisor_host_activity (
      repo TEXT PRIMARY KEY,
      remote_hash TEXT NOT NULL,
      attempted_at INTEGER NOT NULL,
      activity TEXT
    )
  `);
}

function readRow(db: Database, repo: Repo): HostRow | null {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'advisor_host_activity'")
    .get();
  if (!table) return null;
  const row = db
    .query<HostRow, [string]>(
      "SELECT remote_hash, attempted_at, activity FROM advisor_host_activity WHERE repo = ?",
    )
    .get(repo.name);
  return row?.remote_hash === hashOf(repo) ? row : null;
}

/** The stored numbers of a repository; undefined without recent, readable ones. */
export function readHostActivity(db: Database, repo: Repo, now: number): HostActivity | undefined {
  const row = readRow(db, repo);
  if (!row?.activity || now - row.attempted_at > MAX_AGE_MS) return undefined;
  try {
    return HostActivitySchema.safeParse(JSON.parse(row.activity)).data;
  } catch {
    return undefined;
  }
}

/** When the repository was last looked up; undefined when it never was. */
export function lastAttempt(db: Database, repo: Repo): number | undefined {
  return readRow(db, repo)?.attempted_at;
}

/** Record a lookup; without `activity` that it starts, so a restart does not repeat it. */
export function writeHostActivity(
  db: Database,
  repo: Repo,
  attemptedAt: number,
  activity?: HostActivity,
): void {
  db.query(
    `INSERT INTO advisor_host_activity (repo, remote_hash, attempted_at, activity) VALUES (?, ?, ?, ?)
     ON CONFLICT (repo) DO UPDATE SET remote_hash = excluded.remote_hash,
       attempted_at = excluded.attempted_at, activity = excluded.activity`,
  ).run(repo.name, hashOf(repo), attemptedAt, activity ? JSON.stringify(activity) : null);
}
