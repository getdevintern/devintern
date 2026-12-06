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
