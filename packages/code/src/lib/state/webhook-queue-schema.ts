/**
 * Webhook queue schema: the `webhook_events`, `webhook_meta`,
 * `processed_events`, `relay_delivery_attempts` and `base_sync_events` tables
 * (see `webhook-queue.ts`) and their additive migrations. Idempotent: every
 * column added after a table first shipped is added only when missing.
 */

import type { Database } from "bun:sqlite";

import { parseRowObject, requireString } from "./row-parse";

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
  const columnsContext = "PRAGMA table_info(base_sync_events)";
  const baseSyncColumns = new Set(
    db
      .query(columnsContext)
      .all()
      .map((column) =>
        requireString(parseRowObject(column, columnsContext), "name", columnsContext),
      ),
  );
  if (!baseSyncColumns.has("revivals")) {
    db.run("ALTER TABLE base_sync_events ADD COLUMN revivals INTEGER NOT NULL DEFAULT 0");
  }
  if (!baseSyncColumns.has("revive_base_tip")) {
    db.run("ALTER TABLE base_sync_events ADD COLUMN revive_base_tip TEXT");
  }
}
