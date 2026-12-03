/**
 * Finalize a task's latest run after its task was cancelled.
 *
 * Kept beside the run store so `run-recorder.ts` stays within its size budget.
 * The queue row is authoritative for the task; this only stops a cancelled
 * attempt from remaining `in_progress`/`deferred` (or from keeping an
 * interruption failure that the cancellation caused). Branch and worktree
 * columns are never touched, so the task remains resumable.
 */

import type { Database } from "bun:sqlite";

export interface CancelRunOutcomeOptions {
  reason: string;
  /** Claim start (epoch ms); an older run belongs to a previous attempt. */
  notBefore?: number;
  now?: number;
}

export function cancelRunForTask(
  db: Database,
  taskKey: string,
  options: CancelRunOutcomeOptions,
): number | null {
  return db
    .transaction((): number | null => {
      const latest = db
        .query(
          `SELECT id, status, started_at FROM runs WHERE task_key = ?
           ORDER BY started_at DESC, id DESC LIMIT 1`,
        )
        .get(taskKey) as { id: number; status: string; started_at: number } | null;
      if (!latest) return null;
      if (options.notBefore !== undefined && latest.started_at < options.notBefore) return null;
      if (latest.status === "succeeded") return null;
      const result = db.run(
        `UPDATE runs SET status = 'abandoned', outcome_reason = ?, finished_at = ?,
           step_active = 0
         WHERE id = ? AND status IN ('in_progress', 'deferred', 'failed', 'escalated', 'abandoned')`,
        [options.reason, options.now ?? Date.now(), latest.id],
      );
      if (result.changes !== 1) return null;
      db.run(`DELETE FROM run_stages WHERE run_id = ? AND stage = 'outcome'`, [latest.id]);
      db.run(
        `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
         VALUES (?, 'outcome', 'abandoned', ?, NULL, ?)`,
        [latest.id, options.reason, options.now ?? Date.now()],
      );
      return latest.id;
    })
    .immediate();
}
