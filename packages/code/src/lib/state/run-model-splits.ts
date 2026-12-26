/**
 * Tasks whose implementation model a split rule assigned, with the runs that
 * worked on them since, for the comparison of a split's models.
 */

import type { Database } from "bun:sqlite";

import type { RunModelRouting } from "../agent/model-routing";
import { optionalNumber, optionalString, parseRowObject, requireNumber } from "./row-parse";
import type { RowRecord } from "./row-parse";
import { modelRoutingFromRow } from "./run-model-routing";
import { readColumnNames } from "./worker-state-schema";
import { notTrialSql } from "./run-trial";

const CONTEXT = "model split tasks";

/** A run of a task since its model was assigned. */
export interface SplitTaskRun {
  id: number;
  status: string;
  /** The run names a pull request. */
  hasPr: boolean;
}

/** One task and the split decision that assigned its model. */
export interface SplitTask {
  decision: RunModelRouting;
  /** Oldest first, starting with the run that recorded the decision. */
  runs: SplitTaskRun[];
}

interface TaskRow {
  run: SplitTaskRun;
  startedAt: number;
  decision?: RunModelRouting;
}

/** Runs of one task agree on all of these; see `SAME_TASK` in `run-model-routing.ts`. */
function taskIdentity(row: RowRecord): string {
  return JSON.stringify([
    row.origin,
    row.task_key,
    row.tracker,
    row.team,
    row.repo,
    // Runs from before the ad-hoc task was queued belong to an older task with the same key.
    row.before_queued,
  ]);
}

function toTaskRow(row: RowRecord): TaskRow {
  const { modelRouting } = modelRoutingFromRow(row);
  return {
    run: {
      id: requireNumber(row, "id", CONTEXT),
      status: optionalString(row, "status", CONTEXT) ?? "",
      hasPr:
        Boolean(optionalString(row, "pr_url", CONTEXT)) ||
        optionalNumber(row, "pr_number", CONTEXT) !== undefined,
    },
    startedAt: requireNumber(row, "started_at", CONTEXT),
    ...(modelRouting ? { decision: modelRouting } : {}),
  };
}

/**
 * Tasks whose first routing decision was made by a split at or after `since`
 * (epoch ms). A later decision never moves a task to another model or rule, and
 * a task that a fixed rule sent to its model first was not part of the split.
 */
export function listSplitTasks(db: Database, since: number): SplitTask[] {
  // A database opened read-only may predate the columns.
  if (!readColumnNames(db, "runs").includes("model_split")) return [];
  const queued = readColumnNames(db, "injected_tasks").includes("created_at");
  const rows = db
    .query(
      `SELECT r.id, r.status, r.started_at, r.pr_number, r.pr_url, r.origin, r.task_key,
         r.tracker, r.team, r.repo, r.model_rule, r.model_choice, r.model_harness, r.model_split,
         ${queued ? "r.origin = 'local' AND r.started_at < q.created_at" : "NULL"} AS before_queued
       FROM runs r ${queued ? "LEFT JOIN injected_tasks q ON q.task_key = r.task_key" : ""}
       WHERE r.task_key IN (SELECT task_key FROM runs WHERE model_split IS NOT NULL)
         AND ${notTrialSql(db, "r")}
       ORDER BY r.id`,
    )
    .all();
  const tasks = new Map<string, TaskRow[]>();
  for (const value of rows) {
    const row = parseRowObject(value, CONTEXT);
    const key = taskIdentity(row);
    const runs = tasks.get(key) ?? [];
    runs.push(toTaskRow(row));
    tasks.set(key, runs);
  }
  return [...tasks.values()].flatMap((runs): SplitTask[] => {
    const first = runs.findIndex(({ decision }) => decision);
    const { decision, startedAt } = runs[first] ?? {};
    if (!decision?.split || startedAt === undefined || startedAt < since) return [];
    return [{ decision, runs: runs.slice(first).map(({ run }) => run) }];
  });
}
