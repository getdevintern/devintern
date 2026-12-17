/**
 * Durable outbox for reporting settled ad-hoc task results back to the host
 * thread that delegated them (`injected_task_thread_reports` in `queue.db`).
 *
 * One row exists per task settlement, keyed by the task id and its claim
 * window. A row records the captured target, the redacted message built at
 * settlement time, and delivery state (`pending` / `sent` / `gave_up`), so a
 * worker restart never sends a delivered result twice and resumes bounded
 * retries that were pending.
 */

import type { Database } from "bun:sqlite";

import { randomUUID } from "node:crypto";

import { rowToInjectedTask } from "./injected-task-row";
import type { InjectedTask, InjectedTaskRow } from "./injected-task-row";
import type { TaskThreadHost, TaskThreadTarget } from "../notifications/task-thread-target";

/** Delivery state of one settlement's report (`sending` is an in-flight CLI send). */
export type TaskThreadReportStatus = "pending" | "sending" | "sent" | "gave_up";

/** One durable report row. */
export interface TaskThreadReport {
  taskId: number;
  taskKey: string;
  settlementStartedAt: number;
  settlementFinishedAt: number;
  host: TaskThreadHost;
  threadId: string;
  cliPath?: string;
  home?: string;
  message: string;
  status: TaskThreadReportStatus;
  /** Unique per settlement row; stale delivery callbacks must not update a newer one. */
  settlementToken: string;
  attempts: number;
  nextAttemptAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
}

/** Inputs of {@link TaskThreadReportStore.ensureReport}. */
export interface EnsureTaskThreadReportInput {
  taskId: number;
  taskKey: string;
  startedAt: number;
  finishedAt: number;
  target: TaskThreadTarget;
  message: string;
  now: number;
}

interface ReportRow {
  task_id: number;
  task_key: string;
  settlement_started_at: number;
  settlement_finished_at: number;
  target_host: string;
  target_thread_id: string;
  target_cli_path: string | null;
  target_home: string | null;
  message: string;
  status: string;
  settlement_token: string;
  attempts: number;
  next_attempt_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
}

/** Create the thread-report table and its due index (idempotent). */
export function initTaskThreadReportSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS injected_task_thread_reports (
      task_id INTEGER PRIMARY KEY,
      task_key TEXT NOT NULL,
      settlement_started_at INTEGER NOT NULL,
      settlement_finished_at INTEGER NOT NULL,
      target_host TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_cli_path TEXT,
      target_home TEXT,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      settlement_token TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      sent_at INTEGER
    )
  `);
  const columns = db.query("PRAGMA table_info(injected_task_thread_reports)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "settlement_token")) {
    try {
      db.run(
        "ALTER TABLE injected_task_thread_reports ADD COLUMN settlement_token TEXT NOT NULL DEFAULT ''",
      );
    } catch (error) {
      if (!/duplicate column name/i.test((error as Error).message)) throw error;
    }
  }
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_injected_task_thread_reports_due
     ON injected_task_thread_reports(status, next_attempt_at)`,
  );
}

/**
 * SQL condition that leaves out tasks of an orchestrator plan (the supervisor's
 * additions included): their thread hears about the plan, not about each task.
 */
function notAPlanTask(db: Database, taskKeyColumn: string): string {
  const hasPlans = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'plan_tasks'")
    .get();
  if (!hasPlans) return "";
  return `AND NOT EXISTS (SELECT 1 FROM plan_tasks pt WHERE pt.task_key = ${taskKeyColumn})`;
}

function defined<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

function statusOf(value: string): TaskThreadReportStatus {
  return value === "sending" || value === "sent" || value === "gave_up" ? value : "pending";
}

function rowToReport(raw: ReportRow): TaskThreadReport {
  return {
    taskId: raw.task_id,
    taskKey: raw.task_key,
    settlementStartedAt: raw.settlement_started_at,
    settlementFinishedAt: raw.settlement_finished_at,
    host: raw.target_host as TaskThreadHost,
    threadId: raw.target_thread_id,
    cliPath: defined(raw.target_cli_path),
    home: defined(raw.target_home),
    message: raw.message,
    status: statusOf(raw.status),
    settlementToken: raw.settlement_token,
    attempts: raw.attempts,
    nextAttemptAt: defined(raw.next_attempt_at),
    lastError: defined(raw.last_error),
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    sentAt: defined(raw.sent_at),
  };
}

/** SQL access for the thread-report outbox on a caller-owned connection. */
export class TaskThreadReportStore {
  constructor(private readonly db: Database) {}

  /** Settled `done`/`failed` tasks with a captured thread and no report for this settlement yet. */
  listUnreportedSettled(limit = 100): InjectedTask[] {
    const rows = this.db
      .query(
        `SELECT t.* FROM injected_tasks t
         LEFT JOIN injected_task_thread_reports r ON r.task_id = t.id
         WHERE t.status IN ('done', 'failed')
           AND t.thread_id IS NOT NULL AND t.thread_id != ''
           ${notAPlanTask(this.db, "t.task_key")}
           AND (
             r.task_id IS NULL
             OR r.settlement_started_at != COALESCE(t.started_at, 0)
             OR r.settlement_finished_at != COALESCE(t.finished_at, 0)
           )
         ORDER BY COALESCE(t.finished_at, t.created_at) ASC, t.id ASC
         LIMIT ?`,
      )
      .all(limit) as InjectedTaskRow[];
    return rows.map(rowToInjectedTask);
  }

  get(taskId: number): TaskThreadReport | null {
    const raw = this.db
      .query("SELECT * FROM injected_task_thread_reports WHERE task_id = ?")
      .get(taskId) as ReportRow | null;
    return raw ? rowToReport(raw) : null;
  }

  /**
   * Insert a settlement's report, replacing any older settlement of the same
   * task, but only while the task still matches that settlement and captured
   * thread target. A resume or opt-out committed after discovery (while the
   * caller built the message) wins: no stale report is created.
   *
   * @returns The stored report, or null when the task moved on
   */
  ensureReport(input: EnsureTaskThreadReportInput): TaskThreadReport | null {
    return this.db
      .transaction(() => {
        const eligible = this.db
          .query(
            `SELECT 1 AS one FROM injected_tasks
             WHERE id = ?
               AND status IN ('done', 'failed')
               AND COALESCE(started_at, 0) = ?
               AND COALESCE(finished_at, 0) = ?
               AND thread_host = ?
               AND thread_id = ?
               AND COALESCE(thread_cli_path, '') = ?
               AND COALESCE(thread_home, '') = ?
               ${notAPlanTask(this.db, "injected_tasks.task_key")}`,
          )
          .get(
            input.taskId,
            input.startedAt,
            input.finishedAt,
            input.target.host,
            input.target.threadId,
            input.target.cliPath ?? "",
            input.target.home ?? "",
          ) as { one: number } | null;
        if (!eligible) return null;
        const existing = this.get(input.taskId);
        if (
          existing &&
          existing.settlementStartedAt === input.startedAt &&
          existing.settlementFinishedAt === input.finishedAt
        ) {
          return existing;
        }
        this.db
          .query(
            `INSERT INTO injected_task_thread_reports
               (task_id, task_key, settlement_started_at, settlement_finished_at, target_host,
                target_thread_id, target_cli_path, target_home, message, status, settlement_token,
                attempts, next_attempt_at, last_error, created_at, updated_at, sent_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, NULL, NULL, ?, ?, NULL)
             ON CONFLICT(task_id) DO UPDATE SET
               task_key = excluded.task_key,
               settlement_started_at = excluded.settlement_started_at,
               settlement_finished_at = excluded.settlement_finished_at,
               target_host = excluded.target_host,
               target_thread_id = excluded.target_thread_id,
               target_cli_path = excluded.target_cli_path,
               target_home = excluded.target_home,
               message = excluded.message,
               status = 'pending',
               settlement_token = excluded.settlement_token,
               attempts = 0,
               next_attempt_at = NULL,
               last_error = NULL,
               created_at = excluded.created_at,
               updated_at = excluded.updated_at,
               sent_at = NULL`,
          )
          .run(
            input.taskId,
            input.taskKey,
            input.startedAt,
            input.finishedAt,
            input.target.host,
            input.target.threadId,
            input.target.cliPath ?? null,
            input.target.home ?? null,
            input.message,
            randomUUID(),
            input.now,
            input.now,
          );
        return this.get(input.taskId)!;
      })
      .immediate();
  }

  /** Pending reports whose retry time has arrived, oldest due first. */
  listDuePending(now: number, limit = 100): TaskThreadReport[] {
    const rows = this.db
      .query(
        `SELECT * FROM injected_task_thread_reports
         WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY COALESCE(next_attempt_at, 0) ASC, task_id ASC
         LIMIT ?`,
      )
      .all(now, limit) as ReportRow[];
    return rows.map(rowToReport);
  }

  /** Count one delivery attempt before calling the host CLI. */
  beginAttempt(report: TaskThreadReport, now: number): TaskThreadReport | null {
    const raw = this.db
      .query(
        `UPDATE injected_task_thread_reports
         SET attempts = attempts + 1, updated_at = ?
         WHERE task_id = ? AND status = 'pending' AND settlement_token = ?
         RETURNING *`,
      )
      .get(now, report.taskId, report.settlementToken) as ReportRow | null;
    return raw ? rowToReport(raw) : null;
  }

  /**
   * Record a durable in-flight state before invoking the host CLI send.
   *
   * A process that dies after the CLI accepted the message but before
   * {@link markSent} commits leaves the row here; restart recovery consumes it
   * without resending, so one settlement is sent at most once.
   */
  markSending(report: TaskThreadReport, now: number): TaskThreadReport | null {
    const raw = this.db
      .query(
        `UPDATE injected_task_thread_reports
         SET status = 'sending', updated_at = ?
         WHERE task_id = ? AND status = 'pending' AND settlement_token = ?
         RETURNING *`,
      )
      .get(now, report.taskId, report.settlementToken) as ReportRow | null;
    return raw ? rowToReport(raw) : null;
  }

  /**
   * Consume every in-flight report left behind by a crashed delivery process.
   * Its send may already have succeeded, so it is closed without retrying.
   */
  recoverInterruptedSending(now: number, error: string): TaskThreadReport[] {
    const rows = this.db
      .query(
        `UPDATE injected_task_thread_reports
         SET status = 'gave_up', next_attempt_at = NULL, last_error = ?, updated_at = ?
         WHERE status = 'sending'
         RETURNING *`,
      )
      .all(error, now) as ReportRow[];
    return rows.map(rowToReport);
  }

  /** Mark this settlement's report sent; false when the row was replaced or removed. */
  markSent(report: TaskThreadReport, now: number): boolean {
    const result = this.db.run(
      `UPDATE injected_task_thread_reports
       SET status = 'sent', sent_at = ?, next_attempt_at = NULL, last_error = NULL, updated_at = ?
       WHERE task_id = ? AND settlement_token = ? AND status IN ('pending', 'sending')`,
      [now, now, report.taskId, report.settlementToken],
    );
    return Number(result.changes ?? 0) > 0;
  }

  markRetry(report: TaskThreadReport, now: number, nextAttemptAt: number, error: string): boolean {
    const result = this.db.run(
      `UPDATE injected_task_thread_reports
       SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ?
       WHERE task_id = ? AND settlement_token = ? AND status IN ('pending', 'sending')`,
      [nextAttemptAt, error, now, report.taskId, report.settlementToken],
    );
    return Number(result.changes ?? 0) > 0;
  }

  markGaveUp(report: TaskThreadReport, now: number, error: string): boolean {
    const result = this.db.run(
      `UPDATE injected_task_thread_reports
       SET status = 'gave_up', next_attempt_at = NULL, last_error = ?, updated_at = ?
       WHERE task_id = ? AND settlement_token = ? AND status IN ('pending', 'sending')`,
      [error, now, report.taskId, report.settlementToken],
    );
    return Number(result.changes ?? 0) > 0;
  }

  /**
   * Drop finished report rows older than the retention cutoff once the task
   * row they guard is gone. A retained settled task still needs its report row
   * as the "already handled this settlement" marker, or discovery would treat
   * it as unreported and send the result again.
   */
  prune(now: number, olderThanMs: number): number {
    const cutoff = now - olderThanMs;
    const result = this.db.run(
      `DELETE FROM injected_task_thread_reports
       WHERE status IN ('sent', 'gave_up') AND updated_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM injected_tasks t WHERE t.id = injected_task_thread_reports.task_id
         )`,
      [cutoff],
    );
    return Number(result.changes ?? 0);
  }
}
