/**
 * Schema and in-place migrations for the worker state tables (`cursors`,
 * `agent_prs`, `worker_meta`, `addressed_comments`, `ci_fix_state`,
 * `actioned_tasks`), applied whenever a writable `WorkerState` opens the queue
 * database. Also the column probe its reads use to tolerate a readonly
 * database that predates a column.
 */

import type { Database } from "bun:sqlite";

import { parseRowObject, requireString } from "./row-parse";

/** Read the column names of a table from `PRAGMA table_info`. */
export function readColumnNames(db: Database, table: string): string[] {
  const context = `PRAGMA table_info(${table})`;
  return db
    .query(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => requireString(parseRowObject(column, context), "name", context));
}

/**
 * Create the worker state tables if they do not exist, and add columns a
 * legacy database is missing.
 *
 * @param db - Writable connection to the queue DB
 */
export function initWorkerStateSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS cursors (
      source TEXT PRIMARY KEY,
      cursor_value TEXT NOT NULL,
      etag TEXT,
      updated_at INTEGER NOT NULL
    )
  `);

  initAgentPrSchema(db);
  addAgentPrCloseColumns(db);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_agent_prs_state
    ON agent_prs(state)
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS worker_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS addressed_comments (
      repo TEXT NOT NULL,
      comment_type TEXT NOT NULL,
      comment_id INTEGER NOT NULL,
      addressed_at INTEGER NOT NULL,
      PRIMARY KEY (repo, comment_type, comment_id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS ci_fix_state (
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      escalated_sha TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (repo, pr_number)
    )
  `);

  const ciFixColumns = readColumnNames(db, "ci_fix_state");
  if (!ciFixColumns.includes("rerun_sha")) {
    db.run("ALTER TABLE ci_fix_state ADD COLUMN rerun_sha TEXT");
  }
  if (!ciFixColumns.includes("rerun_accepted")) {
    db.run("ALTER TABLE ci_fix_state ADD COLUMN rerun_accepted INTEGER NOT NULL DEFAULT 0");
  }

  initActionedTaskSchema(db);
}

/** Create the `actioned_tasks` table and add the columns older databases lack. */
function initActionedTaskSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS actioned_tasks (
      source TEXT NOT NULL,
      task_key TEXT NOT NULL,
      signal TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 1,
      updated_stamp TEXT,
      pending INTEGER NOT NULL DEFAULT 0,
      fallback_snapshot TEXT,
      transitioned INTEGER NOT NULL DEFAULT 0,
      transition_status TEXT,
      actioned_at INTEGER NOT NULL,
      PRIMARY KEY (source, task_key)
    )
  `);

  // Databases created before `verified` recorded every marker from a
  // successful read, so backfilling 1 preserves their behavior.
  const actionedColumns = readColumnNames(db, "actioned_tasks");
  if (!actionedColumns.includes("verified")) {
    db.run("ALTER TABLE actioned_tasks ADD COLUMN verified INTEGER NOT NULL DEFAULT 1");
  }
  // Older rows have no persisted stamp; the gate simply reads once and
  // backfills it, so no data migration is needed.
  if (!actionedColumns.includes("updated_stamp")) {
    db.run("ALTER TABLE actioned_tasks ADD COLUMN updated_stamp TEXT");
  }
  for (const [name, definition] of [
    ["pending", "INTEGER NOT NULL DEFAULT 0"],
    ["fallback_snapshot", "TEXT"],
    ["transitioned", "INTEGER NOT NULL DEFAULT 0"],
    ["transition_status", "TEXT"],
  ]) {
    if (!actionedColumns.includes(name)) {
      db.run(`ALTER TABLE actioned_tasks ADD COLUMN ${name} ${definition}`);
    }
  }
}

/** Create or migrate the change-request registry without losing legacy rows. */
function initAgentPrSchema(db: Database): void {
  const existing = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_prs'")
    .get();

  if (!existing) {
    createAgentPrTable(db);
    return;
  }

  const columns = readColumnNames(db, "agent_prs");
  // Provider-aware registries get merge columns from addAgentPrCloseColumns;
  // existing closed rows keep them NULL (merge vs. close is unknown for them).
  if (columns.includes("provider")) return;

  const hasTicketUrl = columns.includes("ticket_url");
  db.transaction(() => {
    db.run("ALTER TABLE agent_prs RENAME TO agent_prs_legacy");
    createAgentPrTable(db);
    db.run(`
      INSERT INTO agent_prs (
        provider, instance_url, project_path, change_number, web_url,
        repo, pr_number, branch, task_key, ticket_url, state, created_at, updated_at
      )
      SELECT
        'github', 'https://github.com', repo, pr_number,
        'https://github.com/' || repo || '/pull/' || pr_number,
        repo, pr_number, branch, task_key, ${hasTicketUrl ? "ticket_url" : "NULL"},
        state, created_at, updated_at
      FROM agent_prs_legacy
    `);
    db.run("DROP TABLE agent_prs_legacy");
  })();
}

/**
 * Add the merge-outcome and size columns to a registry created before they existed.
 * A concurrent opener racing the same `ALTER TABLE` sees SQLite's
 * duplicate-column error, which means the migration already applied.
 */
function addAgentPrCloseColumns(db: Database): void {
  const columns = readColumnNames(db, "agent_prs");
  for (const [name, definition] of [
    ["close_reason", "TEXT"],
    ["merged_at", "INTEGER"],
    ["host_merged_at", "INTEGER"],
    ["merged_into", "TEXT"],
    ["merged_into_default", "INTEGER"],
    ["changed_lines", "INTEGER"],
  ]) {
    if (columns.includes(name)) continue;
    try {
      db.run(`ALTER TABLE agent_prs ADD COLUMN ${name} ${definition}`);
    } catch (error) {
      if (!/duplicate column name/i.test((error as Error).message)) throw error;
    }
  }
}

/**
 * Create the provider-aware change-request registry. `IF NOT EXISTS` because
 * concurrent processes opening a fresh DB can all pass the existence check
 * in {@link initAgentPrSchema} before any of them creates the table.
 */
function createAgentPrTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS agent_prs (
      provider TEXT NOT NULL,
      instance_url TEXT NOT NULL,
      project_id TEXT,
      project_path TEXT NOT NULL,
      change_number INTEGER NOT NULL,
      web_url TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      branch TEXT,
      task_key TEXT,
      ticket_url TEXT,
      state TEXT NOT NULL DEFAULT 'open',
      close_reason TEXT,
      merged_at INTEGER,
      host_merged_at INTEGER,
      merged_into TEXT,
      merged_into_default INTEGER,
      changed_lines INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, instance_url, project_path, change_number)
    )
  `);
}
