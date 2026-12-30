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
export function insertProcessedEvent(
  db: Database,
  source: string,
  externalId: string,
  processedAt: number = Date.now(),
): boolean {
  const result = db.run(
    `INSERT INTO processed_events (source, external_id, processed_at) VALUES (?, ?, ?)
       ON CONFLICT(source, external_id) DO NOTHING`,
    [source, externalId, processedAt],
  );
  return result.changes === 1;
}

/**
 * When an event id, or any `<externalId><suffix>…` id derived from it, was
 * last recorded as handled (epoch ms); null when none was.
 */
export function latestProcessedEventAt(
  db: Database,
  source: string,
  externalId: string,
  suffix: string,
): number | null {
  const prefix = externalId + suffix;
  const row = db
    .query<{ at: number | null }, [string, string, string, string]>(
      `SELECT MAX(processed_at) AS at FROM processed_events
       WHERE source = ? AND (external_id = ? OR substr(external_id, 1, length(?)) = ?)`,
    )
    .get(source, externalId, prefix, prefix);
  return row?.at ?? null;
}

/** A regression of an already handled event id, claimed under its own derived id. */
export interface RegressionClaim {
  /** Id to insert, `<externalId><suffix>…`. */
  key: string;
  externalId: string;
  suffix: string;
  /** Epoch ms of the regression. */
  regressedAt: number;
  /** Handling time to record. */
  processedAt: number;
}

/**
 * Record a regression as handled unless it already is: the id or one derived
 * from it was recorded at or after the regression. One statement, so two
 * processes holding different regression times cannot both win.
 *
 * @returns `true` when this call inserted the record (it owns the claim)
 */
export function insertRegressionEvent(
  db: Database,
  source: string,
  claim: RegressionClaim,
): boolean {
  const prefix = claim.externalId + claim.suffix;
  const result = db.run(
    `INSERT INTO processed_events (source, external_id, processed_at)
       SELECT ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM processed_events
         WHERE source = ? AND (external_id = ? OR substr(external_id, 1, length(?)) = ?)
           AND processed_at >= ?
       )
       ON CONFLICT(source, external_id) DO NOTHING`,
    [
      source,
      claim.key,
      claim.processedAt,
      source,
      claim.externalId,
      prefix,
      prefix,
      claim.regressedAt,
    ],
  );
  return result.changes === 1;
}

/** Withdraw a handled record so the event id can be claimed again. */
export function deleteProcessedEvent(db: Database, source: string, externalId: string): void {
  db.run(`DELETE FROM processed_events WHERE source = ? AND external_id = ?`, [source, externalId]);
}
