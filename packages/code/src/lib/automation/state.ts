import { Database } from "bun:sqlite";

import type { AutomationConfig } from "./config";
import type {
  SourceFetchStatus,
  SourceStatusInput,
  SourceStatusRecord,
} from "../acquirers/source-fetch";
import { notifySourceHealth } from "../notifications/event-rules";
import { configureSqliteConnection } from "../state/sqlite";
import { prepareQueueDbDirectory } from "../state/webhook-queue";

export interface AutomationScheduleState {
  automationId: string;
  lastScheduledAt?: number;
  nextDueAt: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  heartbeatAt?: number;
  /**
   * Latest usage-limit deferral not yet followed by a started run: when the
   * harness limit resets (epoch ms) and which harness hit it, when known.
   */
  deferredUntil?: number;
  deferredHarness?: string;
  /** `nextDueAt` is a queued usage-limit catch-up, not a scheduled occurrence. */
  catchUpPending: boolean;
  /** The schedule the cursor was computed from (`cron:…` or `interval:…`). */
  scheduleSpec: string;
}

/** A usage-limit deferral recorded on a schedule row. */
export interface AutomationDeferral {
  untilMs: number;
  harness?: string;
  /** Set when the provider refused the network, not a usage limit. Not persisted. */
  networkBlock?: boolean;
}

/** Durable schedule cursors and overlap leases stored beside the worker queue. */
export class AutomationStateStore {
  private db: Database;

  constructor(dbPath: string) {
    prepareQueueDbDirectory(dbPath);
    this.db = new Database(dbPath);
    configureSqliteConnection(this.db);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS automation_schedules (
        automation_id TEXT PRIMARY KEY,
        schedule_spec TEXT NOT NULL,
        last_scheduled_at INTEGER,
        next_due_at INTEGER NOT NULL,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        heartbeat_at INTEGER
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS source_status (
        provider TEXT NOT NULL,
        source_id TEXT NOT NULL,
        status TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        last_success_at INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        unreadable_streak INTEGER NOT NULL DEFAULT 0,
        message TEXT,
        retry_after_at INTEGER,
        PRIMARY KEY (provider, source_id)
      )
    `);
    // Additive migration: existing databases predate usage-limit deferrals.
    const scheduleColumns = this.db
      .query("PRAGMA table_info(automation_schedules)")
      .all() as Array<{ name: string }>;
    if (!scheduleColumns.some((column) => column.name === "deferred_until")) {
      this.db.run("ALTER TABLE automation_schedules ADD COLUMN deferred_until INTEGER");
    }
    if (!scheduleColumns.some((column) => column.name === "deferred_harness")) {
      this.db.run("ALTER TABLE automation_schedules ADD COLUMN deferred_harness TEXT");
    }
    // Set only while next_due_at points at a queued usage-limit catch-up
    // (moved earlier than the scheduled occurrence), not on every deferral.
    if (!scheduleColumns.some((column) => column.name === "catch_up_pending")) {
      this.db.run(
        "ALTER TABLE automation_schedules ADD COLUMN catch_up_pending INTEGER NOT NULL DEFAULT 0",
      );
    }
    // Read by the workspace advisor (`lib/advisor/`): how long this schedule has
    // been known, and when an occurrence last started (a sweep with nothing to
    // estimate records no run).
    for (const column of ["registered_at", "last_started_at"]) {
      if (!scheduleColumns.some((existing) => existing.name === column)) {
        this.db.run(`ALTER TABLE automation_schedules ADD COLUMN ${column} INTEGER`);
      }
    }
    // Additive migration: existing databases predate the unreadable-only streak.
    const columns = this.db.query("PRAGMA table_info(source_status)").all() as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === "unreadable_streak")) {
      this.db.run(
        "ALTER TABLE source_status ADD COLUMN unreadable_streak INTEGER NOT NULL DEFAULT 0",
      );
    }
  }

  /** Create schedule state once; restarts retain the prior interval anchor. */
  register(
    automation: AutomationConfig,
    nextDueAt: number,
    stateId = automation.id,
    now = Date.now(),
  ): void {
    const spec = automation.cron ? `cron:${automation.cron}` : `interval:${automation.interval}`;
    const existing = this.db
      .query("SELECT schedule_spec FROM automation_schedules WHERE automation_id = ?")
      .get(stateId) as { schedule_spec: string } | null;
    if (!existing) {
      this.db.run(
        `INSERT INTO automation_schedules (automation_id, schedule_spec, next_due_at, registered_at)
         VALUES (?, ?, ?, ?)`,
        [stateId, spec, nextDueAt, now],
      );
    } else if (existing.schedule_spec !== spec) {
      this.db.run(
        `UPDATE automation_schedules SET schedule_spec = ?, next_due_at = ?,
         last_scheduled_at = NULL, catch_up_pending = 0, registered_at = ?
         WHERE automation_id = ?`,
        [spec, nextDueAt, now, stateId],
      );
    } else {
      // A row from before the column: its last occurrence proves it existed then.
      this.db.run(
        `UPDATE automation_schedules SET registered_at = COALESCE(last_scheduled_at, ?)
         WHERE automation_id = ? AND registered_at IS NULL`,
        [now, stateId],
      );
    }
  }

  /** Note that an occurrence (scheduled or manual) started. Best-effort: never throws. */
  markStarted(automationId: string, now: number): void {
    try {
      this.db.run("UPDATE automation_schedules SET last_started_at = ? WHERE automation_id = ?", [
        now,
        automationId,
      ]);
    } catch (error) {
      console.warn(`⚠️  Could not record a schedule start: ${(error as Error).message}`);
    }
  }

  /**
   * Remove schedule state for an automation retired by a live config reload
   * (removed from the config entirely). Rows for entries still present in
   * the config — even disabled — are kept so re-enabling retains the
   * interval anchor.
   */
  unregister(automationId: string): void {
    this.db.run("DELETE FROM automation_schedules WHERE automation_id = ?", [automationId]);
  }

  get(automationId: string): AutomationScheduleState | null {
    const row = this.db
      .query("SELECT * FROM automation_schedules WHERE automation_id = ?")
      .get(automationId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      automationId: row.automation_id as string,
      lastScheduledAt: (row.last_scheduled_at as number | null) ?? undefined,
      nextDueAt: row.next_due_at as number,
      leaseOwner: (row.lease_owner as string | null) ?? undefined,
      leaseExpiresAt: (row.lease_expires_at as number | null) ?? undefined,
      heartbeatAt: (row.heartbeat_at as number | null) ?? undefined,
      deferredUntil: (row.deferred_until as number | null) ?? undefined,
      deferredHarness: (row.deferred_harness as string | null) ?? undefined,
      catchUpPending: row.catch_up_pending === 1,
      scheduleSpec: row.schedule_spec as string,
    };
  }

  /** Atomically claim one due occurrence and advance its cursor before execution. */
  claim(
    automationId: string,
    owner: string,
    now: number,
    nextDueAt: number,
    leaseMs: number,
  ): boolean {
    const result = this.db.run(
      `UPDATE automation_schedules
       SET last_scheduled_at = next_due_at, next_due_at = ?, lease_owner = ?,
           lease_expires_at = ?, heartbeat_at = ?, deferred_until = NULL,
           deferred_harness = NULL, catch_up_pending = 0
       WHERE automation_id = ? AND next_due_at <= ?
         AND (lease_owner IS NULL OR lease_expires_at <= ?)`,
      [nextDueAt, owner, now + leaseMs, now, automationId, now, now],
    );
    return result.changes === 1;
  }

  /**
   * Undo {@link claim} for an occurrence that never started: the row becomes
   * due again exactly as `before` (read just before the claim) had it, and the
   * lease is given back in the same statement, so another worker sees either
   * the held claim or the restored occurrence. No-op when `owner` no longer
   * holds the lease or the schedule changed since.
   */
  unclaim(owner: string, before: AutomationScheduleState): boolean {
    const result = this.db.run(
      `UPDATE automation_schedules
       SET last_scheduled_at = ?, next_due_at = ?, deferred_until = ?, deferred_harness = ?,
           catch_up_pending = ?, lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
       WHERE automation_id = ? AND lease_owner = ? AND schedule_spec = ?`,
      [
        before.lastScheduledAt ?? null,
        before.nextDueAt,
        before.deferredUntil ?? null,
        before.deferredHarness ?? null,
        before.catchUpPending ? 1 : 0,
        before.automationId,
        owner,
        before.scheduleSpec,
      ],
    );
    return result.changes === 1;
  }

  /**
   * {@link unclaim}, or give back only the lease when it does not apply: a
   * reschedule since the claim owns the cursor, but nothing is running.
   *
   * @returns Whether the occurrence was restored
   */
  unclaimOrRelease(owner: string, before: AutomationScheduleState): boolean {
    if (this.unclaim(owner, before)) return true;
    this.release(before.automationId, owner);
    return false;
  }

  /**
   * Give back a claimed occurrence whose run could not start and queue one
   * catch-up at `retryAt` (earlier than the cursor the claim set). The lease
   * is released in the same statement. No-op when `owner` no longer holds the
   * lease or the schedule changed since.
   *
   * @returns Whether the catch-up was queued
   */
  queueStartRetry(owner: string, before: AutomationScheduleState, retryAt: number): boolean {
    const result = this.db.run(
      `UPDATE automation_schedules
       SET next_due_at = ?, catch_up_pending = 1,
           lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
       WHERE automation_id = ? AND lease_owner = ? AND schedule_spec = ? AND next_due_at > ?`,
      [retryAt, before.automationId, owner, before.scheduleSpec, retryAt],
    );
    return result.changes === 1;
  }

  /**
   * Skip a due occurrence without running it (no lease taken), advancing the
   * cursor. Used when no agent harness can start a run right now; `deferral`
   * records the usage limit that blocked it so the dashboard can show it.
   * `catchUp` marks `nextDueAt` as a queued catch-up rather than the next
   * scheduled occurrence; the cursor is replaced either way, so the flag is too.
   */
  skipDue(
    automationId: string,
    now: number,
    nextDueAt: number,
    deferral?: AutomationDeferral,
    catchUp = false,
  ): boolean {
    const result = this.db.run(
      `UPDATE automation_schedules SET last_scheduled_at = next_due_at, next_due_at = ?,
         deferred_until = COALESCE(?, deferred_until),
         deferred_harness = CASE WHEN ? IS NULL THEN deferred_harness ELSE ? END,
         catch_up_pending = ?
       WHERE automation_id = ? AND next_due_at <= ?`,
      [
        nextDueAt,
        deferral?.untilMs ?? null,
        deferral?.untilMs ?? null,
        deferral?.harness ?? null,
        catchUp ? 1 : 0,
        automationId,
        now,
      ],
    );
    return result.changes === 1;
  }

  /**
   * Record a run that ended deferred on a usage limit. With `catchUpAt`, the
   * next due time moves up to it when that is earlier than the current one,
   * so the missed occurrence runs once after the reset instead of waiting
   * for the next scheduled occurrence.
   *
   * @returns The resulting next due time, or null when the row is gone
   */
  recordDeferral(
    automationId: string,
    deferral: AutomationDeferral,
    catchUpAt?: number,
  ): number | null {
    // SQLite evaluates every SET expression against the pre-update row, so
    // catch_up_pending compares with the old next_due_at, like the CASE beside it.
    this.db.run(
      `UPDATE automation_schedules SET deferred_until = ?, deferred_harness = ?,
         catch_up_pending = CASE WHEN ? IS NOT NULL AND ? < next_due_at THEN 1
           ELSE catch_up_pending END,
         next_due_at = CASE WHEN ? IS NOT NULL AND ? < next_due_at THEN ? ELSE next_due_at END
       WHERE automation_id = ?`,
      [
        deferral.untilMs,
        deferral.harness ?? null,
        catchUpAt ?? null,
        catchUpAt ?? null,
        catchUpAt ?? null,
        catchUpAt ?? null,
        catchUpAt ?? null,
        automationId,
      ],
    );
    return this.get(automationId)?.nextDueAt ?? null;
  }

  /** Coalesce a due occurrence skipped because the previous run is still active. */
  skipOverlap(automationId: string, now: number, nextDueAt: number): boolean {
    const result = this.db.run(
      `UPDATE automation_schedules SET last_scheduled_at = next_due_at, next_due_at = ?,
         catch_up_pending = 0
       WHERE automation_id = ? AND next_due_at <= ?
         AND lease_owner IS NOT NULL AND lease_expires_at > ?`,
      [nextDueAt, automationId, now, now],
    );
    return result.changes === 1;
  }

  /**
   * Take the overlap lease for a manual ("Run now") run without touching the
   * schedule cursor: while held, `claim` and `skipOverlap` see the lease and
   * treat the manual run exactly like an active scheduled run.
   *
   * A pending usage-limit deferral is cleared. When a catch-up is queued
   * (`catch_up_pending`), the manual run stands in for it: `next_due_at` moves
   * out to `nextScheduledAt` (never earlier) so the catch-up does not run the
   * job a second time. Any other deferral leaves the cursor on the real
   * scheduled occurrence untouched.
   */
  acquireManual(
    automationId: string,
    owner: string,
    now: number,
    leaseMs: number,
    nextScheduledAt: number,
  ): boolean {
    const result = this.db.run(
      `UPDATE automation_schedules SET lease_owner = ?, lease_expires_at = ?, heartbeat_at = ?,
         next_due_at = CASE WHEN catch_up_pending = 1 THEN MAX(next_due_at, ?)
           ELSE next_due_at END,
         deferred_until = NULL, deferred_harness = NULL, catch_up_pending = 0
       WHERE automation_id = ? AND (lease_owner IS NULL OR lease_expires_at <= ?)`,
      [owner, now + leaseMs, now, nextScheduledAt, automationId, now],
    );
    return result.changes === 1;
  }

  heartbeat(automationId: string, owner: string, now: number, leaseMs: number): boolean {
    const result = this.db.run(
      `UPDATE automation_schedules SET heartbeat_at = ?, lease_expires_at = ?
       WHERE automation_id = ? AND lease_owner = ?`,
      [now, now + leaseMs, automationId, owner],
    );
    return result.changes === 1;
  }

  release(automationId: string, owner: string): void {
    this.db.run(
      `UPDATE automation_schedules SET lease_owner = NULL, lease_expires_at = NULL,
       heartbeat_at = NULL WHERE automation_id = ? AND lease_owner = ?`,
      [automationId, owner],
    );
  }

  /**
   * Record the outcome of one source read and persist it beside the schedules.
   *
   * Counters are derived here so they survive restarts: a failure increments
   * `consecutive_failures`, an `ok` read resets it and advances
   * `last_success_at`, and a rate-limited read stores the earliest retry time.
   * A source that was never read keeps its prior row untouched.
   */
  recordSourceStatus(status: SourceStatusInput): void {
    const previous = this.db
      .query(
        `SELECT status, consecutive_failures, unreadable_streak, last_success_at FROM source_status
         WHERE provider = ? AND source_id = ?`,
      )
      .get(status.provider, status.sourceId) as {
      status: string;
      consecutive_failures: number;
      unreadable_streak: number;
      last_success_at: number | null;
    } | null;
    const ok = status.status === "ok";
    const consecutiveFailures = ok ? 0 : (previous?.consecutive_failures ?? 0) + 1;
    // Only `unreadable` reads count toward the "cannot be read" threshold:
    // rate limits are expected, and a successful read starts over.
    const unreadableStreak =
      status.status === "unreadable" ? (previous?.unreadable_streak ?? 0) + 1 : 0;
    const lastSuccessAt = ok ? status.checkedAt : (previous?.last_success_at ?? null);
    const retryAfterAt =
      status.status === "rate-limited" && status.retryAfterMs !== undefined
        ? status.checkedAt + status.retryAfterMs
        : null;
    this.db.run(
      `INSERT INTO source_status
         (provider, source_id, status, checked_at, last_success_at,
          consecutive_failures, unreadable_streak, message, retry_after_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, source_id) DO UPDATE SET
         status = excluded.status,
         checked_at = excluded.checked_at,
         last_success_at = excluded.last_success_at,
         consecutive_failures = excluded.consecutive_failures,
         unreadable_streak = excluded.unreadable_streak,
         message = excluded.message,
         retry_after_at = excluded.retry_after_at`,
      [
        status.provider,
        status.sourceId,
        status.status,
        status.checkedAt,
        lastSuccessAt,
        consecutiveFailures,
        unreadableStreak,
        status.message ?? null,
        retryAfterAt,
      ],
    );
    notifySourceHealth(this.db, {
      provider: status.provider,
      sourceId: status.sourceId,
      status: status.status,
      consecutiveFailures,
      unreadableStreak,
      ...(status.message ? { message: status.message } : {}),
      ...(previous
        ? {
            previous: {
              status: previous.status,
              consecutiveFailures: previous.consecutive_failures,
              unreadableStreak: previous.unreadable_streak,
            },
          }
        : {}),
    });
  }

  getSourceStatus(provider: string, sourceId: string): SourceStatusRecord | null {
    const row = this.db
      .query("SELECT * FROM source_status WHERE provider = ? AND source_id = ?")
      .get(provider, sourceId) as Record<string, unknown> | null;
    return row ? mapSourceStatusRow(row) : null;
  }

  listSourceStatuses(): SourceStatusRecord[] {
    const rows = this.db
      .query("SELECT * FROM source_status ORDER BY provider, source_id")
      .all() as Record<string, unknown>[];
    return rows.map(mapSourceStatusRow);
  }

  close(): void {
    this.db.close();
  }
}

/** Map one `source_status` row to its typed record. */
function mapSourceStatusRow(row: Record<string, unknown>): SourceStatusRecord {
  return {
    sourceId: row.source_id as string,
    provider: row.provider as string,
    status: row.status as SourceFetchStatus,
    checkedAt: row.checked_at as number,
    lastSuccessAt: (row.last_success_at as number | null) ?? undefined,
    consecutiveFailures: row.consecutive_failures as number,
    message: (row.message as string | null) ?? undefined,
    retryAfterAt: (row.retry_after_at as number | null) ?? undefined,
  };
}
