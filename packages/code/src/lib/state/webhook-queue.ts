/**
 * Webhook Queue with SQLite Persistence
 *
 * Provides durable storage for webhook events to ensure resilience
 * against server crashes. Events are persisted before processing
 * and only removed after successful completion.
 */

import type { UsageLimitState } from "../worker/usage-limit-state";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "fs";
import { dirname } from "path";

import { resolveWorkspaceDir, workspaceDbPath } from "../workspace/paths";
import { resolveBaseSyncExhausted as resolveBaseSyncExhaustedRow } from "../notifications/base-sync";
import { configureSqliteConnection } from "./sqlite";
import { parseRowObject, requireNonNegativeInteger } from "./row-parse";
import {
  beginBaseSyncAttempt,
  completeBaseSyncEvent,
  deferBaseSyncAttempt,
  exhaustBaseSyncEvent,
  getBaseSyncEvent,
  noteBaseSyncBaseTip,
  observeBaseSyncEvent,
  recordBaseSyncFailure,
  resetBaseSyncEvent,
  reviveBaseSyncEvent,
} from "./webhook-queue-base-sync";
import type { BaseSyncEvent, BaseSyncObservation } from "./webhook-queue-base-sync";
import {
  countWebhookEvents,
  readFailedEvents,
  readRecoverableEvents,
  readWebhookEvent,
} from "./webhook-queue-event-reads";
import type {
  WebhookDeliveryRef,
  WebhookEvent,
  WebhookQueueStats,
} from "./webhook-queue-event-reads";
import { deleteDeliveryRows, hasDeliveryRows } from "./webhook-queue-deliveries";
import {
  deleteProcessedEvent,
  hasProcessedEvent,
  insertProcessedEvent,
  insertRegressionEvent,
  latestProcessedEventAt,
} from "./webhook-queue-processed-events";
import type { RegressionClaim } from "./webhook-queue-processed-events";
import {
  deleteActiveHarness,
  deleteRateLimit,
  readActiveHarness,
  readAllLastLimits,
  readAllRateLimits,
  readAllQuotaSnapshots,
  readAllUsageLimitStates,
  readQuotaSnapshot,
  readRateLimit,
  writeActiveHarness,
  writeQuotaSnapshot,
  writeRateLimit,
  writeUsageLimitState,
} from "./webhook-queue-harness-meta";
import type { LastLimitHit } from "./webhook-queue-harness-meta";
import type { PersistedQuotaSnapshot } from "../worker/harness-quota";
import { copyLegacyQueueDb, initWebhookQueueSchema } from "./webhook-queue-schema";
import { assertStateDbWritable } from "./state-write-guard";

export type { BaseSyncEvent } from "./webhook-queue-base-sync";
export type { WebhookDeliveryRef, WebhookEvent } from "./webhook-queue-event-reads";

/** Outcome of claiming a provider delivery for processing. */
export type WebhookDeliveryClaim = "handled" | "inFlight" | "started";

export interface WebhookQueueConfig {
  dbPath: string;
  maxRetries?: number;
  verbose?: boolean;
  /**
   * Path of a pre-relocation queue database. When the target `dbPath` does not
   * exist yet but this legacy file does, it is copied over once so pending
   * events and rate-limit state survive the move out of /tmp.
   */
  legacyDbPath?: string;
  /**
   * Open the DB read-only without creating dirs/tables or migrating (dashboard
   * reads alongside a live worker; throws when the file does not exist).
   */
  readonly?: boolean;
}

/** Old default location; /tmp is wiped on reboot so durable state cannot live there. */
export const LEGACY_DB_PATH = "/tmp/devintern-webhooks/queue.db";

/** How long processed-event ids are retained for dedupe (90 days). */
const PROCESSED_EVENTS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export const DEFAULT_MAX_RETRIES = 3;

/**
 * Resolve the queue database path: the `WEBHOOK_QUEUE_DB` override, otherwise
 * the workspace DB (`~/.devintern/state/queue.db`). Every run, manual or
 * worker, in any checkout, records into the one workspace database; nothing
 * is written into repository checkouts.
 */
export function resolveQueueDbPath(): string {
  return process.env.WEBHOOK_QUEUE_DB || workspaceDbPath(resolveWorkspaceDir());
}

/**
 * Create the state database's directory. Shared by every store that opens
 * `queue.db` for writing, so it also enforces the state-write guard.
 *
 * @param dbPath - Path of the database file about to be opened
 */
export function prepareQueueDbDirectory(dbPath: string): void {
  assertStateDbWritable(dbPath);
  const dir = dirname(dbPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/**
 * SQLite-backed webhook queue for durable event processing.
 */
export class WebhookQueue {
  private db: Database;
  private maxRetries: number;
  private verbose: boolean;
  /**
   * Deliveries currently being processed by this process. Deliberately
   * in-memory: a crash drops a claim so a redelivery (or startup recovery) can
   * re-claim work that never finished. The durable handled record lives in
   * `processed_events`.
   */
  private readonly inFlight = new Set<string>();

  /**
   * Open (or create) the SQLite-backed webhook queue database.
   *
   * @param config - Database path, retry limit, and verbosity
   */
  constructor(config: Partial<WebhookQueueConfig> = {}) {
    const dbPath = config.dbPath || resolveQueueDbPath();
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.verbose = config.verbose ?? false;

    if (config.readonly) {
      this.db = new Database(dbPath, { readonly: true });
      configureSqliteConnection(this.db, { readonly: true });
      return;
    }

    prepareQueueDbDirectory(dbPath);

    if (copyLegacyQueueDb(dbPath, config.legacyDbPath) && this.verbose) {
      console.log(`[WebhookQueue] Migrated legacy queue database from ${config.legacyDbPath}`);
    }

    this.db = new Database(dbPath);
    configureSqliteConnection(this.db);
    this.initializeSchema();
  }

  /** Create tables and indexes if they do not exist. */
  private initializeSchema(): void {
    initWebhookQueueSchema(this.db);

    if (this.verbose) {
      console.log("[WebhookQueue] Database initialized");
    }
  }

  /**
   * Persist the epoch (ms) until which a given agent harness is rate-limited.
   *
   * @param harness - Harness name (e.g. `claude-code`)
   * @param untilMs - Epoch ms when the limit resets
   */
  setRateLimit(harness: string, untilMs: number, hitAtMs: number = Date.now()): void {
    writeRateLimit(this.db, harness, untilMs, hitAtMs);
  }

  /**
   * The most recent usage-limit hit per harness, including windows that have
   * already elapsed. Malformed rows are skipped.
   */
  getAllLastLimits(): Record<string, LastLimitHit> {
    return readAllLastLimits(this.db);
  }

  /** Persist or (with `null`) forget what is known about a harness's last usage limit. */
  setUsageLimitState(harness: string, state: UsageLimitState | null): void {
    writeUsageLimitState(this.db, harness, state);
  }

  /** Remembered usage-limit state per harness (see `worker/usage-limit-state`). */
  getAllUsageLimitStates(): Record<string, UsageLimitState> {
    return readAllUsageLimitStates(this.db);
  }

  /** Remove a harness's persisted rate-limit, if any. */
  clearRateLimit(harness: string): void {
    deleteRateLimit(this.db, harness);
  }

  /**
   * Read the persisted rate-limit reset epoch for a harness.
   *
   * @param harness - Harness name
   * @returns Epoch ms, or `null` when not rate-limited
   */
  getRateLimit(harness: string): number | null {
    return readRateLimit(this.db, harness);
  }

  /**
   * Every persisted per-harness rate-limit window, keyed by harness name.
   *
   * Deliberately per-row tolerant: a malformed `webhook_meta` row is skipped
   * (and logged when verbose) rather than aborting the whole read, so a single
   * corrupted row cannot discard every healthy persisted limit at worker
   * startup. `getActiveHarness` remains fail-fast for a single value; callers
   * that must not fail on corrupt state should guard it (see `WorkerFailover`).
   */
  getAllRateLimits(): Record<string, number> {
    return readAllRateLimits(this.db, (error) => {
      if (this.verbose) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[WebhookQueue] Skipping malformed rate-limit row: ${detail}`);
      }
    });
  }

  /** Persist or (with `null`) forget a harness's latest reported quota snapshot. */
  setQuotaSnapshot(harness: string, snapshot: PersistedQuotaSnapshot | null): void {
    writeQuotaSnapshot(this.db, harness, snapshot);
  }

  /** Latest reported quota snapshot per harness. Malformed rows are skipped. */
  getAllQuotaSnapshots(): Record<string, PersistedQuotaSnapshot> {
    return readAllQuotaSnapshots(this.db);
  }

  /** Read one harness's latest reported quota snapshot, or null when absent. */
  getQuotaSnapshot(harness: string): PersistedQuotaSnapshot | null {
    return readQuotaSnapshot(this.db, harness);
  }

  /**
   * Persist the failover chain's active harness so a worker restart resumes
   * on it instead of snapping back to the primary mid-window.
   *
   * @param harness - Canonical harness name (e.g. `codex`)
   */
  setActiveHarness(harness: string): void {
    writeActiveHarness(this.db, harness);
  }

  /** Forget the persisted active harness (e.g. when the chain changed). */
  clearActiveHarness(): void {
    deleteActiveHarness(this.db);
  }

  /**
   * Read the persisted active harness of the failover chain.
   *
   * Fail-fast: a malformed `webhook_meta` value throws {@link RowParseError}
   * rather than being silently coerced. Callers restoring at startup should
   * guard this (see `WorkerFailover`), since one corrupted row must not prevent
   * the worker from starting.
   *
   * @returns Canonical harness name, or `null` when none was persisted.
   * @throws {RowParseError} When the persisted value is not a string.
   */
  getActiveHarness(): string | null {
    return readActiveHarness(this.db);
  }

  /**
   * Check whether a provider-issued event id was already handled.
   *
   * @param source - Event origin (e.g. `github`)
   * @param externalId - Provider delivery/comment/review id
   */
  hasProcessed(source: string, externalId: string): boolean {
    return hasProcessedEvent(this.db, source, externalId);
  }

  /**
   * Record a provider-issued event id as handled (idempotent).
   *
   * @param source - Event origin (e.g. `github`)
   * @param externalId - Provider delivery/comment/review id
   */
  markProcessed(source: string, externalId: string): void {
    insertProcessedEvent(this.db, source, externalId);
  }

  /**
   * Atomically claim a provider-issued event id for processing.
   *
   * Unlike a separate {@link hasProcessed} / {@link markProcessed} pair, this
   * is safe when multiple queue connections race for the same event. Only the
   * connection that inserts the row owns the claim and may dispatch work.
   *
   * @param processedAt - Handling time to record; now by default
   * @returns `true` when this call acquired the claim
   */
  tryMarkProcessed(source: string, externalId: string, processedAt?: number): boolean {
    return insertProcessedEvent(this.db, source, externalId, processedAt);
  }

  /** {@link tryMarkProcessed} for a regression, refused when it is already handled. */
  tryMarkRegression(source: string, claim: RegressionClaim): boolean {
    return insertRegressionEvent(this.db, source, claim);
  }

  /** When an id, or any `<externalId><suffix>…` id, was last recorded as handled (epoch ms). */
  latestProcessedAt(source: string, externalId: string, suffix: string): number | null {
    return latestProcessedEventAt(this.db, source, externalId, suffix);
  }

  /** Release a provisional processed marker when work was deferred before execution. */
  unmarkProcessed(source: string, externalId: string): void {
    deleteProcessedEvent(this.db, source, externalId);
  }

  /** Namespaced key for the in-memory in-flight set. */
  private deliveryKey(source: string, externalId: string): string {
    return `${source}\u0000${externalId}`;
  }

  /**
   * Claim a provider delivery for in-flight processing.
   *
   * Unlike the raw {@link hasProcessed} / {@link markProcessed} pair, an
   * in-flight claim is not recorded as handled, so a redelivery that arrives
   * while the original is still running is never acknowledged as done.
   *
   * @param source - Event origin (e.g. `github`)
   * @param externalId - Provider delivery id
   * @returns `"handled"` when the durable record exists, `"inFlight"` when the
   *          delivery is already claimed in this process, `"started"` when the
   *          caller now owns it.
   */
  beginDelivery(source: string, externalId: string): WebhookDeliveryClaim {
    if (this.hasProcessed(source, externalId)) {
      return "handled";
    }
    const key = this.deliveryKey(source, externalId);
    if (this.inFlight.has(key)) {
      return "inFlight";
    }
    this.inFlight.add(key);
    return "started";
  }

  /**
   * Record a claimed delivery as handled: durable dedupe row, queued events
   * removed, claim released.
   */
  completeDelivery(source: string, externalId: string): void {
    this.inFlight.delete(this.deliveryKey(source, externalId));
    this.db.transaction(() => {
      this.markProcessed(source, externalId);
      deleteDeliveryRows(this.db, { source, externalId });
    })();
  }

  /**
   * Release a claim without recording it handled (a transient failure). The
   * delivery may then be re-claimed by a redelivery and reprocessed.
   */
  abandonDelivery(source: string, externalId: string): void {
    this.inFlight.delete(this.deliveryKey(source, externalId));
  }

  /** Whether the delivery is currently claimed in this process. */
  isInFlight(source: string, externalId: string): boolean {
    return this.inFlight.has(this.deliveryKey(source, externalId));
  }

  /**
   * Consume one retryable relay-delivery failure and record its error.
   *
   * Relay redelivery is driven by the control plane (the local cursor stays
   * put), so this durable counter is what stops a permanently failing
   * envelope from pinning the cursor for every later delivery.
   *
   * @param externalId - Relay envelope id (source/team/delivery)
   * @param error - Failure message to retain for diagnostics
   * @returns The number of failed attempts recorded so far
   */
  beginRelayDeliveryAttempt(externalId: string, error: string, now: number = Date.now()): number {
    this.db.run(
      `INSERT INTO relay_delivery_attempts (external_id, attempts, last_error, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(external_id) DO UPDATE SET
         attempts = relay_delivery_attempts.attempts + 1,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
      [externalId, error, now],
    );
    const row = this.db
      .query(`SELECT attempts FROM relay_delivery_attempts WHERE external_id = ?`)
      .get(externalId);
    const record = parseRowObject(row, "relay_delivery_attempts row");
    return requireNonNegativeInteger(record, "attempts", "relay_delivery_attempts row");
  }

  /** Forget a relay delivery's retry history once it is handled or exhausted. */
  clearRelayDeliveryAttempts(externalId: string): void {
    this.db.run(`DELETE FROM relay_delivery_attempts WHERE external_id = ?`, [externalId]);
  }

  /**
   * Consume one failed attempt for polling feedback (for example a swept
   * @mention whose handler threw).
   *
   * Polling feedback claims its ids in `processed_events` before running, so a
   * failed handler releases that claim and records an attempt here instead of
   * marking the feedback handled. The durable count bounds the retry so a
   * deterministic failure eventually becomes terminal. Rows share the
   * `relay_delivery_attempts` table (and its stale-row cleanup) under a
   * `feedback:` prefix that cannot collide with relay envelope ids.
   *
   * @param externalId - Feedback id (for example `github:mentions:comment:<id>`)
   * @param error - Failure message to retain for diagnostics
   * @param now - Timestamp of this failure (injected for tests)
   * @returns The number of failed attempts recorded so far
   */
  beginFeedbackAttempt(externalId: string, error: string, now: number = Date.now()): number {
    return this.beginRelayDeliveryAttempt(`feedback:${externalId}`, error, now);
  }

  /** Forget a feedback id's retry history once it settles or is exhausted. */
  clearFeedbackAttempts(externalId: string): void {
    this.clearRelayDeliveryAttempts(`feedback:${externalId}`);
  }

  /** Configured retry ceiling, shared by webhook, base-sync, and relay work. */
  getMaxRetries(): number {
    return this.maxRetries;
  }

  /**
   * Create or observe a deterministic base-sync event. Head changes reset only
   * its quiet timer; a new base atomically supersedes older pending work for
   * the same PR.
   */
  observeBaseSyncEvent(input: BaseSyncObservation): BaseSyncEvent {
    return observeBaseSyncEvent(this.db, input);
  }

  /** Load durable retry and head-stability state for a base-sync event. */
  getBaseSyncEvent(externalId: string): BaseSyncEvent | null {
    return getBaseSyncEvent(this.db, externalId);
  }

  /** Consume one real execution attempt. Eligibility deferrals never call this. */
  beginBaseSyncAttempt(externalId: string, now: number = Date.now()): number {
    return beginBaseSyncAttempt(this.db, externalId, now);
  }

  /**
   * Undo a tentative attempt when the resolver detects concurrent branch
   * movement. `updated_at` is deliberately left alone: defers are benign, and
   * moving the retry-backoff anchor here would stall real retries.
   */
  deferBaseSyncAttempt(externalId: string): void {
    deferBaseSyncAttempt(this.db, externalId);
  }

  /** Persist a retryable failure, or terminally exhaust the event. */
  failBaseSyncEvent(externalId: string, error: string, now: number = Date.now()): boolean {
    const event = this.getBaseSyncEvent(externalId);
    if (!event) return false;
    return recordBaseSyncFailure(this.db, event, error, now, this.maxRetries);
  }

  /** Mark a success/safe skip terminal and publish the canonical dedupe key. */
  completeBaseSyncEvent(source: string, externalId: string): void {
    completeBaseSyncEvent(this.db, source, externalId);
  }

  /**
   * Clear a worker-restart exhaustion row once the PR no longer needs a base
   * sync: GitHub reports it clean, a human fixed it, or it left the open-PR
   * watch list.
   */
  resolveBaseSyncExhausted(repo: string, prNumber: number): void {
    resolveBaseSyncExhaustedRow(this.db, repo, prNumber);
  }

  /** Mark an exhausted event processed so restarts cannot revive it. */
  exhaustBaseSyncEvent(source: string, externalId: string, error: string): void {
    exhaustBaseSyncEvent(this.db, source, externalId, error);
  }

  /** Record the base branch tip seen for an exhausted event that has none yet. */
  noteBaseSyncBaseTip(externalId: string, baseTip: string): void {
    noteBaseSyncBaseTip(this.db, externalId, baseTip);
  }

  /**
   * Give an exhausted event one more attempt because its base branch moved to
   * `baseTip`: back to pending with a single attempt left, so one more failure
   * exhausts it again. `updated_at` is left alone (the last failure stays the
   * backoff and cooldown anchor), and the dedupe key is withdrawn.
   */
  reviveBaseSyncEvent(source: string, externalId: string, baseTip: string): void {
    reviveBaseSyncEvent(this.db, source, externalId, baseTip, Math.max(0, this.maxRetries - 1));
  }

  /** Explicit operator retry for an exhausted base-SHA event. */
  resetBaseSyncEvent(source: string, externalId: string): void {
    resetBaseSyncEvent(this.db, source, externalId);
  }

  /**
   * Delete expired processed ids and their terminal base-sync event rows.
   * Pending base-sync work is retained regardless of age.
   *
   * @param maxAgeMs - Maximum age before deletion (default 90 days)
   * @returns Number of rows deleted
   */
  cleanupProcessedEvents(maxAgeMs = PROCESSED_EVENTS_MAX_AGE_MS): number {
    const cutoff = Date.now() - maxAgeMs;
    return this.db.transaction(() => {
      const result = this.db.run(`DELETE FROM processed_events WHERE processed_at < ?`, [cutoff]);
      this.db.run(
        `DELETE FROM base_sync_events
         WHERE status IN ('completed', 'failed') AND updated_at < ?`,
        [cutoff],
      );
      // Attempt rows are cleared when a delivery settles; this only reaps
      // stale rows left behind by a crash before that bookkeeping ran.
      this.db.run(`DELETE FROM relay_delivery_attempts WHERE updated_at < ?`, [cutoff]);
      return result.changes;
    })();
  }

  /** Generate a unique event id (`timestamp-random`). */
  private generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  /**
   * Persist a new webhook event as `pending`.
   *
   * @param eventType - GitHub event type string
   * @param payload - Parsed webhook JSON payload
   * @returns Generated event id
   */
  enqueue(eventType: string, payload: unknown): string {
    return this.insertEvent(eventType, payload);
  }

  /**
   * Persist the events of one provider delivery, replacing whatever an earlier,
   * abandoned attempt at the same delivery left behind.
   *
   * @returns Generated event ids, in the order of `events`
   */
  enqueueDelivery(
    delivery: WebhookDeliveryRef,
    events: ReadonlyArray<{ eventType: string; payload: unknown }>,
  ): string[] {
    return this.db.transaction(() => {
      deleteDeliveryRows(this.db, delivery);
      return events.map((event) => this.insertEvent(event.eventType, event.payload, delivery));
    })();
  }

  /** Whether any queued event, permanently failed ones included, belongs to the delivery. */
  hasDeliveryEvents(delivery: WebhookDeliveryRef): boolean {
    return hasDeliveryRows(this.db, delivery);
  }

  private insertEvent(eventType: string, payload: unknown, delivery?: WebhookDeliveryRef): string {
    const id = this.generateId();
    const now = Date.now();
    const payloadStr = JSON.stringify(payload);

    this.db.run(
      `INSERT INTO webhook_events
         (id, event_type, payload, status, created_at, updated_at, attempts, delivery_source, delivery_id)
       VALUES (?, ?, ?, 'pending', ?, ?, 0, ?, ?)`,
      [id, eventType, payloadStr, now, now, delivery?.source ?? null, delivery?.externalId ?? null],
    );

    if (this.verbose) {
      console.log(`[WebhookQueue] Enqueued event ${id} (${eventType})`);
    }

    return id;
  }

  /**
   * Mark an event as actively processing and increment attempt count.
   *
   * @param id - Event id
   */
  markProcessing(id: string): void {
    const now = Date.now();
    this.db.run(
      `UPDATE webhook_events
       SET status = 'processing', updated_at = ?, attempts = attempts + 1
       WHERE id = ?`,
      [now, id],
    );

    if (this.verbose) {
      console.log(`[WebhookQueue] Event ${id} marked as processing`);
    }
  }

  /**
   * Remove a successfully processed event from the queue.
   *
   * @param id - Event id
   */
  markCompleted(id: string): void {
    this.db.run(`DELETE FROM webhook_events WHERE id = ?`, [id]);

    if (this.verbose) {
      console.log(`[WebhookQueue] Event ${id} completed and removed`);
    }
  }

  /**
   * Revert an event to `pending` without counting a failed attempt.
   *
   * Used when processing is deferred by a global condition (e.g. an agent
   * usage limit) rather than a real task failure — the run that just happened
   * should not count toward the retry limit.
   *
   * @param id - Event id
   */
  requeuePending(id: string): void {
    this.db.run(
      `UPDATE webhook_events
       SET status = 'pending', updated_at = ?, attempts = MAX(0, attempts - 1)
       WHERE id = ?`,
      [Date.now(), id],
    );
  }

  /**
   * Record a processing failure; requeue or mark permanently failed.
   *
   * @param id - Event id
   * @param error - Error message to persist
   */
  markFailed(id: string, error: string): void {
    const now = Date.now();
    const event = this.getEvent(id);

    if (!event) {
      return;
    }

    // Check if we should retry or mark as permanently failed
    if (event.attempts >= this.maxRetries) {
      this.db.run(
        `UPDATE webhook_events
         SET status = 'failed', updated_at = ?, last_error = ?
         WHERE id = ?`,
        [now, error, id],
      );

      if (this.verbose) {
        console.log(
          `[WebhookQueue] Event ${id} permanently failed after ${event.attempts} attempts`,
        );
      }
    } else {
      // Reset to pending for retry
      this.db.run(
        `UPDATE webhook_events
         SET status = 'pending', updated_at = ?, last_error = ?
         WHERE id = ?`,
        [now, error, id],
      );

      if (this.verbose) {
        console.log(
          `[WebhookQueue] Event ${id} marked for retry (attempt ${event.attempts}/${this.maxRetries})`,
        );
      }
    }
  }

  /**
   * Load a single queued event by id.
   *
   * @param id - Event id
   */
  getEvent(id: string): WebhookEvent | null {
    return readWebhookEvent(this.db, id);
  }

  /**
   * Return pending and in-flight events ordered by creation time for recovery.
   * A malformed row is left in the database for inspection, but cannot prevent
   * healthy events from being recovered when the server starts.
   */
  getPendingEvents(): WebhookEvent[] {
    return readRecoverableEvents(this.db);
  }

  /** Return permanently failed events for inspection or manual retry. */
  getFailedEvents(): WebhookEvent[] {
    return readFailedEvents(this.db);
  }

  /**
   * Reset a failed event back to `pending` with zero attempts.
   *
   * @param id - Event id
   */
  resetEvent(id: string): void {
    const now = Date.now();
    this.db.run(
      `UPDATE webhook_events
       SET status = 'pending', updated_at = ?, attempts = 0, last_error = NULL
       WHERE id = ?`,
      [now, id],
    );

    if (this.verbose) {
      console.log(`[WebhookQueue] Event ${id} reset to pending`);
    }
  }

  /** Return counts of events grouped by status. */
  getStats(): WebhookQueueStats {
    return countWebhookEvents(this.db);
  }

  /**
   * Delete old permanently failed events.
   *
   * @param maxAgeMs - Maximum age before deletion (default 7 days)
   * @returns Number of rows deleted
   */
  cleanup(maxAgeMs = 7 * 24 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
    const result = this.db.run(
      `DELETE FROM webhook_events WHERE status = 'failed' AND updated_at < ?`,
      [cutoff],
    );

    if (this.verbose && result.changes > 0) {
      console.log(`[WebhookQueue] Cleaned up ${result.changes} old failed events`);
    }

    return result.changes;
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close();
  }
}

/**
 * Read relay delivery counts without creating or mutating the database.
 *
 * The dashboard's run history and its durable queue can live in different
 * files (standalone `devintern dashboard` with a workspace), so callers pass
 * the queue DB path explicitly. A missing file, missing table (older DB), or
 * transient read failure degrades to zeros.
 *
 * @param dbPath - Database holding `webhook_events`
 */
export function readRelayQueueStats(dbPath: string): WebhookQueueStats {
  if (!existsSync(dbPath)) {
    return { pending: 0, processing: 0, failed: 0 };
  }
  let queue: WebhookQueue | null = null;
  try {
    queue = new WebhookQueue({ dbPath, readonly: true });
    return queue.getStats();
  } catch {
    return { pending: 0, processing: 0, failed: 0 };
  } finally {
    queue?.close();
  }
}
