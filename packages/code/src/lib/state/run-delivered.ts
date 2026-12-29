/**
 * What each run of a list delivered besides a pull request: ad-hoc tasks it
 * started, tracker tickets it filed, suggestions it left. The counts follow the
 * run page (`run-lineage.ts`, `run-suggestions.ts`), read for all runs at once
 * because the runs list is polled.
 */

import type { Database } from "bun:sqlite";

import { isDelegatedTaskRecord, withLineageDatabases } from "./run-lineage";
import type { LineageDatabases } from "./run-lineage";
import { parseRunOutputLine } from "./run-outputs";
import type { RunOutputRecord } from "./run-outputs";

/** Counts of delivered work; a zero count is left out. */
export interface RunDelivered {
  tasks?: number;
  tickets?: number;
  /** All suggestions of the run, whatever became of them. */
  suggestions?: number;
}

interface QueuedTask {
  id: number;
  taskKey: string;
  parentRunId: number | null;
}

/** Rows of one read; a table or column an older database lacks reads as none. */
function rowsOrNone<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch {
    return [];
  }
}

function outputRecords(db: Database, runIds: string): { runId: number; record: RunOutputRecord }[] {
  const rows = rowsOrNone(() =>
    db
      .query<{ run_id: number; data: string }, [string]>(
        "SELECT run_id, data FROM run_outputs WHERE run_id IN (SELECT value FROM json_each(?))",
      )
      .all(runIds),
  );
  return rows.flatMap(({ run_id: runId, data }) => {
    const parsed = parseRunOutputLine(data);
    return parsed.ok ? [{ runId, record: parsed.record }] : [];
  });
}

/** Queue rows these runs delegated, and those with one of these keys whatever their parent. */
function queuedTasks(queue: Database | null, runIds: string, taskKeys: string): QueuedTask[] {
  if (!queue) return [];
  return rowsOrNone(() =>
    queue
      .query<QueuedTask, [string, string]>(
        `SELECT id, task_key AS taskKey, parent_run_id AS parentRunId FROM injected_tasks
         WHERE parent_run_id IN (SELECT value FROM json_each(?))
           OR task_key IN (SELECT value FROM json_each(?))`,
      )
      .all(runIds, taskKeys),
  );
}

function suggestionCounts(db: Database, runIds: string): { runId: number; count: number }[] {
  return rowsOrNone(() =>
    db
      .query<{ runId: number; count: number }, [string]>(
        `SELECT run_id AS runId, COUNT(*) AS count FROM run_suggestions
         WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id`,
      )
      .all(runIds),
  );
}

/**
 * Count the delivered work of each run, in a fixed number of queries.
 *
 * @returns Only the runs that delivered something
 */
function countDelivered(
  dbs: LineageDatabases,
  runIds: readonly number[],
): Map<number, RunDelivered> {
  const ids = JSON.stringify(runIds);
  const outputs = outputRecords(dbs.runs, ids);
  const recordedKeys = outputs.flatMap(({ record }) =>
    record.kind === "injected_task" ? [record.taskKey] : [],
  );
  const queued = queuedTasks(dbs.queue, ids, JSON.stringify(recordedKeys));
  const queuedByKey = new Map(queued.map((task) => [task.taskKey, task]));

  const listed = new Set(runIds);
  // Keyed by task, so one present in the queue and in the outputs counts once.
  const tasks = new Map<number, Set<string>>();
  const addTask = (runId: number, taskKey: string) => {
    const keys = tasks.get(runId) ?? new Set<string>();
    tasks.set(runId, keys.add(taskKey));
  };
  for (const { parentRunId, taskKey } of queued) {
    if (parentRunId !== null && listed.has(parentRunId)) addTask(parentRunId, taskKey);
  }

  const delivered = new Map<number, RunDelivered>();
  const add = (runId: number, kind: keyof RunDelivered, count: number) => {
    const counts = delivered.get(runId) ?? {};
    delivered.set(runId, { ...counts, [kind]: (counts[kind] ?? 0) + count });
  };
  for (const { runId, record } of outputs) {
    if (record.kind === "tracker_issue") add(runId, "tickets", 1);
    else if (isDelegatedTaskRecord(record, runId, queuedByKey.get(record.taskKey))) {
      addTask(runId, record.taskKey);
    }
  }
  for (const [runId, keys] of tasks) add(runId, "tasks", keys.size);
  for (const { runId, count } of suggestionCounts(dbs.runs, ids)) add(runId, "suggestions", count);
  return delivered;
}

/**
 * Read the delivered work of these runs; missing databases read as none.
 *
 * @param historyDbPath - DB holding `run_outputs` and `run_suggestions`
 * @param queueDbPath - Workspace queue DB holding `injected_tasks`
 */
export function readRunsDelivered(
  historyDbPath: string,
  queueDbPath: string,
  runIds: readonly number[],
): Map<number, RunDelivered> {
  if (runIds.length === 0) return new Map();
  return withLineageDatabases(historyDbPath, queueDbPath, new Map<number, RunDelivered>(), (dbs) =>
    countDelivered(dbs, runIds),
  );
}
