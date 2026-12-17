/**
 * What the thread reporter needs from a durable outbox of messages owed to a
 * host thread. Single ad-hoc tasks and orchestrator plans each have one; the
 * delivery rules (hold, retry, give up, at-most-once send) are the reporter's
 * and the same for both.
 */

import type { TaskThreadHost } from "./task-thread-target";

/** The fields of a stored message the delivery rules read. */
export interface ThreadOutboxRow {
  host: TaskThreadHost;
  threadId: string;
  cliPath?: string;
  home?: string;
  attempts: number;
  lastError?: string;
}

/** One durable outbox. Every `mark*` is a no-op (false/null) once the row moved on. */
export interface ThreadOutbox<R extends ThreadOutboxRow> {
  /** What a row is about, for log lines. */
  label(row: R): string;
  /** The message to send now, or null when it stopped being true and must be dropped. */
  messageFor(row: R): string | null;
  listDuePending(now: number, limit: number): R[];
  beginAttempt(row: R, now: number): R | null;
  markSending(row: R, now: number): R | null;
  recoverInterruptedSending(now: number, error: string): R[];
  markSent(row: R, now: number): boolean;
  markRetry(row: R, now: number, nextAttemptAt: number, error: string): boolean;
  markGaveUp(row: R, now: number, error: string): boolean;
  markDropped(row: R, now: number): void;
  prune(now: number, olderThanMs: number): void;
}
