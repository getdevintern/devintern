/**
 * Plan events for ad-hoc task state changes: the single hook the queue store
 * calls wherever an injected task starts, settles, is deferred or cancelled.
 * The plan supervisor reads these events; nothing here decides what to do.
 */

import type { Database } from "bun:sqlite";

/** Event kinds recorded when a plan task changes state (`actor` is `worker`). */
export const PLAN_TASK_EVENT_KINDS = [
  "task_started",
  "task_succeeded",
  "task_failed",
  "task_deferred",
  "task_blocked",
  "task_usage_limited",
  "task_cancelled",
  "task_interrupted",
] as const;

export type PlanTaskEventKind = (typeof PLAN_TASK_EVENT_KINDS)[number];

/** Whether a stored event kind is one of {@link PLAN_TASK_EVENT_KINDS}. */
export function isPlanTaskEventKind(kind: string): kind is PlanTaskEventKind {
  return (PLAN_TASK_EVENT_KINDS as readonly string[]).includes(kind);
}

/**
 * Record `kind` on the plan the ad-hoc task belongs to; a task of no plan, or
 * a database without plan tables, records nothing. Never throws: a plan event
 * must not fail the queue write it observes.
 *
 * @param db - Writable workspace DB connection
 * @param taskKey - The ad-hoc task that changed state
 * @param detail - What to tell the supervisor (message, deferral count, until)
 */
export function recordPlanTaskEvent(
  db: Database,
  taskKey: string,
  kind: PlanTaskEventKind,
  detail: Record<string, unknown> = {},
  now: number = Date.now(),
): void {
  try {
    const row = db
      .query("SELECT plan_id, local_id FROM plan_tasks WHERE task_key = ?")
      .get(taskKey) as { plan_id: string; local_id: string } | null;
    if (!row) return;
    db.run(
      "INSERT INTO plan_events (plan_id, at, kind, actor, detail) VALUES (?, ?, ?, 'worker', ?)",
      [row.plan_id, now, kind, JSON.stringify({ ...detail, taskKey, localId: row.local_id })],
    );
  } catch {
    // No plan tables yet, or a locked database: the queue write stands.
  }
}

/** Recorded when a fix round finished on a plan task's pull request. */
export const PLAN_PR_UPDATED_EVENT = "task_pr_updated";

/**
 * When `runId` is a successful fix round (review feedback, CI fix, conflict
 * resolution) on the pull request of a plan task, record that on the plan: the
 * branch may have moved. Never throws, like {@link recordPlanTaskEvent}.
 *
 * @param db - Writable workspace DB connection
 */
export function recordPlanPrUpdate(db: Database, runId: number, now: number = Date.now()): void {
  try {
    const rows = db
      .query(
        `SELECT DISTINCT pt.plan_id, pt.local_id, pt.task_key, fix.pr_url
         FROM runs fix
         JOIN runs opened ON opened.pr_url = fix.pr_url
         JOIN plan_tasks pt ON pt.task_key = opened.task_key
         WHERE fix.id = ? AND fix.status = 'succeeded'
           AND fix.origin IN ('pr_mention', 'ci_fix', 'conflict_resolution')`,
      )
      .all(runId) as Array<{ plan_id: string; local_id: string; task_key: string; pr_url: string }>;
    for (const row of rows) {
      db.run(
        "INSERT INTO plan_events (plan_id, at, kind, actor, detail) VALUES (?, ?, ?, 'worker', ?)",
        [
          row.plan_id,
          now,
          PLAN_PR_UPDATED_EVENT,
          JSON.stringify({ taskKey: row.task_key, localId: row.local_id, prUrl: row.pr_url }),
        ],
      );
    }
  } catch {
    // No plan tables yet, or a locked database: the run's finish stands.
  }
}
