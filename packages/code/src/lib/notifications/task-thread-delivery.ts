/**
 * Delivers ad-hoc task results back to the host thread that delegated them,
 * and orchestrator plan messages (`plan-thread-outbox.ts`) to the thread that
 * proposed the plan, with the same delivery rules.
 *
 * For tasks, the worker scans settled `done`/`failed` tasks that carry a captured thread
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
import type { PlanThreadReport } from "../state/plan-thread-reports";
import { initTaskThreadReportSchema, TaskThreadReportStore } from "../state/task-thread-reports";
import type { TaskThreadReport } from "../state/task-thread-reports";
import { readDelegatedTaskResult, taskResultOptions } from "../workspace/task-result";
import { sendT3Thread, showT3Thread, T3_CLI_TIMEOUT_MS } from "./t3-thread";
import type { T3ThreadCallOptions, T3ThreadSendResult, T3ThreadShowResult } from "./t3-thread";
import { planThreadOutbox } from "./plan-thread-outbox";
import { buildTaskThreadReportMessage } from "./task-thread-message";
import type { ThreadOutbox, ThreadOutboxRow } from "./thread-outbox";
import { isValidTaskThreadId } from "./task-thread-target";
import type { TaskThreadHost, TaskThreadTarget } from "./task-thread-target";
import { assertStateDbWritable } from "../state/state-write-guard";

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

function targetOfReport(report: ThreadOutboxRow): TaskThreadTarget {
  return {
    host: report.host,
    threadId: report.threadId,
    ...(report.cliPath ? { cliPath: report.cliPath } : {}),
    ...(report.home ? { home: report.home } : {}),
  };
}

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
  private readonly taskOutbox: ThreadOutbox<TaskThreadReport>;
  private readonly planOutbox: ThreadOutbox<PlanThreadReport>;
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
    assertStateDbWritable(options.dbPath);
    this.db = new Database(options.dbPath);
    configureSqliteConnection(this.db);
    initTaskThreadReportSchema(this.db);
    this.store = new TaskThreadReportStore(this.db);
    this.taskOutbox = taskThreadOutbox(this.store);
    this.planOutbox = planThreadOutbox(this.db, options.workspaceDir);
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
    this.recoverInterruptedSending(this.taskOutbox, summary);
    this.recoverInterruptedSending(this.planOutbox, summary);
    this.discover(summary);
    await this.deliverDue(this.taskOutbox, summary);
    await this.deliverDue(this.planOutbox, summary);
    this.maybePrune();
    return summary;
  }

  /**
   * Close reports left in-flight by a crashed worker without resending: the
   * external CLI call may already have delivered the message, so at-most-once
   * delivery wins over a duplicate.
   */
  private recoverInterruptedSending<R extends ThreadOutboxRow>(
    outbox: ThreadOutbox<R>,
    summary: TaskThreadTickSummary,
  ): void {
    let interrupted: R[];
    try {
      interrupted = outbox.recoverInterruptedSending(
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
        `⚠️  [thread-report] gave up reporting ${outbox.label(report)} to T3 Code thread ${report.threadId}: ${report.lastError ?? "delivery was interrupted"}`,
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

  private async deliverDue<R extends ThreadOutboxRow>(
    outbox: ThreadOutbox<R>,
    summary: TaskThreadTickSummary,
  ): Promise<void> {
    let reports: R[];
    try {
      reports = outbox.listDuePending(this.now(), 100);
    } catch (error) {
      this.log.warn(`⚠️  [thread-report] could not read due reports: ${errorMessage(error)}`);
      return;
    }
    for (const report of reports) {
      if (this.closed) return;
      try {
        await this.deliverReport(outbox, report, summary);
      } catch (error) {
        this.log.warn(
          `⚠️  [thread-report] could not deliver ${outbox.label(report)}: ${errorMessage(error)}`,
        );
      }
    }
  }

  /** What to send now; a message that stopped being true is dropped here. */
  private currentMessage<R extends ThreadOutboxRow>(
    outbox: ThreadOutbox<R>,
    report: R,
    summary: TaskThreadTickSummary,
  ): string | null {
    let message: string | null;
    try {
      message = outbox.messageFor(report);
    } catch (error) {
      this.retry(outbox, report, errorMessage(error), summary);
      return null;
    }
    if (message === null) outbox.markDropped(report, this.now());
    return message;
  }

  private async deliverReport<R extends ThreadOutboxRow>(
    outbox: ThreadOutbox<R>,
    report: R,
    summary: TaskThreadTickSummary,
  ): Promise<void> {
    if (report.attempts >= this.maxAttempts) {
      this.giveUp(outbox, report, "retry budget exhausted", summary);
      return;
    }
    const attempt = outbox.beginAttempt(report, this.now());
    if (!attempt) return;
    if (this.currentMessage(outbox, attempt, summary) === null) return;
    const target = targetOfReport(attempt);
    const adapter = this.adapterFor(attempt.host);
    if (!adapter) {
      this.giveUp(outbox, attempt, `unsupported thread host "${attempt.host}"`, summary);
      return;
    }
    if (!isValidTaskThreadId(target.threadId)) {
      this.giveUp(outbox, attempt, "thread id is missing or invalid", summary);
      return;
    }
    if (!target.cliPath) {
      this.giveUp(outbox, attempt, `no CLI path was captured for ${attempt.host}`, summary);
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
      this.retry(outbox, attempt, errorMessage(error), summary);
      return;
    }
    if (shown.kind === "permanent") {
      this.giveUp(outbox, attempt, shown.message, summary);
      return;
    }
    if (shown.kind === "error") {
      this.retry(outbox, attempt, shown.message, summary);
      return;
    }
    if (shown.archived) {
      this.giveUp(outbox, attempt, "thread is archived", summary);
      return;
    }
    if (shown.pendingRequestCount > 0) {
      this.retry(
        outbox,
        attempt,
        `thread is waiting for an answer (${shown.pendingRequestCount} pending)`,
        summary,
      );
      return;
    }
    // Read again: a question may have been answered while `show` ran.
    const message = this.currentMessage(outbox, attempt, summary);
    if (message === null) return;
    // Persist the in-flight state before the external send: if this process
    // dies before markSent commits, restart recovery consumes the row instead
    // of sending the same settlement again.
    const sending = outbox.markSending(attempt, this.now());
    if (!sending) return;
    let sent: T3ThreadSendResult;
    try {
      sent = await adapter.send(target, message, callOptions);
    } catch (error) {
      this.retry(outbox, attempt, errorMessage(error), summary);
      return;
    }
    if (sent.kind === "ok") {
      if (!outbox.markSent(attempt, this.now())) return;
      summary.sent++;
      this.log.info(
        `✅ [thread-report] reported ${outbox.label(attempt)} to T3 Code thread ${attempt.threadId}`,
      );
      return;
    }
    if (sent.kind === "permanent") {
      this.giveUp(outbox, attempt, sent.message, summary);
      return;
    }
    if (sent.kind === "uncertain") {
      // The CLI timed out after it may already have posted the message; retry
      // would risk a duplicate, so close the settlement at most once.
      this.giveUp(
        outbox,
        attempt,
        `${sent.message}; it may already have been delivered, so it is not retried`,
        summary,
      );
      return;
    }
    this.retry(outbox, attempt, sent.message, summary);
  }

  private retry<R extends ThreadOutboxRow>(
    outbox: ThreadOutbox<R>,
    report: R,
    error: string,
    summary: TaskThreadTickSummary,
  ): void {
    if (report.attempts >= this.maxAttempts) {
      this.giveUp(outbox, report, error, summary);
      return;
    }
    const now = this.now();
    const delay = Math.max(0, this.backoffMs(report.attempts));
    if (!outbox.markRetry(report, now, now + delay, clipError(error))) return;
    summary.retried++;
  }

  private giveUp<R extends ThreadOutboxRow>(
    outbox: ThreadOutbox<R>,
    report: R,
    error: string,
    summary: TaskThreadTickSummary,
  ): void {
    const safeError = clipError(error);
    if (!outbox.markGaveUp(report, this.now(), safeError)) return;
    summary.gaveUp++;
    this.log.warn(
      `⚠️  [thread-report] gave up reporting ${outbox.label(report)} to T3 Code thread ${report.threadId}: ${safeError}`,
    );
  }

  private maybePrune(): void {
    const now = this.now();
    if (now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    try {
      this.taskOutbox.prune(now, REPORT_RETENTION_MS);
      this.planOutbox.prune(now, REPORT_RETENTION_MS);
    } catch (error) {
      this.log.warn(`⚠️  [thread-report] could not prune reports: ${errorMessage(error)}`);
    }
  }
}

/** The settled-task outbox: its message was built and stored at discovery. */
function taskThreadOutbox(store: TaskThreadReportStore): ThreadOutbox<TaskThreadReport> {
  return {
    label: (row) => row.taskKey,
    messageFor: (row) => row.message,
    listDuePending: (now, limit) => store.listDuePending(now, limit),
    beginAttempt: (row, now) => store.beginAttempt(row, now),
    markSending: (row, now) => store.markSending(row, now),
    recoverInterruptedSending: (now, error) => store.recoverInterruptedSending(now, error),
    markSent: (row, now) => store.markSent(row, now),
    markRetry: (row, now, nextAttemptAt, error) => store.markRetry(row, now, nextAttemptAt, error),
    markGaveUp: (row, now, error) => store.markGaveUp(row, now, error),
    markDropped: () => {},
    prune: (now, olderThanMs) => {
      store.prune(now, olderThanMs);
    },
  };
}
