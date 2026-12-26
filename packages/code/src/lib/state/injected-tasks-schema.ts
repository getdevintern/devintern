/**
 * Schema and in-place migrations for the `injected_tasks` queue table (and the
 * pruned-outcome archive), applied whenever a writable `InjectedTaskStore`
 * opens its database.
 */

import type { Database } from "bun:sqlite";

import {
  addAutoResumeColumn,
  addChildPidColumn,
  addChildStartedAtColumn,
  addColumnIfMissing,
} from "./injected-tasks-migrations";
import { initTaskMessageSchema } from "./injected-task-messages";
import { initTaskThreadReportSchema } from "./task-thread-reports";

/**
 * Create the injected-task tables and indexes, and add columns a legacy
 * database is missing. Safe to run concurrently from several processes.
 *
 * @param db - Writable connection to the workspace DB
 */
export function initInjectedTaskSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS injected_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_key TEXT NOT NULL,
      repo TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      task_file TEXT NOT NULL,
      idempotency_key TEXT,
      actor TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      message TEXT,
      auto_resume_count INTEGER NOT NULL DEFAULT 0,
      child_pid INTEGER,
      child_started_at INTEGER,
      defer_count INTEGER NOT NULL DEFAULT 0,
      not_before INTEGER,
      harness_hold INTEGER NOT NULL DEFAULT 0,
      depends_on TEXT,
      dependency_mode TEXT,
      dependency_state TEXT,
      dependency_reason TEXT,
      stacked_on TEXT,
      stack_base_sha TEXT,
      stack_notice TEXT,
      cancelled_by TEXT,
      cancel_reason TEXT,
      cancel_requested_at INTEGER,
      cancel_requested_by TEXT,
      edit_count INTEGER NOT NULL DEFAULT 0,
      last_edited_by TEXT,
      last_edited_at INTEGER,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      team TEXT,
      parent_run_id INTEGER,
      agent_harness TEXT,
      agent_model TEXT,
      agent_effort TEXT,
      thread_host TEXT,
      thread_id TEXT,
      thread_cli_path TEXT,
      thread_home TEXT
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS pruned_injected_task_outcomes (
      task_id INTEGER PRIMARY KEY,
      repo TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT,
      archived_at INTEGER NOT NULL
    )
  `);
  // Audit trail of edits to a pending task. One row per accepted edit, so an
  // operator can see what changed after a task was dispatched.
  db.run(`
    CREATE TABLE IF NOT EXISTS injected_task_edits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_key TEXT NOT NULL,
      actor TEXT NOT NULL,
      edited_at INTEGER NOT NULL,
      previous_title TEXT NOT NULL,
      previous_body TEXT NOT NULL,
      previous_depends_on TEXT,
      previous_dependency_mode TEXT,
      previous_agent_harness TEXT,
      previous_agent_model TEXT,
      previous_agent_effort TEXT
    )
  `);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_injected_task_edits_key ON injected_task_edits(task_key, edited_at)",
  );
  // Older databases predate the durable auto-resume budget; add the column
  // in place instead of requiring a migration step.
  const columns = db.query("PRAGMA table_info(injected_tasks)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "auto_resume_count")) {
    addAutoResumeColumn(db);
  }
  if (!columns.some((column) => column.name === "child_pid")) {
    addChildPidColumn(db);
  }
  if (!columns.some((column) => column.name === "child_started_at")) {
    addChildStartedAtColumn(db);
  }
  if (!columns.some((column) => column.name === "defer_count")) {
    addColumnIfMissing(db, "defer_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "not_before")) {
    addColumnIfMissing(db, "not_before INTEGER");
  }
  if (!columns.some((column) => column.name === "team")) {
    addColumnIfMissing(db, "team TEXT");
  }
  // Run lineage: the agent run that delegated this task (`worker add` inside a run).
  if (!columns.some((column) => column.name === "parent_run_id")) {
    addColumnIfMissing(db, "parent_run_id INTEGER");
  }
  for (const name of [
    "depends_on",
    "dependency_mode",
    "dependency_state",
    "dependency_reason",
    "stacked_on",
    "stack_base_sha",
    "stack_notice",
    "cancelled_by",
    "cancel_reason",
    // Per-task agent selection (dashboard "New task" advanced options).
    "agent_harness",
    "agent_model",
    "agent_effort",
    // Delegating host thread (T3 Code) captured by `worker add` / MCP.
    "thread_host",
    "thread_id",
    "thread_cli_path",
    "thread_home",
  ]) {
    if (!columns.some((column) => column.name === name)) {
      addColumnIfMissing(db, `${name} TEXT`);
    }
  }
  for (const ddl of [
    "cancel_requested_at INTEGER",
    "cancel_requested_by TEXT",
    "edit_count INTEGER NOT NULL DEFAULT 0",
    // Set while `not_before` mirrors a harness usage-limit window (see `requeue`).
    "harness_hold INTEGER NOT NULL DEFAULT 0",
    "last_edited_by TEXT",
    "last_edited_at INTEGER",
  ]) {
    const name = ddl.split(" ")[0]!;
    if (!columns.some((column) => column.name === name)) {
      addColumnIfMissing(db, ddl);
    }
  }
  db.run("CREATE INDEX IF NOT EXISTS idx_injected_tasks_status ON injected_tasks(status)");
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_injected_tasks_parent_run ON injected_tasks(parent_run_id)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_injected_tasks_finished_at ON injected_tasks(finished_at)",
  );
  // `task_key` names the worktree/branch, so two rows sharing one key would
  // race the same checkout. Enforce uniqueness; `enqueueNewTask` re-derives a
  // suffixed key when a concurrent caller claims the key first.
  try {
    db.run(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_injected_tasks_task_key ON injected_tasks(task_key)",
    );
  } catch {
    // A DB written before the constraint existed may already hold duplicate
    // keys; keep the store open (with a plain index) rather than fail closed.
    db.run("CREATE INDEX IF NOT EXISTS idx_injected_tasks_task_key ON injected_tasks(task_key)");
  }
  // A partial unique index lets any number of tasks run without an
  // idempotency key while still deduping the ones that carry one.
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_injected_tasks_idempotency
     ON injected_tasks(idempotency_key) WHERE idempotency_key IS NOT NULL`,
  );
  initTaskThreadReportSchema(db);
  initTaskMessageSchema(db);
}
