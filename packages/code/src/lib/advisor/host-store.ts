/**
 * The `advisor_host_activity` table: what the lookups of each repository found.
 * A part that a lookup could not read keeps its last value, with the time that
 * value was read, so one failed request does not take a suggestion away.
 * Readers treat a missing table as "nothing looked up yet".
 */

import type { Database } from "bun:sqlite";
import { createHash } from "crypto";
import { z } from "zod";

import { HostActivitySchema } from "./host-activity";
import type { HostActivity } from "./host-activity";

/** Numbers older than this (the worker was stopped, or lookups fail) no longer describe the repository. */
const MAX_AGE_MS = 3 * 24 * 60 * 60_000;

/** `readAt`: when each known part was read; without it, at the row's `attempted_at`. */
const StoredActivitySchema = HostActivitySchema.extend({
  readAt: z.record(z.string(), z.number()).optional(),
});
const PartsSchema = HostActivitySchema.partial();

const UNKNOWN: HostActivity = { ci: null, passedOnRerun: null, reviews: null, cliReady: null };

/** The parts that are known, and when each was read. */
interface KnownParts {
  parts: Partial<HostActivity>;
  readAt: Record<string, number>;
}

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

/** The known parts of `activity` that were read within the age limit. */
function knownParts(
  activity: HostActivity,
  now: number,
  readAtOf: (part: string) => number,
): KnownParts {
  const known = Object.entries(activity).flatMap(([part, value]) => {
    // A time in the future is from before the clock was set back.
    const at = Math.min(readAtOf(part), now);
    return value === null || value === undefined || now - at > MAX_AGE_MS
      ? []
      : [{ part, value, at }];
  });
  return {
    parts: PartsSchema.parse(Object.fromEntries(known.map(({ part, value }) => [part, value]))),
    readAt: Object.fromEntries(known.map(({ part, at }) => [part, at])),
  };
}

/** What is still known from earlier lookups of the same remote. */
function readKnownParts(db: Database, repo: Repo, now: number): KnownParts | undefined {
  const row = readRow(db, repo);
  if (!row?.activity) return undefined;
  try {
    const { readAt, ...activity } = StoredActivitySchema.parse(JSON.parse(row.activity));
    return knownParts(activity, now, (part) => readAt?.[part] ?? row.attempted_at);
  } catch {
    return undefined;
  }
}

/** The stored numbers of a repository; undefined without readable ones, null parts are unknown or old. */
export function readHostActivity(db: Database, repo: Repo, now: number): HostActivity | undefined {
  const known = readKnownParts(db, repo, now);
  return known && { ...UNKNOWN, ...known.parts };
}

/** When the repository was last looked up; undefined when it never was. */
export function lastAttempt(db: Database, repo: Repo): number | undefined {
  return readRow(db, repo)?.attempted_at;
}

/**
 * Record a lookup; without `activity` that it starts, so a restart does not
 * repeat it. Parts it did not read keep their last value.
 */
export function writeHostActivity(
  db: Database,
  repo: Repo,
  attemptedAt: number,
  activity?: HostActivity,
): void {
  const kept = readKnownParts(db, repo, attemptedAt);
  const found = activity && knownParts(activity, attemptedAt, () => attemptedAt);
  const stored = (kept || found) && {
    ...UNKNOWN,
    ...kept?.parts,
    ...found?.parts,
    readAt: { ...kept?.readAt, ...found?.readAt },
  };
  db.query(
    `INSERT INTO advisor_host_activity (repo, remote_hash, attempted_at, activity) VALUES (?, ?, ?, ?)
     ON CONFLICT (repo) DO UPDATE SET remote_hash = excluded.remote_hash,
       attempted_at = excluded.attempted_at, activity = excluded.activity`,
  ).run(repo.name, hashOf(repo), attemptedAt, stored ? JSON.stringify(stored) : null);
}
