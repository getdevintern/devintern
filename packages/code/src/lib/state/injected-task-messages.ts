/**
 * Replies a person sent when re-queueing an ad-hoc task (`worker add --resume
 * --message`, the dashboard's reply field), stored in `injected_task_messages`.
 *
 * Each row keeps the reply, who sent it, and why the attempt before it stopped,
 * so the next run can show the agent both sides. Rows outlive every re-queue
 * and restart; they are deleted with their task, because its key can be reused.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { hasTable } from "../notifications/store";
import { configureSqliteConnection } from "./sqlite";

/** Longest reply accepted by the CLI and the dashboard API. */
export const MAX_TASK_MESSAGE_CHARS = 4_000;

/** One stored reply. */
export interface InjectedTaskMessage {
  /** Who sent it: `cli`, or the dashboard caller (`dashboard:<login>`). */
  actor: string;
  message: string;
  createdAt: number;
  /** Why the attempt this replies to stopped, when that was recorded. */
  stopReason?: string;
}

/** A reply handed to `requeueSettled`, already validated. */
export interface InjectedTaskReply {
  actor: string;
  message: string;
}

/** Result of {@link parseTaskMessage}. */
export type ParsedTaskMessage = { ok: true; message: string } | { ok: false; error: string };

/**
 * Validate a reply from the CLI or an API body.
 *
 * @param raw - The value as received
 * @returns The trimmed reply, or why it is not acceptable
 */
export function parseTaskMessage(raw: unknown): ParsedTaskMessage {
  if (typeof raw !== "string") return { ok: false, error: "message must be a string" };
  const message = raw.trim();
  if (!message) return { ok: false, error: "message cannot be empty" };
  if (message.length > MAX_TASK_MESSAGE_CHARS) {
    return {
      ok: false,
      error: `message is ${message.length} characters; the limit is ${MAX_TASK_MESSAGE_CHARS}`,
    };
  }
  return { ok: true, message };
}

/**
 * Read the optional `message` field of a re-queue request body.
 *
 * @param raw - Decoded JSON body, or undefined when there was none
 * @param actor - Who sent the request
 * @returns The reply (undefined without one), or why the field was refused
 */
export function parseReplyBody(
  raw: unknown,
  actor: string,
): { ok: true; reply?: InjectedTaskReply } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || !("message" in raw)) return { ok: true };
  if (raw.message === undefined || raw.message === null) return { ok: true };
  const parsed = parseTaskMessage(raw.message);
  return parsed.ok ? { ok: true, reply: { actor, message: parsed.message } } : parsed;
}

/** Create the replies table. */
export function initTaskMessageSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS injected_task_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_key TEXT NOT NULL,
      actor TEXT NOT NULL,
      message TEXT NOT NULL,
      stop_reason TEXT,
      created_at INTEGER NOT NULL
    )
  `);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_injected_task_messages_key ON injected_task_messages(task_key, id)",
  );
}

/**
 * Why the settled task's last attempt stopped: the outcome of the run its
 * latest claim started, else the note on the row.
 */
export function lastStopReason(db: Database, taskKey: string): string | undefined {
  const row = db
    .query(
      `SELECT repo, started_at, COALESCE(message, cancel_reason) AS note
       FROM injected_tasks WHERE task_key = ?`,
    )
    .get(taskKey) as { repo: string; started_at: number | null; note: string | null } | null;
  if (!row) return undefined;
  const note = row.note?.trim() || undefined;
  // Never claimed since the last re-queue: no run belongs to this attempt.
  if (row.started_at === null) return note;
  const run = hasTable(db, "runs")
    ? (db
        .query(
          `SELECT outcome_reason FROM runs
           WHERE task_key = ? AND origin = 'local' AND repo = ? AND started_at >= ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(taskKey, row.repo, row.started_at) as { outcome_reason: string | null } | null)
    : null;
  return run?.outcome_reason?.trim() || note;
}

/**
 * Store a reply. Call it inside the re-queue transaction.
 *
 * @param db - Writable connection to the workspace DB
 * @param taskKey - Ad-hoc key
 * @param reply - Validated reply and its sender
 * @param stopReason - {@link lastStopReason}, read before the re-queue reset the row
 */
export function insertTaskMessage(
  db: Database,
  taskKey: string,
  reply: InjectedTaskReply,
  stopReason: string | undefined,
): void {
  db.run(
    `INSERT INTO injected_task_messages (task_key, actor, message, stop_reason, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [taskKey, reply.actor, reply.message, stopReason ?? null, Date.now()],
  );
}

/** Drop a pruned task's edits and replies: a later task may reuse its key. */
export function deleteTaskHistory(db: Database, taskKey: string): void {
  db.run("DELETE FROM injected_task_edits WHERE task_key = ?", [taskKey]);
  db.run("DELETE FROM injected_task_messages WHERE task_key = ?", [taskKey]);
}

/** A task's replies, oldest first. A database from before replies has none. */
export function listTaskMessages(db: Database, taskKey: string): InjectedTaskMessage[] {
  if (!hasTable(db, "injected_task_messages")) return [];
  const rows = db
    .query(
      `SELECT actor, message, stop_reason, created_at FROM injected_task_messages
       WHERE task_key = ? ORDER BY id ASC`,
    )
    .all(taskKey) as Array<{
    actor: string;
    message: string;
    stop_reason: string | null;
    created_at: number;
  }>;
  return rows.map((row) => ({
    actor: row.actor,
    message: row.message,
    createdAt: row.created_at,
    ...(row.stop_reason ? { stopReason: row.stop_reason } : {}),
  }));
}

/**
 * Read a task's replies from the workspace database, for a run that does not
 * hold the queue store. Read errors propagate: running the task without a reply
 * the person was told is saved would silently ignore them.
 *
 * @param dbPath - Workspace `queue.db`
 * @param taskKey - Ad-hoc key
 */
export function readTaskMessages(dbPath: string, taskKey: string): InjectedTaskMessage[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    configureSqliteConnection(db, { readonly: true });
    return listTaskMessages(db, taskKey);
  } finally {
    db.close();
  }
}
