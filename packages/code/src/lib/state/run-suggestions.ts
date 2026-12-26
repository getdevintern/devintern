/**
 * Persisted run suggestions: the follow-ups an agent listed in its final
 * report (see `agent/run-suggestions.ts`), with what a person did about each.
 *
 * Lives in the run-history database next to `runs`. Every function takes an
 * open connection so the worker (recorder), the dashboard (actions) and the
 * read-only readers share one implementation.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import type { RunSuggestion, SuggestionKind } from "../agent/run-suggestions";
import { configureSqliteConnection } from "./sqlite";
import { assertStateDbWritable } from "./state-write-guard";
import { notTrialSql } from "./run-trial";

export type SuggestionStatus = "open" | "delegated" | "dismissed";

/** A stored suggestion with its status. */
export interface StoredRunSuggestion {
  runId: number;
  /** Stable per run: `<runId>-<index>`. */
  id: string;
  kind: SuggestionKind;
  title: string;
  body: string;
  repo?: string;
  status: SuggestionStatus;
  /** Task the suggestion was delegated as. */
  taskKey?: string;
  /** Who acted (`dashboard:<login>`, `assistant`, ...). */
  actedBy?: string;
  actedAt?: number;
}

interface SuggestionRow {
  run_id: number;
  suggestion_id: string;
  kind: string;
  title: string;
  body: string;
  repo: string | null;
  status: string;
  task_key: string | null;
  acted_by: string | null;
  acted_at: number | null;
}

/** Create the table (idempotent). */
export function initRunSuggestionsSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS run_suggestions (
      run_id INTEGER NOT NULL,
      suggestion_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      repo TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      task_key TEXT,
      acted_by TEXT,
      acted_at INTEGER,
      PRIMARY KEY (run_id, suggestion_id)
    )
  `);
}

function toStored(row: SuggestionRow): StoredRunSuggestion {
  return {
    runId: row.run_id,
    id: row.suggestion_id,
    kind: row.kind as SuggestionKind,
    title: row.title,
    body: row.body,
    ...(row.repo ? { repo: row.repo } : {}),
    status: row.status as SuggestionStatus,
    ...(row.task_key ? { taskKey: row.task_key } : {}),
    ...(row.acted_by ? { actedBy: row.acted_by } : {}),
    ...(row.acted_at !== null ? { actedAt: row.acted_at } : {}),
  };
}

/**
 * Save a run's suggestions. Replaces the still-open ones, so re-recording the
 * same run (a retried finalize) keeps what a person already acted on.
 *
 * @returns How many rows were written
 */
export function saveRunSuggestions(
  db: Database,
  runId: number,
  suggestions: readonly RunSuggestion[],
): number {
  let written = 0;
  db.transaction(() => {
    db.query("DELETE FROM run_suggestions WHERE run_id = ? AND status = 'open'").run(runId);
    for (const item of suggestions) {
      const result = db
        .query(
          `INSERT OR IGNORE INTO run_suggestions (run_id, suggestion_id, kind, title, body, repo)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(runId, item.id, item.kind, item.title, item.body, item.repo ?? null);
      written += result.changes;
    }
  })();
  return written;
}

/** A run's suggestions in report order. */
export function listRunSuggestions(db: Database, runId: number): StoredRunSuggestion[] {
  const rows = db
    .query("SELECT * FROM run_suggestions WHERE run_id = ? ORDER BY rowid")
    .all(runId) as SuggestionRow[];
  return rows.map(toStored);
}

/** An open suggestion with the automation and start time of its run. */
export interface OpenRunSuggestion extends StoredRunSuggestion {
  automationId?: string;
  startedAt: number;
}

export interface OpenRunSuggestions {
  suggestions: OpenRunSuggestion[];
  /** All open suggestions, including those beyond the returned rows. */
  total: number;
}

/** Most rows {@link listOpenSuggestions} returns. */
export const OPEN_SUGGESTIONS_LIMIT = 50;

/** Open suggestions across all runs but trials: newest run first, report order within a run. */
export function listOpenSuggestions(db: Database): OpenRunSuggestions {
  const from = `FROM run_suggestions s JOIN runs r ON r.id = s.run_id WHERE s.status = 'open'
    AND ${notTrialSql(db, "r")}`;
  const rows = db
    .query(
      `SELECT s.*, r.automation_id, r.started_at ${from}
       ORDER BY r.started_at DESC, r.id DESC, s.rowid LIMIT ?`,
    )
    .all(OPEN_SUGGESTIONS_LIMIT) as (SuggestionRow & {
    automation_id: string | null;
    started_at: number;
  })[];
  const { total } = db.query(`SELECT COUNT(*) AS total ${from}`).get() as { total: number };
  return {
    suggestions: rows.map((row) => ({
      ...toStored(row),
      ...(row.automation_id ? { automationId: row.automation_id } : {}),
      startedAt: row.started_at,
    })),
    total,
  };
}

/** One suggestion, or null. */
export function getRunSuggestion(
  db: Database,
  runId: number,
  suggestionId: string,
): StoredRunSuggestion | null {
  const row = db
    .query("SELECT * FROM run_suggestions WHERE run_id = ? AND suggestion_id = ?")
    .get(runId, suggestionId) as SuggestionRow | null;
  return row ? toStored(row) : null;
}

/** What a status change records. */
export interface SuggestionAction {
  status: SuggestionStatus;
  taskKey?: string;
  actor: string;
  at?: number;
}

/**
 * Set a suggestion's status.
 *
 * `delegated` is final (the task exists): it cannot be dismissed or reopened,
 * and delegating twice keeps the first task. `dismissed` and `open` toggle.
 *
 * @returns The updated suggestion, or null when it does not exist
 * @throws {Error} when the transition is not allowed
 */
export function actOnRunSuggestion(
  db: Database,
  runId: number,
  suggestionId: string,
  action: SuggestionAction,
): StoredRunSuggestion | null {
  const current = getRunSuggestion(db, runId, suggestionId);
  if (!current) return null;
  if (current.status === "delegated") {
    if (action.status === "delegated") return current;
    throw new Error("this suggestion was already delegated as a task");
  }
  db.query(
    `UPDATE run_suggestions
     SET status = ?, task_key = ?, acted_by = ?, acted_at = ?
     WHERE run_id = ? AND suggestion_id = ?`,
  ).run(
    action.status,
    action.status === "delegated" ? (action.taskKey ?? null) : null,
    action.status === "open" ? null : action.actor,
    action.status === "open" ? null : (action.at ?? Date.now()),
    runId,
    suggestionId,
  );
  return getRunSuggestion(db, runId, suggestionId);
}

/**
 * Read a run's suggestions over a read-only connection (dashboard GET and
 * MCP paths: never creates a file or table). A missing database or table
 * reads as none.
 */
export function readRunSuggestions(dbPath: string, runId: number): StoredRunSuggestion[] {
  return readOrElse(dbPath, [], (db) => listRunSuggestions(db, runId));
}

/** {@link listOpenSuggestions} over a read-only connection, like {@link readRunSuggestions}. */
export function readOpenSuggestions(dbPath: string): OpenRunSuggestions {
  return readOrElse(dbPath, { suggestions: [], total: 0 }, listOpenSuggestions);
}

function readOrElse<T>(dbPath: string, none: T, read: (db: Database) => T): T {
  if (!existsSync(dbPath)) return none;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    return read(db);
  } catch {
    return none;
  } finally {
    db?.close();
  }
}

/**
 * Run `fn` on a short-lived writable connection to the run-history database
 * (dashboard actions; the worker holds its own connection).
 */
export function withWritableRunsDb<T>(dbPath: string, fn: (db: Database) => T): T {
  assertStateDbWritable(dbPath);
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    initRunSuggestionsSchema(db);
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Record that a suggestion became a task. Best-effort for callers that already
 * enqueued the task: a failure here must not hide the created task.
 *
 * @returns The updated suggestion, or null when it does not exist
 */
export function markSuggestionDelegated(
  dbPath: string,
  ref: { runId: number; suggestionId: string; taskKey: string; actor: string },
): StoredRunSuggestion | null {
  return withWritableRunsDb(dbPath, (db) =>
    actOnRunSuggestion(db, ref.runId, ref.suggestionId, {
      status: "delegated",
      taskKey: ref.taskKey,
      actor: ref.actor,
    }),
  );
}
