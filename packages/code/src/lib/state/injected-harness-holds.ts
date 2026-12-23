/**
 * Queue rows held for an agent harness that cannot run: the writes behind
 * `requeue(id, notBefore)` holds and `usage_limit_resume = "wait"` rows.
 */

import type { Database } from "bun:sqlite";

import { recordPlanTaskEvent } from "./plan-task-events";
import { rowToInjectedTask } from "./injected-task-row";
import type { InjectedTask, InjectedTaskRow } from "./injected-task-row";

export class InjectedHarnessHolds {
  constructor(private readonly db: Database) {}

  /** Pending rows whose `not_before` is a harness hold, not a backoff or retry time. */
  list(): InjectedTask[] {
    const rows = this.db
      .query("SELECT * FROM injected_tasks WHERE status = 'pending' AND harness_hold = 1")
      .all() as InjectedTaskRow[];
    return rows.map(rowToInjectedTask);
  }

  /** Move a hold to a changed window end, or release the row (`null`). */
  move(id: number, until: number | null): void {
    const row = this.db
      .query(
        `UPDATE injected_tasks
         SET not_before = ?, harness_hold = ?
         WHERE id = ? AND status = 'pending' AND harness_hold = 1
         RETURNING task_key`,
      )
      .get(until, until === null ? 0 : 1, id) as { task_key: string } | null;
    if (row && until !== null) {
      recordPlanTaskEvent(this.db, row.task_key, "task_usage_limited", { until });
    }
  }

  /**
   * Return a claimed task that waits for its harness's usage limit to reset
   * (`usage_limit_resume = "wait"`). No `not_before` is stored: the acquirer
   * holds the row while the window is open, so clearing the limit or switching
   * the setting back releases it. Uses none of the deferral budget.
   */
  requeueForUsageLimit(id: number, until: number): void {
    const row = this.db
      .query(
        `UPDATE injected_tasks
         SET status = 'pending', started_at = NULL, child_pid = NULL, child_started_at = NULL,
             not_before = NULL
         WHERE id = ? AND status = 'running'
         RETURNING task_key`,
      )
      .get(id) as { task_key: string } | null;
    if (row) recordPlanTaskEvent(this.db, row.task_key, "task_usage_limited", { until });
  }
}
