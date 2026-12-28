/**
 * `runs` / `run_stages` schema and its additive migrations (see
 * `run-recorder.ts`). Idempotent: every column added after the first release
 * is added only when missing.
 */

import type { Database } from "bun:sqlite";

import { initRunAgentUsageSchema } from "./run-agent-usage";
import { initRunOutputsSchema } from "./run-outputs";
import { initRunSuggestionsSchema } from "./run-suggestions";
import { addColumn, addColumns, hasColumn } from "./sqlite";

/**
 * Create the run-record tables, indexes, and missing columns.
 *
 * @param db - Writable queue-database connection
 */
export function initRunsSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      origin TEXT NOT NULL,
      task_key TEXT,
      tracker TEXT,
      team TEXT,
      harness TEXT,
      branch TEXT,
      repo TEXT,
      pr_number INTEGER,
      pr_url TEXT,
      status TEXT NOT NULL DEFAULT 'in_progress',
      outcome_reason TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      attempt INTEGER,
      automation_id TEXT,
      ticket_key TEXT,
      ticket_url TEXT,
      task_title TEXT,
      task_description TEXT,
      queue_claim TEXT,
      clean_stop INTEGER NOT NULL DEFAULT 0,
      pr_failure TEXT,
      outcome_class TEXT,
      failure_stage TEXT,
      failure_cause TEXT,
      work_status TEXT,
      work_ref TEXT,
      push_branch TEXT,
      push_sha TEXT,
      push_before TEXT,
      push_confirmed INTEGER,
      owner_pid INTEGER,
      owner_started_at INTEGER,
      trial INTEGER NOT NULL DEFAULT 0,
      trial_schedule TEXT
    )
  `);

  // Columns added after the first release. Another process may be running the
  // same migration right now (see `addColumn`).
  addColumns(db, "runs", [
    "attempt INTEGER",
    "team TEXT",
    "automation_id TEXT",
    "ticket_key TEXT",
    "ticket_url TEXT",
    "task_description TEXT",
    "clean_stop INTEGER NOT NULL DEFAULT 0",
    "step TEXT",
    "step_started_at INTEGER",
    "step_active INTEGER NOT NULL DEFAULT 0",
    "queue_claim TEXT",
    "pr_failure TEXT",
  ]);
  addOutcomeClassColumn(db);
  addColumns(db, "runs", [
    "dashboard_chat_id TEXT",
    "dashboard_proposal_id TEXT",
    "dashboard_actor TEXT",
  ]);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_runs_dashboard_proposal ON runs(dashboard_proposal_id) WHERE dashboard_proposal_id IS NOT NULL",
  );
  addColumns(db, "runs", [
    "failure_stage TEXT",
    "failure_cause TEXT",
    "work_status TEXT",
    "work_ref TEXT",
    "push_branch TEXT",
    "push_sha TEXT",
    "push_before TEXT",
    "push_confirmed INTEGER",
    "model_rule TEXT",
    "model_choice TEXT",
    "model_harness TEXT",
    "model_split TEXT",
    "owner_pid INTEGER",
    "owner_started_at INTEGER",
    // 1 for an automation trial (`automation/trial-env.ts`): it published nothing.
    "trial INTEGER NOT NULL DEFAULT 0",
    "trial_schedule TEXT",
    // The tracker's ticket title; neutral for a confidential task, null when
    // the title is in the description (`storedTicketTitle`).
    "task_title TEXT",
  ]);
  // Not unique: one queue claim can produce several runs when the worker changes harnesses.
  db.run("CREATE INDEX IF NOT EXISTS idx_runs_queue_claim ON runs(queue_claim)");
  db.run("CREATE INDEX IF NOT EXISTS idx_runs_automation_id ON runs(automation_id)");

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_runs_task_key ON runs(task_key)
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS run_stages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      stage TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT,
      detail TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER
    )
  `);
  // When the stage's work began; null on rows written before it was recorded
  // (readers fall back to created_at).
  addColumn(db, "run_stages", "started_at INTEGER");

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_run_stages_run_id ON run_stages(run_id)
  `);
  repairSupersededRunFinishTimes(db);
  initRunOutputsSchema(db);
  initRunSuggestionsSchema(db);
  initRunAgentUsageSchema(db);
}

/**
 * Add `runs.outcome_class` and classify the rows recorded before it, once.
 *
 * The column and its backfill commit together, so a process that sees the
 * column can rely on the backfill. The write lock is taken before the second
 * check: a process that loses the race finds the column there and leaves, and
 * one that waited on a failed attempt does the whole migration itself.
 */
function addOutcomeClassColumn(db: Database): void {
  if (hasColumn(db, "runs", "outcome_class")) return;
  db.transaction(() => {
    if (hasColumn(db, "runs", "outcome_class")) return;
    db.run("ALTER TABLE runs ADD COLUMN outcome_class TEXT");
    // Best effort: an escalated auto-merge run is the merge gate holding a PR
    // for a human, never a breakage. Everything else recorded before
    // classification stays unclassified.
    db.run(
      `UPDATE runs SET outcome_class = 'review_hold'
       WHERE status = 'escalated' AND origin = 'auto_merge'`,
    );
  }).immediate();
}

/**
 * Undo the finish time older workers wrote when they settled a deferred run as
 * superseded: they overwrote it with the settle time, so a run deferred for a
 * usage limit counted the days until its PR closed as agent time. Such a row
 * finishes at exactly its outcome stage's timestamp (one `now` wrote both);
 * current workers keep the deferral time instead. The repair ends the run at
 * its last recorded stage before the outcome, or its start. Idempotent: a
 * repaired row no longer matches its outcome stage's timestamp.
 *
 * @param db - Writable queue-database connection
 */
function repairSupersededRunFinishTimes(db: Database): void {
  db.run(`
    UPDATE runs SET finished_at = MAX(started_at, COALESCE(
      (SELECT MAX(s.created_at) FROM run_stages s WHERE s.run_id = runs.id AND s.stage <> 'outcome'),
      started_at))
    WHERE status = 'abandoned' AND outcome_reason LIKE 'superseded:%'
      AND finished_at = (SELECT MAX(s.created_at) FROM run_stages s
                         WHERE s.run_id = runs.id AND s.stage = 'outcome')
  `);
}
