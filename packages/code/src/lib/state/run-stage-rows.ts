/**
 * `run_stages` row writes for `RunStore` (see `run-recorder.ts`).
 *
 * Each stage row records when it was written (`created_at`) and, when the
 * caller knows it, when the stage's work began (`started_at`). The dashboard
 * orders the run timeline by the start, so a stage re-recorded at the end of a
 * run (implementation corrected by finalize) still shows where it ran.
 */

import type { Database } from "bun:sqlite";

/** Cap persisted stage detail; truncation cuts mid-JSON, so keep JSON details below it. */
export const MAX_DETAIL_LENGTH = 50_000;

/** One stage row to write; `stage` and `status` are validated by `RunStore`'s types. */
export interface StageRowInput {
  stage: string;
  status: string;
  summary?: string;
  /** JSON-stringified detail, truncated if huge. */
  detail?: string;
  /** Epoch ms when the stage's work began, when known. */
  startedAt?: number;
}

function insertRow(db: Database, runId: number, row: StageRowInput): void {
  db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      runId,
      row.stage,
      row.status,
      row.summary ?? null,
      row.detail ? row.detail.slice(0, MAX_DETAIL_LENGTH) : null,
      Date.now(),
      row.startedAt ?? null,
    ],
  );
}

/**
 * Append a stage row to a run.
 *
 * @param db - Writable queue-database connection
 * @param runId - Run id
 * @param row - Stage, outcome, summary, detail, and start
 */
export function appendStageRow(db: Database, runId: number, row: StageRowInput): void {
  insertRow(db, runId, row);
}

/**
 * Replace every row of a run's stage with one fresh row, in one transaction.
 *
 * The replacement keeps the earliest replaced row's start (or, for rows
 * written before starts were recorded, its creation time) unless the caller
 * passes `startedAt`, so a stage corrected at the end of a run still sorts
 * where its work began.
 *
 * @param db - Writable queue-database connection
 * @param runId - Run id
 * @param row - Corrected stage, outcome, summary, detail, and start
 */
export function replaceStageRows(db: Database, runId: number, row: StageRowInput): void {
  db.transaction(() => {
    const prior = db
      .query(
        `SELECT MIN(COALESCE(started_at, created_at)) AS started FROM run_stages
         WHERE run_id = ? AND stage = ?`,
      )
      .get(runId, row.stage) as { started: number | null } | null;
    db.run(`DELETE FROM run_stages WHERE run_id = ? AND stage = ?`, [runId, row.stage]);
    insertRow(db, runId, { ...row, startedAt: row.startedAt ?? prior?.started ?? undefined });
  })();
}

/**
 * Write a run's single terminal `outcome` stage, replacing any prior one.
 *
 * A run can be finished more than once: a retried base-sync, a late child
 * process that outlived a reap, or a manual recovery. Replacing the outcome
 * row instead of appending is what makes the write idempotent, so the
 * recorded terminal state converges on exactly one outcome however a prior
 * attempt was interrupted. Callers wrap this in the same transaction as the
 * `runs` update so a crash between the two writes cannot leave a terminal run
 * with a stale or missing outcome stage.
 *
 * @param db - Writable queue-database connection
 * @param runId - Run id
 * @param status - Terminal status
 * @param reason - Optional human-readable reason
 */
export function replaceOutcomeStage(
  db: Database,
  runId: number,
  status: string,
  reason?: string,
): void {
  db.run(`DELETE FROM run_stages WHERE run_id = ? AND stage = 'outcome'`, [runId]);
  db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
     VALUES (?, 'outcome', ?, ?, NULL, ?)`,
    [runId, status, reason ?? null, Date.now()],
  );
}
