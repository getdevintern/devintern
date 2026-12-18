/**
 * Delivers ad-hoc task results back to the host thread that delegated them.
 *
 * The worker scans settled `done`/`failed` tasks that carry a captured thread
 * target, builds one redacted message from the task's structured result, and
 * stores it in the durable report outbox (`task-thread-reports.ts`). A
 * background tick then sends due reports through the host adapter: T3 Code is
 * held while the thread is waiting on a question or its server is not
 * running, retried a bounded number of times with backoff, then given up with
 * a log line. A delivered report is marked `sent` and never sent again; a
 * resumed task that settles again gets a fresh settlement report.
 *
 * Everything here is isolated from the task pipeline: failures are logged and
 * persisted only, never thrown into a run or allowed to change its status or
 * result, and the tick is a timer rather than part of the worker loop.
 */

import { Database } from "bun:sqlite";

import { redactText } from "@devintern/utils";

import { configureSqliteConnection } from "../state/sqlite";
import {
  initTaskThreadReportSchema,
  TaskThreadReportStore,
  targetOfReport,
} from "../state/task-thread-reports";
import type { TaskThreadReport } from "../state/task-thread-reports";
import { readDelegatedTaskResult, taskResultOptions } from "../workspace/task-result";
import { sendT3Thread, showT3Thread, T3_CLI_TIMEOUT_MS } from "./t3-thread";
import type { T3ThreadCallOptions, T3ThreadSendResult, T3ThreadShowResult } from "./t3-thread";
import { buildTaskThreadReportMessage } from "./task-thread-message";
import { isValidTaskThreadId } from "./task-thread-target";
import type { TaskThreadHost, TaskThreadTarget } from "./task-thread-target";

/** Default number of total delivery attempts per settlement. */
export const TASK_THREAD_REPORT_MAX_ATTEMPTS = 5;
/** Default interval between reporter ticks. */
export const TASK_THREAD_REPORT_INTERVAL_MS = 2_000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const REPORT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ERROR_CHARS = 500;

const BACKOFFS_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000] as const;

/** Delay after the `attempt`th failed attempt (1-based), capped at 30 minutes. */
export function taskThreadReportBackoffMs(attempt: number): number {
  const index = Math.max(0, Math.min(BACKOFFS_MS.length - 1, attempt - 1));
  return BACKOFFS_MS[index]!;
}

export interface TaskThreadReporterLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface TaskThreadReporterOptions {
  workspaceDir: string;
  dbPath: string;
  now?: () => number;
  log?: TaskThreadReporterLogger;
  maxAttempts?: number;
  retryBackoffMs?: (attempt: number) => number;
  intervalMs?: number;
  cliTimeoutMs?: number;
  /** Base environment for host CLI calls (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Injectable host calls for focused tests; defaults to the T3 Code CLI. */
  showThread?: (
    target: TaskThreadTarget,
    options: T3ThreadCallOptions,
  ) => Promise<T3ThreadShowResult>;
  sendThread?: (
    target: TaskThreadTarget,
    message: string,
    options: T3ThreadCallOptions,
  ) => Promise<T3ThreadSendResult>;
}

/** What one tick did, for tests and logs. */
export interface TaskThreadTickSummary {
  discovered: number;
  sent: number;
  retried: number;
  gaveUp: number;
}

interface ThreadHostAdapter {
  show(target: TaskThreadTarget, options: T3ThreadCallOptions): Promise<T3ThreadShowResult>;
  send(
    target: TaskThreadTarget,
    message: string,
    options: T3ThreadCallOptions,
  ): Promise<T3ThreadSendResult>;
}

const consoleLogger: TaskThreadReporterLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
};

function emptySummary(): TaskThreadTickSummary {
  return { discovered: 0, sent: 0, retried: 0, gaveUp: 0 };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clipError(message: string): string {
  const redacted = redactText(message);
  return redacted.length > MAX_ERROR_CHARS
    ? `${redacted.slice(0, MAX_ERROR_CHARS - 1)}…`
    : redacted;
}

/** Scans settled tasks and sends their results to the delegating thread. */
export class TaskThreadReporter {
  private readonly db: Database;
  private readonly store: TaskThreadReportStore;
  private readonly now: () => number;
  private readonly log: TaskThreadReporterLogger;
  private readonly maxAttempts: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly intervalMs: number;
  private readonly cliTimeoutMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<TaskThreadTickSummary> | null = null;
  private closed = false;
  private dbClosed = false;
  private lastPruneAt = 0;

  constructor(private readonly options: TaskThreadReporterOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? consoleLogger;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? TASK_THREAD_REPORT_MAX_ATTEMPTS);
    this.backoffMs = options.retryBackoffMs ?? taskThreadReportBackoffMs;
    this.intervalMs = options.intervalMs ?? TASK_THREAD_REPORT_INTERVAL_MS;
    this.cliTimeoutMs = options.cliTimeoutMs ?? T3_CLI_TIMEOUT_MS;
    this.db = new Database(options.dbPath);
    configureSqliteConnection(this.db);
    initTaskThreadReportSchema(this.db);
    this.store = new TaskThreadReportStore(this.db);
  }

  /** Start the periodic delivery loop (also drains due reports immediately). */
  start(): void {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.log.warn(`⚠️  [thread-report] delivery tick failed: ${errorMessage(error)}`);
      });
    }, this.intervalMs);
    this.timer.unref?.();
    void this.tick().catch((error: unknown) => {
      this.log.warn(`⚠️  [thread-report] delivery tick failed: ${errorMessage(error)}`);
    });
  }

  /** Stop the loop and release the database once any in-flight tick finishes. */
  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.running) this.closeDb();
  }

  /** Run one discovery + delivery pass. Never throws. */
  async tick(): Promise<TaskThreadTickSummary> {
    if (this.closed) return emptySummary();
    if (this.running) return this.running;
    this.running = this.runTick()
      .catch((error: unknown) => {
        this.log.warn(`⚠️  [thread-report] delivery tick failed: ${errorMessage(error)}`);
        return emptySummary();
      })
      .finally(() => {
        this.running = null;
        if (this.closed) this.closeDb();
      });
    return this.running;
  }

  private closeDb(): void {
    if (this.dbClosed) return;
    this.dbClosed = true;
    this.db.close();
  }

  private adapterFor(host: TaskThreadHost): ThreadHostAdapter | undefined {
    if (host !== "t3") return undefined;
    return {
      show: this.options.showThread ?? showT3Thread,
      send: this.options.sendThread ?? sendT3Thread,
    };
  }

  private async runTick(): Promise<TaskThreadTickSummary> {
    const summary = emptySummary();
    this.recoverInterruptedSending(summary);
    this.discover(summary);
    await this.deliverDue(summary);
    this.maybePrune();
    return summary;
  }

  /**
   * Close reports left in-flight by a crashed worker without resending: the
   * external CLI call may already have delivered the message, so at-most-once
   * delivery wins over a duplicate.
   */
  private recoverInterruptedSending(summary: TaskThreadTickSummary): void {
    let interrupted: TaskThreadReport[];
    try {
      interrupted = this.store.recoverInterruptedSending(
        this.now(),
        "delivery was interrupted before it was confirmed; not resent to avoid a duplicate",
      );
    } catch (error) {
      this.log.warn(
        `⚠️  [thread-report] could not recover in-flight reports: ${errorMessage(error)}`,
      );
      return;
    }
    for (const report of interrupted) {
      summary.gaveUp++;
      this.log.warn(
        `⚠️  [thread-report] gave up reporting ${report.taskKey} to T3 Code thread ${report.threadId}: ${report.lastError ?? "delivery was interrupted"}`,
      );
    }
  }

  private discover(summary: TaskThreadTickSummary): void {
    let tasks;
    try {
      tasks = this.store.listUnreportedSettled(100);
    } catch (error) {
      this.log.warn(`⚠️  [thread-report] could not scan settled tasks: ${errorMessage(error)}`);
      return;
    }
    for (const task of tasks) {
      const target = task.threadTarget;
      if (!target) continue;
      try {
        const result = readDelegatedTaskResult(
          this.options.dbPath,
          task,
          taskResultOptions(this.options.workspaceDir, task.repo),
        );
        const message = buildTaskThreadReportMessage({
          taskKey: task.taskKey,
          title: task.title,
          result,
        });
        const report = this.store.ensureReport({
          taskId: task.id,
          taskKey: task.taskKey,
          startedAt: task.startedAt ?? 0,
          finishedAt: task.finishedAt ?? 0,
          target,
          message,
          now: this.now(),
        });
        // Null means the task was resumed or opted out while the message was
        // being prepared; never count or deliver a stale settlement.
        if (report) summary.discovered++;
      } catch (error) {
        this.log.warn(
          `⚠️  [thread-report] could not prepare report for ${task.taskKey}: ${errorMessage(error)}`,
        );
      }
    }
  }

  private async deliverDue(summary: TaskThreadTickSummary): Promise<void> {
    let reports: TaskThreadReport[];
    try {
      reports = this.store.listDuePending(this.now(), 100);
    } catch (error) {
      this.log.warn(`⚠️  [thread-report] could not read due reports: ${errorMessage(error)}`);
      return;
    }
    for (const report of reports) {
      if (this.closed) return;
      await this.deliverReport(report, summary);
    }
  }

  private async deliverReport(
    report: TaskThreadReport,
    summary: TaskThreadTickSummary,
  ): Promise<void> {
    if (report.attempts >= this.maxAttempts) {
      this.giveUp(report, "retry budget exhausted", summary);
      return;
    }
    const attempt = this.store.beginAttempt(report, this.now());
    if (!attempt) return;
    const target = targetOfReport(attempt);
    const adapter = this.adapterFor(attempt.host);
    if (!adapter) {
      this.giveUp(attempt, `unsupported thread host "${attempt.host}"`, summary);
      return;
    }
    if (!isValidTaskThreadId(target.threadId)) {
      this.giveUp(attempt, "thread id is missing or invalid", summary);
      return;
    }
    if (!target.cliPath) {
      this.giveUp(attempt, `no CLI path was captured for ${attempt.host}`, summary);
      return;
    }
    const callOptions: T3ThreadCallOptions = {
      timeoutMs: this.cliTimeoutMs,
      env: this.options.env ?? process.env,
    };
    let shown: T3ThreadShowResult;
    try {
      shown = await adapter.show(target, callOptions);
    } catch (error) {
      this.retry(attempt, errorMessage(error), summary);
      return;
    }
    if (shown.kind === "permanent") {
      this.giveUp(attempt, shown.message, summary);
      return;
    }
    if (shown.kind === "error") {
      this.retry(attempt, shown.message, summary);
      return;
    }
    if (shown.archived) {
      this.giveUp(attempt, "thread is archived", summary);
      return;
    }
    if (shown.pendingRequestCount > 0) {
      this.retry(
        attempt,
        `thread is waiting for an answer (${shown.pendingRequestCount} pending)`,
        summary,
      );
      return;
    }
    // Persist the in-flight state before the external send: if this process
    // dies before markSent commits, restart recovery consumes the row instead
    // of sending the same settlement again.
    const sending = this.store.markSending(attempt, this.now());
    if (!sending) return;
    let sent: T3ThreadSendResult;
    try {
      sent = await adapter.send(target, sending.message, callOptions);
    } catch (error) {
      this.retry(attempt, errorMessage(error), summary);
      return;
    }
    if (sent.kind === "ok") {
      if (!this.store.markSent(attempt, this.now())) return;
      summary.sent++;
      this.log.info(
        `✅ [thread-report] reported ${attempt.taskKey} to T3 Code thread ${attempt.threadId}`,
      );
      return;
    }
    if (sent.kind === "permanent") {
      this.giveUp(attempt, sent.message, summary);
      return;
    }
    if (sent.kind === "uncertain") {
      // The CLI timed out after it may already have posted the message; retry
      // would risk a duplicate, so close the settlement at most once.
      this.giveUp(
        attempt,
        `${sent.message}; it may already have been delivered, so it is not retried`,
        summary,
      );
      return;
    }
    this.retry(attempt, sent.message, summary);
  }

  private retry(report: TaskThreadReport, error: string, summary: TaskThreadTickSummary): void {
    if (report.attempts >= this.maxAttempts) {
      this.giveUp(report, error, summary);
      return;
    }
    const now = this.now();
    const delay = Math.max(0, this.backoffMs(report.attempts));
    if (!this.store.markRetry(report, now, now + delay, clipError(error))) return;
    summary.retried++;
  }

  private giveUp(report: TaskThreadReport, error: string, summary: TaskThreadTickSummary): void {
    const safeError = clipError(error);
    if (!this.store.markGaveUp(report, this.now(), safeError)) return;
    summary.gaveUp++;
    this.log.warn(
      `⚠️  [thread-report] gave up reporting ${report.taskKey} to T3 Code thread ${report.threadId}: ${safeError}`,
    );
  }

  private maybePrune(): void {
    const now = this.now();
    if (now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    try {
      this.store.prune(now, REPORT_RETENTION_MS);
    } catch (error) {
      this.log.warn(`⚠️  [thread-report] could not prune reports: ${errorMessage(error)}`);
    }
  }
}
