/** Returning a settled ad-hoc task to the queue. */

import type { Database } from "bun:sqlite";

import { isTrialRun, TRIAL_DELEGATION_REFUSAL } from "../automation/trial-env";
import { insertTaskMessage, lastStopReason } from "./injected-task-messages";
import type { InjectedTaskReply } from "./injected-task-messages";
import { rowToInjectedTask } from "./injected-task-row";
import type { InjectedTask, InjectedTaskRow } from "./injected-task-row";

export interface RequeueSettledOptions {
  includeCancelled?: boolean;
  /** Hold the retry until then (epoch ms). */
  notBefore?: number;
  /** Saved only when the row was re-queued. */
  reply?: InjectedTaskReply;
}

/** {@link InjectedTaskStore.requeueSettled}. Throws inside an automation trial. */
export function requeueSettledTask(
  db: Database,
  taskKey: string,
  options: RequeueSettledOptions,
): InjectedTask | null {
  if (isTrialRun()) throw new Error(TRIAL_DELEGATION_REFUSAL);
  const statuses = options.includeCancelled ? "'done','failed','cancelled'" : "'done','failed'";
  const tx = db.transaction(() => {
    const stopReason = options.reply && lastStopReason(db, taskKey);
    const row = db
      .query(
        `UPDATE injected_tasks
         SET status = 'pending', started_at = NULL, finished_at = NULL, message = NULL,
             auto_resume_count = 0, defer_count = 0, not_before = ?, harness_hold = 0,
             cancelled_by = NULL, cancel_reason = NULL, cancel_requested_at = NULL,
             cancel_requested_by = NULL
         WHERE task_key = ? AND status IN (${statuses})
         RETURNING *`,
      )
      .get(options.notBefore ?? null, taskKey) as InjectedTaskRow | null;
    if (row) db.run("DELETE FROM injected_task_thread_reports WHERE task_id = ?", [row.id]);
    if (row && options.reply) insertTaskMessage(db, taskKey, options.reply, stopReason);
    return row ? rowToInjectedTask(row) : null;
  });
  return tx.immediate();
}
