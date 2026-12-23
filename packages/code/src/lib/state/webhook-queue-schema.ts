/**
 * Webhook queue schema: the `webhook_events`, `webhook_meta`,
 * `processed_events`, `relay_delivery_attempts` and `base_sync_events` tables
 * (see `webhook-queue.ts`) and their additive migrations. Idempotent: every
 * column added after a table first shipped is added only when missing.
 */

import type { Database } from "bun:sqlite";
import { copyFileSync, existsSync } from "fs";

import { parseRowObject, requireString } from "./row-parse";

/**
 * One-time copy of a legacy queue database (e.g. the old /tmp location) to the
 * new path, so pending events and rate-limit state are not lost. Call before
 * opening `dbPath`.
 *
 * @returns Whether the legacy database was copied
 */
export function copyLegacyQueueDb(dbPath: string, legacyDbPath?: string): boolean {
  if (!legacyDbPath || legacyDbPath === dbPath || existsSync(dbPath) || !existsSync(legacyDbPath)) {
    return false;
  }
  copyFileSync(legacyDbPath, dbPath);
  // Carry over WAL/SHM companions if a previous process left them behind.
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${legacyDbPath}${suffix}`)) {
      copyFileSync(`${legacyDbPath}${suffix}`, `${dbPath}${suffix}`);
    }
  }
  return true;
}

/**
 * Create the webhook queue tables, indexes, and missing columns.
 *
 * @param db - Writable queue-database connection
 */
export function initWebhookQueueSchema(db: Database): void {
  db.run(`
      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      )
    `);

  // The provider delivery an event was queued for. Nullable: rows from older
  // versions, and deliveries without an id, carry none.
  const eventColumns = columnNames(db, "webhook_events");
  if (!eventColumns.has("delivery_source")) {
    db.run("ALTER TABLE webhook_events ADD COLUMN delivery_source TEXT");
  }
  if (!eventColumns.has("delivery_id")) {
    db.run("ALTER TABLE webhook_events ADD COLUMN delivery_id TEXT");
  }
  db.run(`
      CREATE INDEX IF NOT EXISTS idx_webhook_events_delivery
      ON webhook_events(delivery_source, delivery_id)
    `);

  // Index for finding pending/processing events
  db.run(`
      CREATE INDEX IF NOT EXISTS idx_webhook_events_status
      ON webhook_events(status)
    `);

  // Key/value store for cross-restart state (e.g. per-harness rate limits).
  db.run(`
      CREATE TABLE IF NOT EXISTS webhook_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

  // Provider delivery/comment ids already handled. Retention here is
  // independent of the events table (completed event rows are deleted;
  // dedupe state must outlive them).
  db.run(`
      CREATE TABLE IF NOT EXISTS processed_events (
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        processed_at INTEGER NOT NULL,
        PRIMARY KEY (source, external_id)
      )
    `);

  // Durable retry bookkeeping for relayed envelopes. The control plane owns
  // redelivery, so a delivery that keeps failing must stop pinning the local
  // cursor after a bounded number of attempts.
  db.run(`
      CREATE TABLE IF NOT EXISTS relay_delivery_attempts (
        external_id TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      )
    `);

  initBaseSyncEventsSchema(db);
}

/**
 * Durable base-branch advancement events. This is deliberately separate from
 * `webhook_events`: eligibility is discovered by polling, deferrals do not
 * consume attempts, and the deterministic id is also the eventual
 * `processed_events` key.
 */
function initBaseSyncEventsSchema(db: Database): void {
  db.run(`
      CREATE TABLE IF NOT EXISTS base_sync_events (
        external_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        head_observed_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        updated_at INTEGER NOT NULL
      )
    `);
  // Columns added after the table shipped (base-sync revival).
  const baseSyncColumns = columnNames(db, "base_sync_events");
  if (!baseSyncColumns.has("revivals")) {
    db.run("ALTER TABLE base_sync_events ADD COLUMN revivals INTEGER NOT NULL DEFAULT 0");
  }
  if (!baseSyncColumns.has("revive_base_tip")) {
    db.run("ALTER TABLE base_sync_events ADD COLUMN revive_base_tip TEXT");
  }
}

function columnNames(db: Database, table: "webhook_events" | "base_sync_events"): Set<string> {
  const context = `PRAGMA table_info(${table})`;
  return new Set(
    db
      .query(context)
      .all()
      .map((column) => requireString(parseRowObject(column, context), "name", context)),
  );
}
