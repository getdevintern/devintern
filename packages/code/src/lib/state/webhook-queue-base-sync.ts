/**
 * Durable base-sync events (`base_sync_events` in the webhook queue database):
 * one row per PR base-branch advancement, with its retry, head-stability and
 * revival state. The `WebhookQueue` base-sync methods delegate here.
 */

import type { Database } from "bun:sqlite";

import { resolveBaseSyncExhausted } from "../notifications/base-sync";
import {
  optionalString,
  parseRowObject,
  requireEnum,
  requireNonNegativeInteger,
  requireNumber,
  requireString,
} from "./row-parse";
import { deleteProcessedEvent, insertProcessedEvent } from "./webhook-queue-processed-events";

export type BaseSyncEventStatus = "pending" | "completed" | "failed";

export interface BaseSyncEvent {
  externalId: string;
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  headObservedAt: number;
  attempts: number;
  status: BaseSyncEventStatus;
  lastError?: string;
  /**
   * Last meaningful change (creation, head movement, attempt outcome) —
   * deliberately NOT bumped by no-op observations, so it anchors retry
   * backoff.
   */
  updatedAt: number;
  /** Times this event was revived after exhausting, because its base branch moved. */
  revivals: number;
  /**
   * Base branch tip last recorded for an exhausted event (when first seen
   * exhausted, then at each revival); a different tip means the base moved.
   */
  reviveBaseTip?: string;
}

/** A base-sync observation: the PR's current base and head. */
export interface BaseSyncObservation {
  externalId: string;
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  now?: number;
}

const BASE_SYNC_EVENT_STATUSES = [
  "pending",
  "completed",
  "failed",
] as const satisfies readonly BaseSyncEventStatus[];

/**
 * Create or observe a deterministic base-sync event. Head changes reset only
 * its quiet timer; a new base atomically supersedes older pending work for the
 * same PR.
 */
export function observeBaseSyncEvent(db: Database, input: BaseSyncObservation): BaseSyncEvent {
  const now = input.now ?? Date.now();
  return db.transaction(() => {
    db.run(
      `DELETE FROM base_sync_events
         WHERE repo = ? AND pr_number = ? AND status = 'pending' AND external_id <> ?`,
      [input.repo, input.prNumber, input.externalId],
    );
    db.run(
      `INSERT INTO base_sync_events
           (external_id, repo, pr_number, base_sha, head_sha, head_observed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(external_id) DO UPDATE SET
           head_sha = excluded.head_sha,
           head_observed_at = CASE
             WHEN base_sync_events.head_sha <> excluded.head_sha THEN excluded.head_observed_at
             ELSE base_sync_events.head_observed_at
           END,
           -- updated_at anchors retry backoff, so only meaningful changes
           -- (a new head) may move it; routine polls must not.
           updated_at = CASE
             WHEN base_sync_events.head_sha <> excluded.head_sha THEN excluded.updated_at
             ELSE base_sync_events.updated_at
           END`,
      [input.externalId, input.repo, input.prNumber, input.baseSha, input.headSha, now, now],
    );
    return getBaseSyncEvent(db, input.externalId)!;
  })();
}

/** Load durable retry and head-stability state for a base-sync event. */
export function getBaseSyncEvent(db: Database, externalId: string): BaseSyncEvent | null {
  const row = db.query(`SELECT * FROM base_sync_events WHERE external_id = ?`).get(externalId);
  return row ? parseBaseSyncEventRow(row) : null;
}

/** Consume one real execution attempt and return the new attempt count. */
export function beginBaseSyncAttempt(db: Database, externalId: string, now: number): number {
  db.run(
    `UPDATE base_sync_events SET attempts = attempts + 1, updated_at = ? WHERE external_id = ?`,
    [now, externalId],
  );
  return getBaseSyncEvent(db, externalId)?.attempts ?? 0;
}

/**
 * Undo a tentative attempt. `updated_at` is deliberately left alone: defers
 * are benign, and moving the retry-backoff anchor here would stall real
 * retries.
 */
export function deferBaseSyncAttempt(db: Database, externalId: string): void {
  db.run(
    `UPDATE base_sync_events
       SET attempts = MAX(0, attempts - 1) WHERE external_id = ?`,
    [externalId],
  );
}

/**
 * Persist a failure: back to `pending` for a retry, or `failed` once the
 * event has used `maxRetries` attempts.
 *
 * @returns `true` when the event is now exhausted
 */
export function recordBaseSyncFailure(
  db: Database,
  event: BaseSyncEvent,
  error: string,
  now: number,
  maxRetries: number,
): boolean {
  const exhausted = event.attempts >= maxRetries;
  db.run(
    `UPDATE base_sync_events SET status = ?, last_error = ?, updated_at = ? WHERE external_id = ?`,
    [exhausted ? "failed" : "pending", error, now, event.externalId],
  );
  return exhausted;
}

/** Mark a success/safe skip terminal and publish the canonical dedupe key. */
export function completeBaseSyncEvent(db: Database, source: string, externalId: string): void {
  db.transaction(() => {
    const event = getBaseSyncEvent(db, externalId);
    db.run(
      `UPDATE base_sync_events SET status = 'completed', updated_at = ? WHERE external_id = ?`,
      [Date.now(), externalId],
    );
    insertProcessedEvent(db, source, externalId);
    // Completing the event proves the conflict is gone, so an earlier
    // restart-exhaustion row for the same PR is stale.
    if (event) resolveBaseSyncExhausted(db, event.repo, event.prNumber);
  })();
}

/** Mark an exhausted event processed so restarts cannot revive it. */
export function exhaustBaseSyncEvent(
  db: Database,
  source: string,
  externalId: string,
  error: string,
): void {
  db.transaction(() => {
    db.run(
      `UPDATE base_sync_events SET status = 'failed', last_error = ?, updated_at = ? WHERE external_id = ?`,
      [error, Date.now(), externalId],
    );
    insertProcessedEvent(db, source, externalId);
  })();
}

/** Record the base branch tip seen for an exhausted event that has none yet. */
export function noteBaseSyncBaseTip(db: Database, externalId: string, baseTip: string): void {
  db.run(
    `UPDATE base_sync_events SET revive_base_tip = ?
       WHERE external_id = ? AND status = 'failed' AND revive_base_tip IS NULL`,
    [baseTip, externalId],
  );
}

/**
 * Give an exhausted event `attempts` short of the limit again because its base
 * branch moved to `baseTip`, and withdraw its dedupe key. `updated_at` is left
 * alone: the last failure stays the backoff and cooldown anchor.
 */
export function reviveBaseSyncEvent(
  db: Database,
  source: string,
  externalId: string,
  baseTip: string,
  attempts: number,
): void {
  db.transaction(() => {
    db.run(
      `UPDATE base_sync_events
         SET status = 'pending', attempts = ?, last_error = NULL,
             revivals = revivals + 1, revive_base_tip = ?
         WHERE external_id = ? AND status = 'failed'`,
      [attempts, baseTip, externalId],
    );
    deleteProcessedEvent(db, source, externalId);
  })();
}

/** Explicit operator retry for an exhausted base-SHA event. */
export function resetBaseSyncEvent(db: Database, source: string, externalId: string): void {
  db.transaction(() => {
    db.run(
      `UPDATE base_sync_events
         SET status = 'pending', attempts = 0, last_error = NULL,
             head_observed_at = ?, updated_at = ?
         WHERE external_id = ?`,
      [Date.now(), Date.now(), externalId],
    );
    deleteProcessedEvent(db, source, externalId);
  })();
}

/** Parse one `base_sync_events` row read from SQLite into a {@link BaseSyncEvent}. */
function parseBaseSyncEventRow(row: unknown): BaseSyncEvent {
  const record = parseRowObject(row, "base_sync_events row");
  return {
    externalId: requireString(record, "external_id", "base_sync_events row"),
    repo: requireString(record, "repo", "base_sync_events row"),
    prNumber: requireNumber(record, "pr_number", "base_sync_events row"),
    baseSha: requireString(record, "base_sha", "base_sync_events row"),
    headSha: requireString(record, "head_sha", "base_sync_events row"),
    headObservedAt: requireNumber(record, "head_observed_at", "base_sync_events row"),
    attempts: requireNonNegativeInteger(record, "attempts", "base_sync_events row"),
    status: requireEnum(BASE_SYNC_EVENT_STATUSES, record.status, "status", "base_sync_events row"),
    lastError: optionalString(record, "last_error", "base_sync_events row"),
    updatedAt: requireNumber(record, "updated_at", "base_sync_events row"),
    revivals:
      record.revivals === undefined || record.revivals === null
        ? 0
        : requireNonNegativeInteger(record, "revivals", "base_sync_events row"),
    reviveBaseTip: optionalString(record, "revive_base_tip", "base_sync_events row"),
  };
}
