/**
 * The host thread (T3 Code) an orchestrator plan reports back to, and the
 * durable outbox of the messages owed to it (`plan_thread_reports` in
 * `queue.db`).
 *
 * The thread is stored on the `plans` row. One outbox row exists per plan
 * event (`end`, `question:<id>`, or `blocked:<digest>`), so later supervisor
 * passes and worker restarts that see the same event again add nothing.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { decodeTaskThreadTarget } from "../notifications/task-thread-target";
import type { TaskThreadHost, TaskThreadTarget } from "../notifications/task-thread-target";
import { addColumn } from "./plan-supervision";

/** What a proposer said about reporting back: a thread to use, or an opt-out. */
export interface PlanThreadChoice {
  target?: TaskThreadTarget;
  /** The proposer opted out; a later `enqueue_plan` must not add a thread. */
  optOut?: boolean;
}

/** Create the plan's thread columns and the outbox (idempotent; needs `plans`). */
export function initPlanThreadSchema(db: Database): void {
  for (const column of [
    "thread_host TEXT",
    "thread_id TEXT",
    "thread_cli_path TEXT",
    "thread_home TEXT",
    "thread_opt_out INTEGER NOT NULL DEFAULT 0",
  ]) {
    addColumn(db, "plans", column);
  }
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_thread_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      question_id INTEGER,
      detail TEXT,
      target_host TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_cli_path TEXT,
      target_home TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      sent_at INTEGER,
      UNIQUE (plan_id, event_key)
    )
  `);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_plan_thread_reports_due
     ON plan_thread_reports(status, next_attempt_at)`,
  );
}

/** Store what the proposer chose on a freshly inserted plan. */
export function setProposerThread(db: Database, planId: string, choice: PlanThreadChoice): void {
  const { target } = choice;
  if (!target && !choice.optOut) return;
  db.run(
    `UPDATE plans
     SET thread_host = ?, thread_id = ?, thread_cli_path = ?, thread_home = ?, thread_opt_out = ?
     WHERE id = ?`,
    [
      target?.host ?? null,
      target?.threadId ?? null,
      target?.cliPath ?? null,
      target?.home ?? null,
      choice.optOut ? 1 : 0,
      planId,
    ],
  );
}

/** Record the enqueuing caller's thread, only on a plan that has none and was not opted out. */
export function recordEnqueuerThread(db: Database, planId: string, target: TaskThreadTarget): void {
  db.run(
    `UPDATE plans
     SET thread_host = ?, thread_id = ?, thread_cli_path = ?, thread_home = ?
     WHERE id = ? AND thread_opt_out = 0 AND (thread_id IS NULL OR thread_id = '')`,
    [target.host, target.threadId, target.cliPath ?? null, target.home ?? null, planId],
  );
}

/** Stop reporting a plan: forget its thread, keep later enqueues from adding one, drop unsent messages. */
export function optOutPlanThread(db: Database, planId: string, now: number): void {
  db.run(
    `UPDATE plans
     SET thread_host = NULL, thread_id = NULL, thread_cli_path = NULL, thread_home = NULL,
         thread_opt_out = 1
     WHERE id = ?`,
    [planId],
  );
  db.run(
    `UPDATE plan_thread_reports SET status = 'dropped', next_attempt_at = NULL, updated_at = ?
     WHERE plan_id = ? AND status = 'pending'`,
    [now, planId],
  );
}

/** The thread a plan reports back to, if it has one. */
export function planThreadTarget(db: Database, planId: string): TaskThreadTarget | undefined {
  const row = db
    .query("SELECT thread_host, thread_id, thread_cli_path, thread_home FROM plans WHERE id = ?")
    .get(planId) as {
    thread_host: string | null;
    thread_id: string | null;
    thread_cli_path: string | null;
    thread_home: string | null;
  } | null;
  if (!row) return undefined;
  return decodeTaskThreadTarget({
    host: row.thread_host,
    threadId: row.thread_id,
    cliPath: row.thread_cli_path,
    home: row.thread_home,
  });
}

/** A plan event the thread may be told about. */
export type PlanThreadEvent =
  | { kind: "end" }
  | { kind: "question"; questionId: number }
  | { kind: "blocked"; reason: string };

function eventKey(event: PlanThreadEvent): string {
  switch (event.kind) {
    case "end":
      return "end";
    case "question":
      return `question:${event.questionId}`;
    case "blocked":
      return `blocked:${createHash("sha256").update(event.reason).digest("hex").slice(0, 16)}`;
  }
}

/**
 * Owe the plan's thread one message about `event`. A plan without a thread,
 * and an event that already has its row, add nothing.
 */
export function queuePlanThreadReport(
  db: Database,
  planId: string,
  event: PlanThreadEvent,
  now: number,
): void {
  const target = planThreadTarget(db, planId);
  if (!target) return;
  db.run(
    `INSERT OR IGNORE INTO plan_thread_reports
       (plan_id, event_key, kind, question_id, detail, target_host, target_thread_id,
        target_cli_path, target_home, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      planId,
      eventKey(event),
      event.kind,
      event.kind === "question" ? event.questionId : null,
      event.kind === "blocked" ? event.reason : null,
      target.host,
      target.threadId,
      target.cliPath ?? null,
      target.home ?? null,
      now,
      now,
    ],
  );
}

/** Delivery state of one message (`dropped`: it stopped being true before it was sent). */
export type PlanThreadReportStatus = "pending" | "sending" | "sent" | "gave_up" | "dropped";

/** One outbox row. */
export interface PlanThreadReport {
  id: number;
  planId: string;
  kind: PlanThreadEvent["kind"];
  questionId?: number;
  /** Why the plan is blocked, for a `blocked` message. */
  detail?: string;
  host: TaskThreadHost;
  threadId: string;
  cliPath?: string;
  home?: string;
  status: PlanThreadReportStatus;
  attempts: number;
  lastError?: string;
}

interface ReportRow {
  id: number;
  plan_id: string;
  kind: string;
  question_id: number | null;
  detail: string | null;
  target_host: string;
  target_thread_id: string;
  target_cli_path: string | null;
  target_home: string | null;
  status: string;
  attempts: number;
  last_error: string | null;
}

function rowToReport(row: ReportRow): PlanThreadReport {
  return {
    id: row.id,
    planId: row.plan_id,
    kind: row.kind as PlanThreadEvent["kind"],
    questionId: row.question_id ?? undefined,
    detail: row.detail ?? undefined,
    host: row.target_host as TaskThreadHost,
    threadId: row.target_thread_id,
    cliPath: row.target_cli_path ?? undefined,
    home: row.target_home ?? undefined,
    status: row.status as PlanThreadReportStatus,
    attempts: row.attempts,
    lastError: row.last_error ?? undefined,
  };
}

/** SQL access for the plan message outbox on a caller-owned connection. */
export class PlanThreadReportStore {
  constructor(private readonly db: Database) {}

  list(planId: string): PlanThreadReport[] {
    const rows = this.db
      .query("SELECT * FROM plan_thread_reports WHERE plan_id = ? ORDER BY id")
      .all(planId) as ReportRow[];
    return rows.map(rowToReport);
  }

  /** Pending messages whose retry time has arrived, oldest first. */
  listDuePending(now: number, limit = 100): PlanThreadReport[] {
    const rows = this.db
      .query(
        `SELECT * FROM plan_thread_reports
         WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY COALESCE(next_attempt_at, 0) ASC, id ASC
         LIMIT ?`,
      )
      .all(now, limit) as ReportRow[];
    return rows.map(rowToReport);
  }

  /** Count one delivery attempt before calling the host CLI. */
  beginAttempt(report: PlanThreadReport, now: number): PlanThreadReport | null {
    const row = this.db
      .query(
        `UPDATE plan_thread_reports SET attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND status = 'pending' RETURNING *`,
      )
      .get(now, report.id) as ReportRow | null;
    return row ? rowToReport(row) : null;
  }

  /** Durable in-flight state, recorded before the host CLI send. */
  markSending(report: PlanThreadReport, now: number): PlanThreadReport | null {
    const row = this.db
      .query(
        `UPDATE plan_thread_reports SET status = 'sending', updated_at = ?
         WHERE id = ? AND status = 'pending' RETURNING *`,
      )
      .get(now, report.id) as ReportRow | null;
    return row ? rowToReport(row) : null;
  }

  /** Close messages a crashed worker left in flight: they may have been delivered. */
  recoverInterruptedSending(now: number, error: string): PlanThreadReport[] {
    const rows = this.db
      .query(
        `UPDATE plan_thread_reports
         SET status = 'gave_up', next_attempt_at = NULL, last_error = ?, updated_at = ?
         WHERE status = 'sending' RETURNING *`,
      )
      .all(error, now) as ReportRow[];
    return rows.map(rowToReport);
  }

  private settle(
    report: PlanThreadReport,
    now: number,
    status: PlanThreadReportStatus,
    fields: { nextAttemptAt?: number; error?: string },
  ): boolean {
    const result = this.db.run(
      `UPDATE plan_thread_reports
       SET status = ?, next_attempt_at = ?, last_error = ?, updated_at = ?,
           sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END
       WHERE id = ? AND status IN ('pending', 'sending')`,
      [status, fields.nextAttemptAt ?? null, fields.error ?? null, now, status, now, report.id],
    );
    return Number(result.changes ?? 0) > 0;
  }

  markSent(report: PlanThreadReport, now: number): boolean {
    return this.settle(report, now, "sent", {});
  }

  markRetry(report: PlanThreadReport, now: number, nextAttemptAt: number, error: string): boolean {
    return this.settle(report, now, "pending", { nextAttemptAt, error });
  }

  markGaveUp(report: PlanThreadReport, now: number, error: string): boolean {
    return this.settle(report, now, "gave_up", { error });
  }

  markDropped(report: PlanThreadReport, now: number): boolean {
    return this.settle(report, now, "dropped", {});
  }

  /**
   * Drop finished rows older than the retention cutoff once their plan is
   * gone. While the plan exists, its rows are what stops a repeated message.
   */
  prune(now: number, olderThanMs: number): number {
    const result = this.db.run(
      `DELETE FROM plan_thread_reports
       WHERE status IN ('sent', 'gave_up', 'dropped') AND updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM plans p WHERE p.id = plan_thread_reports.plan_id)`,
      [now - olderThanMs],
    );
    return Number(result.changes ?? 0);
  }
}
