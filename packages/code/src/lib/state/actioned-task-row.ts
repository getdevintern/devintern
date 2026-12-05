/**
 * The `actioned_tasks` row ({@link ActionedTask}) and its decoding from SQLite.
 * Split out of `worker-state.ts` (the store), which re-exports the type.
 */

import {
  optionalNumber,
  optionalString,
  parseRowObject,
  requireNumber,
  requireString,
} from "./row-parse";

/**
 * A ticket that already produced a PR.
 *
 * `signal` digests the human-editable fields (summary, description, status,
 * labels) observed immediately after the worker's own post-PR writes, so the
 * worker's own comment/transition does not look like a change and re-arm the
 * ticket. Any later change by a person yields a different signal.
 *
 * `verified` is false when the signal was recorded from a fallback snapshot
 * because the tracker read failed; the gate keeps such a record suppressed
 * until a successful read refreshes it.
 *
 * `updatedStamp` is the tracker's `updated` value observed at the last
 * successful read. The gate compares a sweep's `updated` against it to skip
 * the per-ticket tracker read; persisting it lets that cache survive restarts.
 */
export interface ActionedTask {
  taskKey: string;
  signal: string;
  verified: boolean;
  updatedStamp: string | null;
  pending: boolean;
  fallbackSnapshot: string | null;
  transitioned: boolean;
  transitionStatus: string | null;
  actionedAt: number;
}

/** Parse one `actioned_tasks` row read from SQLite into an {@link ActionedTask}. */
export function parseActionedTaskRow(row: unknown): ActionedTask {
  const record = parseRowObject(row, "actioned_tasks row");
  return {
    taskKey: requireString(record, "task_key", "actioned_tasks row"),
    signal: requireString(record, "signal", "actioned_tasks row"),
    verified: optionalNumber(record, "verified", "actioned_tasks row") !== 0,
    updatedStamp: optionalString(record, "updated_stamp", "actioned_tasks row") ?? null,
    pending: optionalNumber(record, "pending", "actioned_tasks row") === 1,
    fallbackSnapshot: optionalString(record, "fallback_snapshot", "actioned_tasks row") ?? null,
    transitioned: optionalNumber(record, "transitioned", "actioned_tasks row") === 1,
    transitionStatus: optionalString(record, "transition_status", "actioned_tasks row") ?? null,
    actionedAt: requireNumber(record, "actioned_at", "actioned_tasks row"),
  };
}
