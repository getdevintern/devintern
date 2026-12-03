/**
 * Durable mutations for one ad-hoc task row: pending cancel, running cancel,
 * cancellation state, and the audited pending edit.
 *
 * Split from `injected-tasks.ts` so the store module stays within its size
 * budget. The class works on a caller-owned connection and row decoder, so it
 * has no dependency cycle back to the store.
 */

import type { Database } from "bun:sqlite";

import type { AgentSelection } from "../agent/selection";
import type { DependencyMode } from "../dependencies/gate";
import { isDependencyMode } from "../dependencies/gate";
import { decodeAgentSelection } from "./injected-task-files";
import { notifyInjectedTaskExhausted } from "../notifications/run-rules";
import type {
  InjectedCancelActor,
  InjectedCancelOutcome,
  InjectedDependencyState,
  InjectedTask,
} from "./injected-tasks";

/** Result of editing a still-pending task (`worker task update`). */
export type InjectedTaskUpdateOutcome =
  | "updated"
  | "claimed_elsewhere"
  | "changed"
  | "already_finished"
  | "not_found";

export interface InjectedTaskUpdateResult {
  outcome: InjectedTaskUpdateOutcome;
  /** The row after the attempt; unset only for `not_found`. */
  task?: InjectedTask;
}

/** Fields an edit may change; undefined keeps the row's current value. */
export interface InjectedTaskUpdateInput {
  title?: string;
  body?: string;
  /** Absolute replacement dependency list (already validated). */
  dependsOn?: string[];
  dependencyMode?: DependencyMode;
  /** `null` clears the verdict; undefined keeps it. */
  dependencyState?: InjectedDependencyState | null;
  dependencyReason?: string | null;
  /** Harness/model/effort fields to change; omitted fields keep their column. */
  agent?: AgentSelection;
  /** Who accepted the edit (audit). */
  actor: string;
  /**
   * Edit revision the change was computed from. Another edit since then
   * fails the compare-and-set with `changed` instead of overwriting it.
   */
  expectedEditCount?: number;
  now?: number;
}

/** One recorded edit of a pending task. */
export interface InjectedTaskEdit {
  id: number;
  taskKey: string;
  actor: string;
  editedAt: number;
  previousTitle: string;
  previousBody: string;
  previousDependsOn: string[];
  previousDependencyMode?: DependencyMode;
  previousAgent?: AgentSelection;
}

/** Deferral budget and backoff applied by {@link InjectedTaskControls.defer}. */
export interface DeferInjectedTaskOptions {
  maxDeferrals: number;
  backoffMs: (deferCount: number) => number;
  exhaustedMessage: string;
  now?: number;
}

/** Who cancels a row, with an optional note and clock. */
export interface InjectedCancelOptions {
  actor: InjectedCancelActor;
  reason?: string;
  now?: number;
}

/** Result of cancelling a pending row. */
export interface InjectedCancelResult {
  outcome: InjectedCancelOutcome;
  task?: InjectedTask;
}

/** Outcome of cancelling a running row by key without a live worker. */
export interface InjectedRunningCancelResult {
  outcome: InjectedCancelOutcome | "not_running";
  task?: InjectedTask;
}

interface ControlRow {
  id: number;
  task_key: string;
  status: string;
  title: string;
  body: string;
  edit_count: number | null;
  depends_on: string | null;
  dependency_mode: string | null;
  agent_harness: string | null;
  agent_model: string | null;
  agent_effort: string | null;
  [column: string]: unknown;
}

interface EditRow {
  id: number;
  task_key: string;
  actor: string;
  edited_at: number;
  previous_title: string;
  previous_body: string;
  previous_depends_on: string | null;
  previous_dependency_mode: string | null;
  previous_agent_harness: string | null;
  previous_agent_model: string | null;
  previous_agent_effort: string | null;
}

/** Decode the stored dependency list; a malformed value reads as none. */
function parseDependsOn(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === "string" && key !== "")
      : [];
  } catch {
    return [];
  }
}

/** Decode one edit row. */
function rowToEdit(row: EditRow): InjectedTaskEdit {
  const previousAgent = decodeAgentSelection(
    row.previous_agent_harness,
    row.previous_agent_model,
    row.previous_agent_effort,
  ).agent;
  return {
    id: row.id,
    taskKey: row.task_key,
    actor: row.actor,
    editedAt: row.edited_at,
    previousTitle: row.previous_title,
    previousBody: row.previous_body,
    previousDependsOn: parseDependsOn(row.previous_depends_on),
    previousDependencyMode: isDependencyMode(row.previous_dependency_mode)
      ? row.previous_dependency_mode
      : undefined,
    ...(previousAgent ? { previousAgent } : {}),
  };
}

/** Durable row mutations, over a caller-owned connection. */
export class InjectedTaskControls {
  constructor(
    private readonly db: Database,
    private readonly toTask: (row: never) => InjectedTask,
  ) {}

  private task(row: ControlRow | null | undefined): InjectedTask | undefined {
    return row ? this.toTask(row as never) : undefined;
  }

  /** Withdraw a `pending` row before the worker claims it. */
  cancel(
    taskKey: string,
    options: { actor: InjectedCancelActor; reason?: string; now?: number },
  ): InjectedCancelResult {
    const reason = options.reason?.trim() ? options.reason.trim() : null;
    return this.db
      .transaction((): InjectedCancelResult => {
        const cancelled = this.db
          .query(
            `UPDATE injected_tasks
             SET status = 'cancelled', finished_at = ?, cancelled_by = ?, cancel_reason = ?,
                 child_pid = NULL, child_started_at = NULL
             WHERE task_key = ? AND status = 'pending'
             RETURNING *`,
          )
          .get(options.now ?? Date.now(), options.actor, reason, taskKey) as ControlRow | null;
        if (cancelled) return { outcome: "cancelled", task: this.task(cancelled) };
        const current = this.db
          .query("SELECT * FROM injected_tasks WHERE task_key = ?")
          .get(taskKey) as ControlRow | null;
        if (!current) return { outcome: "not_found" };
        switch (current.status) {
          case "cancelled":
            return { outcome: "already_cancelled", task: this.task(current) };
          case "pending":
          case "running":
            return { outcome: "already_started", task: this.task(current) };
          default:
            return { outcome: "already_finished", task: this.task(current) };
        }
      })
      .immediate();
  }

  /** SQL assignments and binds for one edit (kept out of the CAS branch chain). */
  private updateAssignments(
    row: ControlRow,
    input: InjectedTaskUpdateInput,
    now: number,
  ): { sets: string[]; values: Array<string | number | null> } {
    const sets: string[] = [
      "edit_count = edit_count + 1",
      "last_edited_by = ?",
      "last_edited_at = ?",
    ];
    const values: Array<string | number | null> = [input.actor, now];
    if (input.title !== undefined) {
      sets.push("title = ?");
      values.push(input.title);
    }
    if (input.body !== undefined) {
      sets.push("body = ?");
      values.push(input.body);
    }
    if (input.dependsOn !== undefined || input.dependencyMode !== undefined) {
      const dependsOn = input.dependsOn ?? parseDependsOn(row.depends_on);
      sets.push("depends_on = ?", "dependency_mode = ?");
      values.push(
        dependsOn.length > 0 ? JSON.stringify(dependsOn) : null,
        dependsOn.length > 0 ? (input.dependencyMode ?? row.dependency_mode ?? "merged") : null,
      );
    }
    if (input.dependencyState !== undefined) {
      sets.push("dependency_state = ?", "dependency_reason = ?");
      values.push(
        input.dependencyState,
        input.dependencyState === null ? null : (input.dependencyReason ?? null),
      );
    }
    for (const field of ["harness", "model", "effort"] as const) {
      const value = input.agent?.[field];
      if (value !== undefined) {
        sets.push(`agent_${field} = ?`);
        values.push(value);
      }
    }
    return { sets, values };
  }

  /** Write the audit row for an accepted edit. */
  private recordEdit(row: ControlRow, input: InjectedTaskUpdateInput, now: number): void {
    this.db
      .query(
        `INSERT INTO injected_task_edits
           (task_key, actor, edited_at, previous_title, previous_body, previous_depends_on,
            previous_dependency_mode, previous_agent_harness, previous_agent_model,
            previous_agent_effort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.task_key,
        input.actor,
        now,
        row.title,
        row.body,
        row.depends_on ?? null,
        row.dependency_mode ?? null,
        row.agent_harness ?? null,
        row.agent_model ?? null,
        row.agent_effort ?? null,
      );
  }

  /** Edit a still-pending row with a compare-and-set on its edit revision. */
  updatePending(taskKey: string, input: InjectedTaskUpdateInput): InjectedTaskUpdateResult {
    const now = input.now ?? Date.now();
    return this.db
      .transaction((): InjectedTaskUpdateResult => {
        const row = this.db
          .query("SELECT * FROM injected_tasks WHERE task_key = ?")
          .get(taskKey) as ControlRow | null;
        if (!row) return { outcome: "not_found" };
        if (row.status !== "pending") {
          return {
            outcome: row.status === "running" ? "claimed_elsewhere" : "already_finished",
            task: this.task(row),
          };
        }
        if (
          input.expectedEditCount !== undefined &&
          (row.edit_count ?? 0) !== input.expectedEditCount
        ) {
          return { outcome: "changed", task: this.task(row) };
        }
        const { sets, values } = this.updateAssignments(row, input, now);
        const updated = this.db
          .query(
            `UPDATE injected_tasks SET ${sets.join(", ")}
             WHERE id = ? AND status = 'pending' AND edit_count = ?
             RETURNING *`,
          )
          .get(
            ...values,
            row.id,
            input.expectedEditCount ?? row.edit_count ?? 0,
          ) as ControlRow | null;
        if (!updated) {
          const current = this.db
            .query("SELECT * FROM injected_tasks WHERE id = ?")
            .get(row.id) as ControlRow | null;
          if (!current) return { outcome: "not_found" };
          if (current.status === "pending") return { outcome: "changed", task: this.task(current) };
          return {
            outcome: current.status === "running" ? "claimed_elsewhere" : "already_finished",
            task: this.task(current),
          };
        }
        this.recordEdit(row, input, now);
        return { outcome: "updated", task: this.task(updated) };
      })
      .immediate();
  }

  /** Recorded edits of one task, newest first. */
  listEdits(taskKey: string, limit = 50): InjectedTaskEdit[] {
    // A read-only store (the dashboard GET path) skips schema initialisation,
    // so a workspace database created before edit history existed has no
    // `injected_task_edits` table. That is an empty history, not an error.
    const table = this.db
      .query("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("injected_task_edits") as { one: number } | null;
    if (!table) return [];
    const rows = this.db
      .query(
        `SELECT * FROM injected_task_edits WHERE task_key = ?
         ORDER BY edited_at DESC, id DESC LIMIT ?`,
      )
      .all(taskKey, limit) as EditRow[];
    return rows.map(rowToEdit);
  }

  /** Running rows with a cancellation in flight, oldest request first. */
  listCancelling(limit = 50): InjectedTask[] {
    const rows = this.db
      .query(
        `SELECT * FROM injected_tasks
         WHERE status = 'running' AND cancel_requested_at IS NOT NULL
         ORDER BY cancel_requested_at ASC, id ASC LIMIT ?`,
      )
      .all(limit) as ControlRow[];
    return rows.map((row) => this.task(row)!);
  }

  /**
   * Record a cancellation request on a running row. The first request's time
   * and actor are kept; the latest reason wins. `cancel_reason` doubles as the
   * pending request's note until the row settles.
   */
  markCancelRequested(
    taskKey: string,
    actor: InjectedCancelActor,
    now: number = Date.now(),
    reason?: string,
  ): InjectedTask | null {
    const note = reason?.trim() ? reason.trim() : null;
    const row = this.db
      .query(
        `UPDATE injected_tasks
         SET cancel_requested_at = COALESCE(cancel_requested_at, ?),
             cancel_requested_by = COALESCE(cancel_requested_by, ?),
             cancel_reason = COALESCE(?, cancel_reason)
         WHERE task_key = ? AND status = 'running'
         RETURNING *`,
      )
      .get(now, actor, note, taskKey) as ControlRow | null;
    return this.task(row) ?? null;
  }

  /** Settle a running row `cancelled` after its child stopped. */
  finishCancelled(
    id: number,
    options: { actor: InjectedCancelActor; reason?: string; now?: number },
  ): InjectedTask | null {
    const reason = options.reason?.trim() ? options.reason.trim() : null;
    const row = this.db
      .query(
        `UPDATE injected_tasks
         SET status = 'cancelled', finished_at = ?, cancelled_by = ?, cancel_reason = ?,
             child_pid = NULL, child_started_at = NULL, cancel_requested_at = NULL,
             cancel_requested_by = NULL
         WHERE id = ? AND status = 'running'
         RETURNING *`,
      )
      .get(options.now ?? Date.now(), options.actor, reason, id) as ControlRow | null;
    return this.task(row) ?? null;
  }

  /** Cancel a running row by key without a live worker (a stale pid). */
  cancelRunning(
    taskKey: string,
    options: { actor: InjectedCancelActor; reason?: string; now?: number },
  ): InjectedRunningCancelResult {
    const reason = options.reason?.trim() ? options.reason.trim() : null;
    return this.db
      .transaction((): InjectedRunningCancelResult => {
        const row = this.db
          .query("SELECT * FROM injected_tasks WHERE task_key = ?")
          .get(taskKey) as ControlRow | null;
        if (!row) return { outcome: "not_found" };
        if (row.status === "pending") return { outcome: "not_running", task: this.task(row) };
        if (row.status === "cancelled") {
          return { outcome: "already_cancelled", task: this.task(row) };
        }
        if (row.status !== "running") {
          return { outcome: "already_finished", task: this.task(row) };
        }
        const updated = this.db
          .query(
            `UPDATE injected_tasks
             SET status = 'cancelled', finished_at = ?, cancelled_by = ?, cancel_reason = ?,
                 child_pid = NULL, child_started_at = NULL, cancel_requested_at = NULL,
                 cancel_requested_by = NULL
             WHERE id = ? AND status = 'running'
             RETURNING *`,
          )
          .get(options.now ?? Date.now(), options.actor, reason, row.id) as ControlRow | null;
        return updated
          ? { outcome: "cancelled", task: this.task(updated) }
          : { outcome: "already_finished", task: this.task(row) };
      })
      .immediate();
  }
  /** Requeue a deferred run with backoff, or settle it `failed` once exhausted. */
  defer(
    id: number,
    options: DeferInjectedTaskOptions,
  ): { task: InjectedTask; requeued: boolean } | null {
    const now = options.now ?? Date.now();
    const row = this.db
      .query("SELECT * FROM injected_tasks WHERE id = ?")
      .get(id) as ControlRow | null;
    if (!row || row.status !== "running") return null;
    const deferCount = ((row.defer_count as number | null) ?? 0) + 1;
    if (deferCount >= options.maxDeferrals) {
      const failed = this.db
        .query(
          `UPDATE injected_tasks
           SET status = 'failed', message = ?, finished_at = ?, defer_count = ?,
               not_before = NULL, child_pid = NULL, child_started_at = NULL
           WHERE id = ? AND status = 'running'
           RETURNING *`,
        )
        .get(options.exhaustedMessage, now, deferCount, id) as ControlRow | null;
      if (!failed) return null;
      notifyInjectedTaskExhausted(this.db, failed.task_key, options.exhaustedMessage);
      return { task: this.task(failed)!, requeued: false };
    }
    const requeued = this.db
      .query(
        `UPDATE injected_tasks
         SET status = 'pending', started_at = NULL, defer_count = ?, not_before = ?,
             child_pid = NULL, child_started_at = NULL
         WHERE id = ? AND status = 'running'
         RETURNING *`,
      )
      .get(deferCount, now + Math.max(0, options.backoffMs(deferCount)), id) as ControlRow | null;
    return requeued ? { task: this.task(requeued)!, requeued: true } : null;
  }
}
