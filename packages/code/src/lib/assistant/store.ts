/**
 * Assistant chat store: the `assistant_chats` and `assistant_messages`
 * tables in the workspace `queue.db`.
 *
 * Every call opens a short-lived connection (the dashboard holds none open),
 * like the notification handlers. Reads of a database or table that does not
 * exist yet return empty results without creating anything.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import {
  optionalString,
  parseRowObject,
  requireEnum,
  requireNumber,
  requireString,
} from "../state/row-parse";
import { configureSqliteConnection } from "../state/sqlite";
import { prepareQueueDbDirectory } from "../state/webhook-queue";
import { CHAT_KINDS, parseStoredFocus, parseStoredSubject, subjectKey } from "./subject";
import type { ChatKind, ChatSubject, FocusContext } from "./subject";
import { parseStoredParts } from "./ui-message";
import type { UIMessage } from "./ui-message";

/** One stored chat (`assistant_chats` row). */
export interface AssistantChat {
  id: string;
  title: string;
  /** Harness the chat's session belongs to; a resume needs the same one. */
  harness: string | null;
  /** Harness session to resume on the next turn. */
  sessionId: string | null;
  /** Stable working directory (`~/.devintern/assistant/chats/<id>/`). */
  cwd: string;
  createdAt: number;
  updatedAt: number;
  /** Turn running when the row was last written (cleared when it finishes). */
  activeTurnId: string | null;
  /** Set by the first message and never changed: `workspace` or a `page` chat. */
  kind: ChatKind;
  /** What a page chat is about (null for workspace chats). */
  subject: ChatSubject | null;
  /** The Orchestrator page a workspace chat was started from, kept for a replacement session. */
  focus: FocusContext | null;
}

/** How a new chat is created (ignored when the chat already exists). */
export interface NewChatKind {
  kind: ChatKind;
  subject: ChatSubject | null;
  focus?: FocusContext;
}

const MESSAGE_ROLES = ["user", "assistant", "system"] as const;
const MAX_TITLE_CHARS = 80;

/**
 * Create the assistant tables (idempotent; safe from several processes).
 * Runs on every writable open, like the other state-module schemas; later
 * columns are added in place with an `ALTER TABLE … ADD COLUMN` that treats a
 * duplicate-column error as already applied (see `injected-tasks-migrations.ts`).
 */
export function initAssistantSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS assistant_chats (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      harness TEXT,
      session_id TEXT,
      cwd TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      active_turn_id TEXT
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS assistant_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      id TEXT NOT NULL,
      role TEXT NOT NULL,
      parts TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (chat_id, id)
    )
  `);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_assistant_chats_updated ON assistant_chats(updated_at DESC)",
  );
  // Chat kinds and subjects came later: existing chats become workspace chats.
  addColumn(db, "kind TEXT NOT NULL DEFAULT 'workspace'");
  addColumn(db, "subject TEXT");
  addColumn(db, "subject_key TEXT");
  addColumn(db, "focus TEXT");
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_assistant_chats_subject
       ON assistant_chats(subject_key, updated_at DESC)`,
  );
}

/** `ALTER TABLE assistant_chats ADD COLUMN`, treating a duplicate column as applied. */
function addColumn(db: Database, definition: string): void {
  try {
    db.run(`ALTER TABLE assistant_chats ADD COLUMN ${definition}`);
  } catch (error) {
    if (!/duplicate column name/i.test((error as Error).message)) throw error;
  }
}

function parseChatRow(row: unknown): AssistantChat {
  const record = parseRowObject(row, "assistant_chats row");
  const context = "assistant_chats row";
  const activeTurn = record.active_turn_id;
  return {
    id: requireString(record, "id", context),
    title: requireString(record, "title", context),
    harness: optionalString(record, "harness", context) ?? null,
    sessionId: optionalString(record, "session_id", context) ?? null,
    cwd: requireString(record, "cwd", context),
    createdAt: requireNumber(record, "created_at", context),
    updatedAt: requireNumber(record, "updated_at", context),
    activeTurnId: typeof activeTurn === "string" ? activeTurn : null,
    // Read before the migration ran (a read-only open): a workspace chat.
    kind:
      record.kind === undefined
        ? "workspace"
        : requireEnum(CHAT_KINDS, record.kind, "kind", context),
    subject: parseStoredSubject(optionalString(record, "subject", context)),
    focus: parseStoredFocus(optionalString(record, "focus", context)),
  };
}

function parseMessageRow(row: unknown): UIMessage {
  const record = parseRowObject(row, "assistant_messages row");
  const context = "assistant_messages row";
  return {
    id: requireString(record, "id", context),
    role: requireEnum(MESSAGE_ROLES, record.role, "role", context),
    parts: parseStoredParts(requireString(record, "parts", context)),
  };
}

/** Chat title from the first user message. */
export function chatTitle(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS - 1)}…` : line;
}

/** Assistant chat persistence over one database file. */
/** {@link AssistantChatStore.beginTurn} found the chat already stored with another kind. */
export class ChatKindConflictError extends Error {
  constructor(chatId: string) {
    super(`Chat ${chatId} already exists as a different kind of chat.`);
    this.name = "ChatKindConflictError";
  }
}

export class AssistantChatStore {
  constructor(
    readonly dbPath: string,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Chats, most recently updated first: all of them, only those about one
   * subject, or only some kinds.
   */
  listChats(
    filter: {
      subject?: ChatSubject;
      /** Only page chats about this type of subject (a run, PR or automation). */
      subjectType?: ChatSubject["type"];
      kinds?: readonly ChatKind[];
    } = {},
  ): AssistantChat[] {
    return this.read([], (db) => {
      const columns = new Set(
        (db.query("PRAGMA table_info(assistant_chats)").all() as { name: string }[]).map(
          (column) => column.name,
        ),
      );
      const hasKinds = columns.has("subject_key");
      if ((filter.subject || filter.subjectType) && !hasKinds) return [];
      const where: string[] = [];
      const params: string[] = [];
      if (filter.subject) {
        where.push("subject_key = ?");
        params.push(subjectKey(filter.subject));
      }
      if (filter.subjectType) {
        where.push("subject_key LIKE ?");
        params.push(`${filter.subjectType}:%`);
      }
      if (filter.kinds) {
        if (filter.kinds.length === 0) return [];
        const kinds = hasKinds ? filter.kinds : filter.kinds.filter((kind) => kind === "workspace");
        if (kinds.length === 0) return [];
        if (hasKinds) {
          where.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
          params.push(...kinds);
        }
      }
      const clause = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
      return db
        .query(`SELECT * FROM assistant_chats${clause} ORDER BY updated_at DESC, id`)
        .all(...params)
        .map(parseChatRow);
    });
  }

  /** One chat, or null when it does not exist. */
  getChat(chatId: string): AssistantChat | null {
    return this.read(null, (db) => {
      const row = db.query("SELECT * FROM assistant_chats WHERE id = ?").get(chatId);
      return row ? parseChatRow(row) : null;
    });
  }

  /** Stored messages of a chat, oldest first. */
  listMessages(chatId: string): UIMessage[] {
    return this.read([], (db) =>
      db
        .query("SELECT id, role, parts FROM assistant_messages WHERE chat_id = ? ORDER BY seq")
        .all(chatId)
        .map(parseMessageRow),
    );
  }

  /**
   * Start a turn: create the chat on its first message, save the user
   * message (replacing one with the same id, as a regenerate re-sends it),
   * and mark the turn active. The kind, subject and focus are written only when the
   * chat is created; a later message never changes them.
   */
  beginTurn(input: {
    chatId: string;
    cwd: string;
    title: string;
    turnId: string;
    message: UIMessage;
    /** Kind of a new chat (default: a workspace chat). */
    create?: NewChatKind;
  }): AssistantChat {
    const kind = input.create?.kind ?? "workspace";
    const subject = kind === "page" ? (input.create?.subject ?? null) : null;
    const focus = input.create?.focus;
    return this.write((db) => {
      const now = this.now();
      db.transaction(() => {
        // The caller's access was checked against the kind it saw; a chat
        // created by someone else in between must not be continued under it.
        const existing = db
          .query("SELECT kind FROM assistant_chats WHERE id = ?")
          .get(input.chatId);
        const existingKind = (existing as { kind?: unknown } | null)?.kind;
        if (existingKind !== undefined && existingKind !== kind) {
          throw new ChatKindConflictError(input.chatId);
        }
        db.run(
          `INSERT INTO assistant_chats
             (id, title, cwd, created_at, updated_at, active_turn_id, kind, subject, subject_key,
              focus)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at,
             active_turn_id = excluded.active_turn_id`,
          [
            input.chatId,
            input.title,
            input.cwd,
            now,
            now,
            input.turnId,
            kind,
            subject ? JSON.stringify(subject) : null,
            subject ? subjectKey(subject) : null,
            focus ? JSON.stringify(focus) : null,
          ],
        );
        upsertMessage(db, input.chatId, input.message, now);
      })();
      return parseChatRow(db.query("SELECT * FROM assistant_chats WHERE id = ?").get(input.chatId));
    });
  }

  /**
   * Finish a turn: save the assistant reply (even partial), record the
   * session to resume next time, and clear the active turn.
   */
  finishTurn(input: {
    chatId: string;
    turnId: string;
    message: UIMessage | null;
    harness: string;
    sessionId: string | null;
  }): void {
    this.write((db) => {
      const now = this.now();
      db.transaction(() => {
        if (input.message && input.message.parts.length > 0) {
          upsertMessage(db, input.chatId, input.message, now);
        }
        db.run(
          `UPDATE assistant_chats
             SET harness = ?, session_id = COALESCE(?, session_id), updated_at = ?,
                 active_turn_id = CASE WHEN active_turn_id = ? THEN NULL ELSE active_turn_id END
           WHERE id = ?`,
          [input.harness, input.sessionId, now, input.turnId, input.chatId],
        );
      })();
    });
  }

  /** The chat whose stored message holds the proposal's tool part, or null. */
  findChatIdForProposal(proposalId: string): string | null {
    if (!existsSync(this.dbPath)) return null;
    return this.write((db) => {
      const rows = db
        .query("SELECT chat_id, parts FROM assistant_messages WHERE parts LIKE ? ESCAPE '\\'")
        .all(`%${likePattern(JSON.stringify(proposalId))}%`) as {
        chat_id: string;
        parts: string;
      }[];
      for (const row of rows) {
        const found = parseStoredParts(row.parts).some((part) => {
          if (!("toolCallId" in part) || part.type === "dynamic-tool") return false;
          return (part.input as { proposalId?: unknown } | undefined)?.proposalId === proposalId;
        });
        if (found) return row.chat_id;
      }
      return null;
    });
  }

  /**
   * Write a proposal's apply or discard outcome as the output of its tool
   * part (`input.proposalId`), in whichever stored message holds it. A reply
   * still streaming is saved later from memory without it; the UI keeps the
   * outcome it received meanwhile.
   */
  recordProposalOutcome(proposalId: string, outcome: unknown): void {
    if (!existsSync(this.dbPath)) return;
    this.write((db) => {
      const rows = db
        .query("SELECT chat_id, id, parts FROM assistant_messages WHERE parts LIKE ? ESCAPE '\\'")
        .all(`%${likePattern(JSON.stringify(proposalId))}%`) as {
        chat_id: string;
        id: string;
        parts: string;
      }[];
      for (const row of rows) {
        let changed = false;
        const parts = parseStoredParts(row.parts).map((part) => {
          if (!("toolCallId" in part) || part.type === "dynamic-tool") return part;
          const input = part.input as { proposalId?: unknown } | undefined;
          if (input?.proposalId !== proposalId) return part;
          changed = true;
          return { ...part, state: "output-available" as const, output: outcome };
        });
        if (changed) {
          db.run("UPDATE assistant_messages SET parts = ? WHERE chat_id = ? AND id = ?", [
            JSON.stringify(parts),
            row.chat_id,
            row.id,
          ]);
        }
      }
    });
  }

  /** Forget the session (it could not be resumed); the next turn starts fresh. */
  clearSession(chatId: string): void {
    this.write((db) => {
      db.run("UPDATE assistant_chats SET session_id = NULL WHERE id = ?", [chatId]);
    });
  }

  private read<T>(fallback: T, read: (db: Database) => T): T {
    if (!existsSync(this.dbPath)) return fallback;
    let db: Database | null = null;
    try {
      db = new Database(this.dbPath, { readonly: true });
      configureSqliteConnection(db, { readonly: true });
      const table = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'assistant_chats'")
        .get();
      return table ? read(db) : fallback;
    } finally {
      db?.close();
    }
  }

  private write<T>(work: (db: Database) => T): T {
    prepareQueueDbDirectory(this.dbPath);
    const db = new Database(this.dbPath);
    try {
      configureSqliteConnection(db);
      initAssistantSchema(db);
      return work(db);
    } finally {
      db.close();
    }
  }
}

function upsertMessage(db: Database, chatId: string, message: UIMessage, now: number): void {
  db.run(
    `INSERT INTO assistant_messages (chat_id, id, role, parts, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chat_id, id) DO UPDATE SET role = excluded.role, parts = excluded.parts`,
    [chatId, message.id, message.role, JSON.stringify(message.parts), now],
  );
}

/** Escape `%`, `_` and the escape character for a `LIKE … ESCAPE '\'` pattern. */
function likePattern(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}
