/**
 * The runs of each automation in a stats window and the ad-hoc tasks they
 * delegated, for the stats by automation.
 */

import type { Database } from "bun:sqlite";

import {
  optionalNumber,
  optionalString,
  parseRowObject,
  requireNumber,
  requireString,
} from "./row-parse";
import { AD_HOC_KEY_PREFIX } from "./run-lineage";
import { parseRunOutputLine } from "./run-outputs";
import { isInterruptedByStop } from "./run-stats";
import { notTrialSql } from "./run-trial";

const CONTEXT = "automation work";

/** One scheduled or manual run of an automation. */
export interface AutomationRun {
  id: number;
  automationId: string;
  status: string;
  startedAt: number;
  /** Absent while the run is in progress. */
  finishedAt?: number;
  prUrl?: string;
}

/** An ad-hoc task and the run that delegated it. */
interface DelegatedTask {
  /** `injected_tasks.id`; never reused, unlike the key of a pruned task. */
  id: number;
  runId: number;
}

/** Runs of automations started at or after `since` (epoch ms), and their tasks. */
export interface AutomationWork {
  runs: AutomationRun[];
  /** Each task once. */
  tasks: DelegatedTask[];
}

function toRun(value: unknown): AutomationRun & { interrupted: boolean } {
  const row = parseRowObject(value, CONTEXT);
  const status = requireString(row, "status", CONTEXT);
  const finishedAt = optionalNumber(row, "finished_at", CONTEXT);
  const prUrl = optionalString(row, "pr_url", CONTEXT);
  return {
    id: requireNumber(row, "id", CONTEXT),
    automationId: requireString(row, "automation_id", CONTEXT),
    status,
    startedAt: requireNumber(row, "started_at", CONTEXT),
    ...(finishedAt !== undefined && status !== "in_progress" ? { finishedAt } : {}),
    ...(prUrl ? { prUrl } : {}),
    interrupted: isInterruptedByStop({
      status,
      clean_stop: optionalNumber(row, "clean_stop", CONTEXT) ?? null,
    }),
  };
}

/** Tasks the runs recorded in their outputs file; kept after the queue row is pruned. */
function recordedTasks(db: Database, runIds: string): DelegatedTask[] {
  const rows = db
    .query<{ run_id: number; data: string }, [string]>(
      `SELECT run_id, data FROM run_outputs
       WHERE kind = 'injected_task' AND run_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(runIds);
  return rows.flatMap(({ run_id: runId, data }) => {
    const parsed = parseRunOutputLine(data);
    // The agent can write this record, so only ad-hoc keys count, as in the run lineage.
    if (!parsed.ok || parsed.record.kind !== "injected_task") return [];
    return parsed.record.taskKey.startsWith(AD_HOC_KEY_PREFIX)
      ? [{ id: parsed.record.id, runId }]
      : [];
  });
}

/** Queue rows of these runs, and those with one of these ids whatever their parent. */
function queuedTasks(
  db: Database,
  runIds: string,
  taskIds: string,
): { id: number; runId: number | null }[] {
  try {
    return db
      .query<{ id: number; runId: number | null }, [string, string]>(
        `SELECT id, parent_run_id AS runId FROM injected_tasks
         WHERE parent_run_id IN (SELECT value FROM json_each(?))
           OR id IN (SELECT value FROM json_each(?))`,
      )
      .all(runIds, taskIds);
  } catch {
    // No ad-hoc task was ever queued here, or the table predates `parent_run_id`.
    return [];
  }
}

/** Tasks these runs delegated. The queue row, while it exists, decides whose task it is. */
function delegatedTasks(db: Database, runs: readonly AutomationRun[]): DelegatedTask[] {
  const known = new Set(runs.map(({ id }) => id));
  const runIds = JSON.stringify([...known]);
  const recorded = recordedTasks(db, runIds);
  const queued = queuedTasks(db, runIds, JSON.stringify(recorded.map(({ id }) => id)));
  const owners = new Map(queued.map(({ id, runId }) => [id, runId]));
  for (const { id, runId } of recorded) {
    if (!owners.has(id)) owners.set(id, runId);
  }
  return [...owners].flatMap(([id, runId]) =>
    runId !== null && known.has(runId) ? [{ id, runId }] : [],
  );
}

/**
 * Read the scheduled and manual runs of automations started at or after
 * `since`, oldest first. Runs a clean worker stop interrupted are left out, as
 * in the other rows of the stats: their work resumed in a new run. So are trials.
 */
export function readAutomationWork(db: Database, since: number): AutomationWork {
  const runs = db
    .query(
      `SELECT id, automation_id, status, started_at, finished_at, pr_url, clean_stop FROM runs
       WHERE origin IN ('scheduled', 'manual') AND automation_id <> '' AND started_at >= ?
         AND ${notTrialSql(db)}
       ORDER BY started_at, id`,
    )
    .all(since)
    .map(toRun)
    .flatMap(({ interrupted, ...run }) => (interrupted ? [] : [run]));
  return { runs, tasks: runs.length > 0 ? delegatedTasks(db, runs) : [] };
}
