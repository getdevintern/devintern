/**
 * Durable dedupe records for provider-issued event ids (`processed_events` in
 * the webhook queue database). Shared by webhook, relay, polling-feedback and
 * base-sync work; the `WebhookQueue` methods of the same names delegate here.
 */

import type { Database } from "bun:sqlite";

/** Whether a provider-issued event id was already handled. */
export function hasProcessedEvent(db: Database, source: string, externalId: string): boolean {
  const row = db
    .query(`SELECT 1 FROM processed_events WHERE source = ? AND external_id = ?`)
    .get(source, externalId);
  return row !== null && row !== undefined;
}

/**
 * Record a provider-issued event id as handled (idempotent).
 *
 * @returns `true` when this call inserted the record (it owns the claim)
 */
export function insertProcessedEvent(db: Database, source: string, externalId: string): boolean {
  const result = db.run(
    `INSERT INTO processed_events (source, external_id, processed_at) VALUES (?, ?, ?)
       ON CONFLICT(source, external_id) DO NOTHING`,
    [source, externalId, Date.now()],
  );
  return result.changes === 1;
}

/** Withdraw a handled record so the event id can be claimed again. */
export function deleteProcessedEvent(db: Database, source: string, externalId: string): void {
  db.run(`DELETE FROM processed_events WHERE source = ? AND external_id = ?`, [source, externalId]);
}
