/**
 * Reads of the webhook queue's `webhook_events` table: the {@link WebhookEvent}
 * domain type, row parsing, and the single-event, recovery, failed-event and
 * per-status count queries. Writes stay on `WebhookQueue`, next to the retry
 * policy and logging that drive them.
 */

import type { Database } from "bun:sqlite";

import {
  RowParseError,
  optionalString,
  parseRowObject,
  requireEnum,
  requireNonNegativeInteger,
  requireNumber,
  requireString,
} from "./row-parse";

export type WebhookEventStatus = "pending" | "processing" | "completed" | "failed";

export interface WebhookEvent {
  id: string;
  eventType: string;
  payload: string; // JSON stringified
  status: WebhookEventStatus;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  lastError?: string;
  /** Provider delivery the event was queued for; absent on rows that have none. */
  delivery?: WebhookDeliveryRef;
}

/** A provider delivery, as claimed and recorded by the queue's dedupe methods. */
export interface WebhookDeliveryRef {
  source: string;
  externalId: string;
}

/** Queued event counts by status (completed events are deleted, so not counted). */
export interface WebhookQueueStats {
  pending: number;
  processing: number;
  failed: number;
}

const WEBHOOK_EVENT_STATUSES = [
  "pending",
  "processing",
  "completed",
  "failed",
] as const satisfies readonly WebhookEventStatus[];

/** Load a single queued event by id, or `null` when it does not exist. */
export function readWebhookEvent(db: Database, id: string): WebhookEvent | null {
  const row = db
    .query(
      `SELECT *
       FROM webhook_events WHERE id = ?`,
    )
    .get(id);

  if (!row) {
    return null;
  }

  return parseWebhookEventRow(row);
}

/**
 * Pending and in-flight events ordered by creation time. A malformed row is
 * left in the database for inspection, but cannot prevent healthy events from
 * being recovered.
 */
export function readRecoverableEvents(db: Database): WebhookEvent[] {
  const rows = db
    .query(
      `SELECT *
       FROM webhook_events
       WHERE status IN ('pending', 'processing')
       ORDER BY created_at ASC`,
    )
    .all();

  const events: WebhookEvent[] = [];
  for (const row of rows) {
    try {
      events.push(parseWebhookEventRow(row));
    } catch (error) {
      if (!(error instanceof RowParseError)) throw error;
      console.warn(`[WebhookQueue] Skipping malformed pending event: ${error.message}`);
    }
  }
  return events;
}

/** Permanently failed events ordered by creation time. */
export function readFailedEvents(db: Database): WebhookEvent[] {
  const rows = db
    .query(
      `SELECT *
       FROM webhook_events
       WHERE status = 'failed'
       ORDER BY created_at ASC`,
    )
    .all();

  return rows.map((row) => parseWebhookEventRow(row));
}

/** Count queued events by status. */
export function countWebhookEvents(db: Database): WebhookQueueStats {
  const stats = db
    .query(`
      SELECT status, COUNT(*) as count
      FROM webhook_events
      GROUP BY status
    `)
    .all();

  const result = { pending: 0, processing: 0, failed: 0 };
  for (const row of stats) {
    const record = parseRowObject(row, "webhook_events stats row");
    const status = record.status;
    // Aggregate/diagnostic read: skip unrecognized status groups (e.g. a
    // corrupted BLOB) instead of throwing, so /health and startup reporting
    // degrade gracefully rather than failing on one bad row.
    if (typeof status !== "string") continue;
    if (!(WEBHOOK_EVENT_STATUSES as readonly string[]).includes(status)) continue;
    const count = requireNumber(record, "count", "webhook_events stats row");
    if (status === "pending") result.pending = count;
    else if (status === "processing") result.processing = count;
    else if (status === "failed") result.failed = count;
  }

  return result;
}

/** Parse one `webhook_events` row read from SQLite into a {@link WebhookEvent}. */
function parseWebhookEventRow(row: unknown): WebhookEvent {
  const record = parseRowObject(row, "webhook_events row");
  const source = optionalString(record, "delivery_source", "webhook_events row");
  const externalId = optionalString(record, "delivery_id", "webhook_events row");
  return {
    id: requireString(record, "id", "webhook_events row"),
    eventType: requireString(record, "event_type", "webhook_events row"),
    payload: requireString(record, "payload", "webhook_events row"),
    status: requireEnum(WEBHOOK_EVENT_STATUSES, record.status, "status", "webhook_events row"),
    createdAt: requireNumber(record, "created_at", "webhook_events row"),
    updatedAt: requireNumber(record, "updated_at", "webhook_events row"),
    attempts: requireNonNegativeInteger(record, "attempts", "webhook_events row"),
    lastError: optionalString(record, "last_error", "webhook_events row"),
    ...(source && externalId ? { delivery: { source, externalId } } : {}),
  };
}
