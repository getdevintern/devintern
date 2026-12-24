/**
 * Per-harness state kept in the webhook queue's `webhook_meta` key/value
 * table so it survives worker restarts: active usage-limit windows, the most
 * recent limit hit, and the failover chain's active harness. The
 * `WebhookQueue` rate-limit and active-harness methods delegate here.
 */

import type { Database } from "bun:sqlite";

import { parsePersistedQuotaSnapshot } from "../worker/harness-quota";
import type { PersistedQuotaSnapshot } from "../worker/harness-quota";
import { parseUsageLimitState } from "../worker/usage-limit-state";
import type { UsageLimitState } from "../worker/usage-limit-state";
import { parseRowObject, requireString } from "./row-parse";

/**
 * `webhook_meta` key prefix for what is remembered about a harness's last
 * usage limit. Kept after its window elapses: the next limit needs it.
 */
const LIMIT_STATE_KEY_PREFIX = "limit_state:";

/** `webhook_meta` key prefix for the most recent usage-limit hit per harness. */
const LAST_LIMIT_KEY_PREFIX = "last_limit:";

/** `webhook_meta` key prefix for a harness's active rate-limit reset time. */
const RATE_LIMIT_KEY_PREFIX = "rate_limit:";

/** `webhook_meta` key prefix for a harness's latest reported quota snapshot. */
const QUOTA_KEY_PREFIX = "quota:";

/** `webhook_meta` key for the failover chain's active harness. */
const ACTIVE_HARNESS_KEY = "failover:active_harness";

const UPSERT_META = `INSERT INTO webhook_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`;

/** A recorded usage-limit hit: when it happened and when the window resets. */
export interface LastLimitHit {
  hitAt: number;
  untilMs: number;
}

/** Persist a harness's rate-limit reset epoch and record the hit. */
export function writeRateLimit(
  db: Database,
  harness: string,
  untilMs: number,
  hitAtMs: number,
): void {
  db.run(UPSERT_META, [`${RATE_LIMIT_KEY_PREFIX}${harness}`, String(untilMs)]);
  // Kept after the window elapses (unlike `rate_limit:`) so the dashboard can
  // tell "quota confirmed available" from "window ran out, quota unchecked".
  db.run(UPSERT_META, [
    `${LAST_LIMIT_KEY_PREFIX}${harness}`,
    JSON.stringify({ hitAt: hitAtMs, untilMs }),
  ]);
}

/** Remove a harness's persisted rate-limit, if any. */
export function deleteRateLimit(db: Database, harness: string): void {
  db.run(`DELETE FROM webhook_meta WHERE key = ?`, [`${RATE_LIMIT_KEY_PREFIX}${harness}`]);
}

/** Read a harness's persisted rate-limit reset epoch, or `null` when none. */
export function readRateLimit(db: Database, harness: string): number | null {
  const row = db
    .query(`SELECT value FROM webhook_meta WHERE key = ?`)
    .get(`${RATE_LIMIT_KEY_PREFIX}${harness}`);
  if (!row) {
    return null;
  }
  const ms = Number(readMetaValue(row));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Every persisted rate-limit window, keyed by harness. A malformed row is
 * skipped and passed to `onMalformed` instead of aborting the read.
 */
export function readAllRateLimits(
  db: Database,
  onMalformed: (error: unknown) => void,
): Record<string, number> {
  const rows = db
    .query(`SELECT key, value FROM webhook_meta WHERE key LIKE '${RATE_LIMIT_KEY_PREFIX}%'`)
    .all();
  const result: Record<string, number> = {};
  for (const row of rows) {
    try {
      const record = parseRowObject(row, "webhook_meta row");
      const key = requireString(record, "key", "webhook_meta row");
      const ms = Number(requireString(record, "value", "webhook_meta row"));
      if (Number.isFinite(ms)) {
        result[key.slice(RATE_LIMIT_KEY_PREFIX.length)] = ms;
      }
    } catch (error) {
      onMalformed(error);
    }
  }
  return result;
}

/** The most recent limit hit per harness, elapsed windows included; corrupt rows are skipped. */
export function readAllLastLimits(db: Database): Record<string, LastLimitHit> {
  const rows = db
    .query(`SELECT key, value FROM webhook_meta WHERE key LIKE '${LAST_LIMIT_KEY_PREFIX}%'`)
    .all();
  const result: Record<string, LastLimitHit> = {};
  for (const row of rows) {
    try {
      const record = parseRowObject(row, "webhook_meta row");
      const key = requireString(record, "key", "webhook_meta row");
      const parsed: unknown = JSON.parse(requireString(record, "value", "webhook_meta row"));
      if (typeof parsed !== "object" || parsed === null) continue;
      const { hitAt, untilMs } = parsed as Record<string, unknown>;
      if (typeof hitAt === "number" && typeof untilMs === "number") {
        result[key.slice(LAST_LIMIT_KEY_PREFIX.length)] = { hitAt, untilMs };
      }
    } catch {
      // Skip a corrupt row; the dashboard treats the harness as never limited.
    }
  }
  return result;
}

/** Persist or (with `null`) forget what is known about a harness's last usage limit. */
export function writeUsageLimitState(
  db: Database,
  harness: string,
  state: UsageLimitState | null,
): void {
  const key = `${LIMIT_STATE_KEY_PREFIX}${harness}`;
  if (state) db.run(UPSERT_META, [key, JSON.stringify(state)]);
  else db.run(`DELETE FROM webhook_meta WHERE key = ?`, [key]);
}

/** Remembered usage-limit state per harness; corrupt rows are skipped. */
export function readAllUsageLimitStates(db: Database): Record<string, UsageLimitState> {
  const rows = db
    .query(`SELECT key, value FROM webhook_meta WHERE key LIKE '${LIMIT_STATE_KEY_PREFIX}%'`)
    .all();
  const result: Record<string, UsageLimitState> = {};
  for (const row of rows) {
    try {
      const record = parseRowObject(row, "webhook_meta row");
      const key = requireString(record, "key", "webhook_meta row");
      const state = parseUsageLimitState(requireString(record, "value", "webhook_meta row"));
      if (state) result[key.slice(LIMIT_STATE_KEY_PREFIX.length)] = state;
    } catch {
      // Skip a corrupt row; the harness is treated as never limited.
    }
  }
  return result;
}

/** Persist or (with `null`) forget a harness's latest reported quota snapshot. */
export function writeQuotaSnapshot(
  db: Database,
  harness: string,
  snapshot: PersistedQuotaSnapshot | null,
): void {
  const key = `${QUOTA_KEY_PREFIX}${harness}`;
  if (!snapshot) {
    db.run(`DELETE FROM webhook_meta WHERE key = ?`, [key]);
    return;
  }
  const existing = readQuotaSnapshot(db, harness);
  if (existing && existing.observedAtMs > snapshot.observedAtMs) return;
  db.run(UPSERT_META, [key, JSON.stringify(snapshot)]);
}

/** Latest reported quota snapshot per harness; corrupt rows are skipped. */
export function readAllQuotaSnapshots(db: Database): Record<string, PersistedQuotaSnapshot> {
  const rows = db
    .query(`SELECT key, value FROM webhook_meta WHERE key LIKE '${QUOTA_KEY_PREFIX}%'`)
    .all();
  const result: Record<string, PersistedQuotaSnapshot> = {};
  for (const row of rows) {
    try {
      const record = parseRowObject(row, "webhook_meta row");
      const key = requireString(record, "key", "webhook_meta row");
      const raw = requireString(record, "value", "webhook_meta row");
      const snapshot = parsePersistedQuotaSnapshot(JSON.parse(raw));
      if (snapshot) result[key.slice(QUOTA_KEY_PREFIX.length)] = snapshot;
    } catch {
      // Skip a corrupt row; the harness is treated as having no quota snapshot.
    }
  }
  return result;
}

/** Read one harness's latest reported quota snapshot, or null when none is readable. */
export function readQuotaSnapshot(db: Database, harness: string): PersistedQuotaSnapshot | null {
  const row = db
    .query(`SELECT value FROM webhook_meta WHERE key = ?`)
    .get(`${QUOTA_KEY_PREFIX}${harness}`);
  if (!row) return null;
  try {
    return parsePersistedQuotaSnapshot(JSON.parse(readMetaValue(row))) ?? null;
  } catch {
    return null;
  }
}

/** Persist the failover chain's active harness. */
export function writeActiveHarness(db: Database, harness: string): void {
  db.run(UPSERT_META, [ACTIVE_HARNESS_KEY, harness]);
}

/** Forget the persisted active harness. */
export function deleteActiveHarness(db: Database): void {
  db.run(`DELETE FROM webhook_meta WHERE key = ?`, [ACTIVE_HARNESS_KEY]);
}

/**
 * Read the persisted active harness, or `null` when none.
 *
 * @throws {RowParseError} When the persisted value is not a string.
 */
export function readActiveHarness(db: Database): string | null {
  const row = db.query(`SELECT value FROM webhook_meta WHERE key = ?`).get(ACTIVE_HARNESS_KEY);
  return row ? readMetaValue(row) : null;
}

/** Read a required `value` column from a `webhook_meta` row. */
function readMetaValue(row: unknown): string {
  return requireString(parseRowObject(row, "webhook_meta row"), "value", "webhook_meta row");
}
