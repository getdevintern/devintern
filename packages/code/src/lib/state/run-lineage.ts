/**
 * Run lineage: which run a run came from, and what work it spawned.
 *
 * Two relations are recorded or derived:
 *
 * - `delegated`: an ad-hoc task enqueued by `devintern worker add` inside an
 *   agent run carries that run as `injected_tasks.parent_run_id`; the run
 *   outputs file also records it in `run_outputs` (kind `injected_task`),
 *   which outlives the settled queue row being pruned.
 * - `follow_up`: a run that acts on a PR opened earlier (CI fix, auto-merge,
 *   conflict resolution, review handling) is derived from the PR it names; its
 *   source is the earliest non-follow-up run on the same PR.
 *
 * Tracker tickets a run filed come from `run_outputs` (kind `tracker_issue`).
 * Every read is best-effort: a missing table (older DB) reads as no lineage.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { resolve } from "path";

import type { InjectedTaskStatus } from "./injected-tasks";
import { listRunOutputs } from "./run-outputs";
import { configureSqliteConnection, hasColumn } from "./sqlite";
import type { RunOrigin, RunRecord, RunStatus } from "./run-recorder";

/** How a run relates to its source run. */
export type LineageRelation = "delegated" | "follow_up";

/** The run a run was sourced from. */
export interface RunLineageParent {
  runId: number;
  origin: RunOrigin;
  status: RunStatus;
  relation: LineageRelation;
  automationId?: string;
  taskKey?: string;
  /** PR the follow-up acts on (`follow_up` only). */
  prNumber?: number;
  prUrl?: string;
}

/** An ad-hoc task the run delegated, with its latest run. */
export interface SpawnedDelegatedTask {
  kind: "delegated_task";
  /** `injected_tasks.id`. */
  id: number;
  taskKey: string;
  title?: string;
  /** Queue status; absent once the settled row was pruned. */
  status?: InjectedTaskStatus;
  latestRunId?: number;
  latestRunStatus?: RunStatus;
  prNumber?: number;
  prUrl?: string;
}

/** A tracker ticket the run filed. */
export interface SpawnedTrackerIssue {
  kind: "tracker_issue";
  key: string;
  tracker?: string;
  url?: string;
  title?: string;
}

/** A later run on the PR this run opened. */
export interface SpawnedFollowUpRun {
  kind: "follow_up_run";
  runId: number;
  origin: RunOrigin;
  status: RunStatus;
  startedAt: number;
}

export type SpawnedWork = SpawnedDelegatedTask | SpawnedTrackerIssue | SpawnedFollowUpRun;

/** `lineage` field of the run detail response. */
export interface RunLineage {
  parent: RunLineageParent | null;
  spawned: SpawnedWork[];
}

/** Origins that act on a PR an earlier run opened. */
export const FOLLOW_UP_ORIGINS: readonly RunOrigin[] = [
  "pr_mention",
  "ci_fix",
  "conflict_resolution",
  "auto_merge",
];

const FOLLOW_UP_SQL = FOLLOW_UP_ORIGINS.map((origin) => `'${origin}'`).join(", ");
const MAX_SPAWNED_PER_KIND = 100;
/**
 * Key prefix of ad-hoc tasks (`local-<slug>`). The outputs file is
 * agent-writable, so an `injected_task` record is only trusted for keys of
 * this shape: a forged record cannot claim a tracker run (`PROJ-1`).
 */
export const AD_HOC_KEY_PREFIX = "local-";

/** Handles the lineage query reads; both may be the same connection. */
export interface LineageDatabases {
  /** Holds `runs` and `run_outputs`. */
  runs: Database;
  /** Holds `injected_tasks` (the workspace queue DB). */
  queue: Database | null;
}

interface RunRow {
  id: number;
  origin: string;
  status: string;
  automation_id: string | null;
  task_key: string | null;
  pr_number: number | null;
  pr_url: string | null;
  started_at: number;
}

/** Run a read, mapping a missing table or transient error to a fallback. */
function attempt<T>(fallback: T, read: () => T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** Read from the queue DB, falling back when it is absent or the read fails. */
function queueRead<T>(dbs: LineageDatabases, fallback: T, read: (queue: Database) => T): T {
  const queue = dbs.queue;
  return queue ? attempt(fallback, () => read(queue)) : fallback;
}

function getRunRow(db: Database, id: number): RunRow | null {
  return attempt(
    null,
    () =>
      db
        .query(
          "SELECT id, origin, status, automation_id, task_key, pr_number, pr_url, started_at FROM runs WHERE id = ?",
        )
        .get(id) as RunRow | null,
  );
}

/** SQL predicate + params matching runs on the same PR as `run`, or null without one. */
function samePr(run: RunRecord): { where: string; params: Array<string | number> } | null {
  if (run.prUrl) return { where: "pr_url = ?", params: [run.prUrl] };
  if (run.repo && run.prNumber !== undefined) {
    return { where: "repo = ? AND pr_number = ?", params: [run.repo, run.prNumber] };
  }
  return null;
}

/** Earliest run on the PR that is not itself a follow-up: the run that opened it. */
function originatingRun(db: Database, run: RunRecord): RunRow | null {
  const pr = samePr(run);
  if (!pr) return null;
  return attempt(
    null,
    () =>
      db
        .query(
          `SELECT id, origin, status, automation_id, task_key, pr_number, pr_url, started_at
           FROM runs WHERE ${pr.where} AND origin NOT IN (${FOLLOW_UP_SQL})
           ORDER BY started_at, id LIMIT 1`,
        )
        .get(...pr.params) as RunRow | null,
  );
}

/** The run that opened a pull request. */
export interface PrOpener {
  id: number;
  origin: string;
  automationId: string | null;
  taskKey: string | null;
  startedAt: number;
}

/** {@link originatingRun} for many pull requests, by web URL; one without a recorded run is absent. */
export function originatingRunsByUrl(db: Database, urls: readonly string[]): Map<string, PrOpener> {
  const rows = attempt([], () => {
    // A database opened read-only may predate the column.
    const automationId = hasColumn(db, "runs", "automation_id") ? "automation_id" : "NULL";
    return db
      .query<PrOpener & { url: string }, [string]>(
        `SELECT id, origin, automationId, taskKey, startedAt, url FROM (
           SELECT id, origin, ${automationId} AS automationId, task_key AS taskKey,
             started_at AS startedAt, pr_url AS url,
             ROW_NUMBER() OVER (PARTITION BY pr_url ORDER BY started_at, id) AS position
           FROM runs
           WHERE pr_url IN (SELECT value FROM json_each(?)) AND origin NOT IN (${FOLLOW_UP_SQL})
         ) WHERE position = 1`,
      )
      .all(JSON.stringify(urls));
  });
  return new Map(rows.map(({ url, ...run }) => [url, run]));
}

function toParent(
  row: RunRow,
  relation: LineageRelation,
  pr?: { prNumber?: number; prUrl?: string },
): RunLineageParent {
  return {
    runId: row.id,
    origin: row.origin as RunOrigin,
    status: row.status as RunStatus,
    relation,
    ...(row.automation_id ? { automationId: row.automation_id } : {}),
    ...(row.task_key ? { taskKey: row.task_key } : {}),
    ...(pr?.prNumber !== undefined ? { prNumber: pr.prNumber } : {}),
    ...(pr?.prUrl ? { prUrl: pr.prUrl } : {}),
  };
}

/** A run as the lookup of who delegated its task needs it. */
export interface DelegatedRunRef {
  id: number;
  origin: string;
  taskKey: string;
  /** When given, a queue row or record from after the run started is about a later task. */
  startedAt?: number;
}

/** The run that delegated an ad-hoc task. */
export interface TaskDelegation {
  parentRunId: number;
  /** Who queued it (`injected_tasks.actor`); absent once the queue row was pruned. */
  actor?: string;
}

/** Rows by task key, in their order. */
function groupByKey<T extends { taskKey: string }>(rows: readonly T[]): Map<string, T[]> {
  const byKey = new Map<string, T[]>();
  for (const row of rows) byKey.set(row.taskKey, [...(byKey.get(row.taskKey) ?? []), row]);
  return byKey;
}

/**
 * The runs that delegated these runs' ad-hoc tasks, by run id. The queue row
 * is authoritative, including a row with no parent (a task added outside any
 * run); the agent-written outputs record is consulted only for an ad-hoc run
 * (`origin: "local"`, `local-…` key) whose row is absent (pruned). This is the
 * same rule `spawnedTasks` applies, so both sides of a link agree.
 */
export function delegationsOf(
  dbs: LineageDatabases,
  runs: readonly DelegatedRunRef[],
): Map<number, TaskDelegation> {
  const keys = JSON.stringify([...new Set(runs.map(({ taskKey }) => taskKey))]);
  const queued = groupByKey(
    queueRead(dbs, [], (queue) =>
      queue
        .query<
          { taskKey: string; parentRunId: number | null; actor: string; at: number },
          [string]
        >(
          `SELECT task_key AS taskKey, parent_run_id AS parentRunId, actor, created_at AS at
           FROM injected_tasks WHERE task_key IN (SELECT value FROM json_each(?)) ORDER BY id`,
        )
        .all(keys),
    ),
  );
  const recorded = groupByKey(
    attempt([], () =>
      dbs.runs
        .query<{ taskKey: string; parentRunId: number; at: number }, [string]>(
          `SELECT o.ref_key AS taskKey, o.run_id AS parentRunId, r.started_at AS at
           FROM run_outputs o JOIN runs r ON r.id = o.run_id
           WHERE o.kind = 'injected_task' AND o.ref_key IN (SELECT value FROM json_each(?))
           ORDER BY o.id`,
        )
        .all(keys),
    ),
  );
  const result = new Map<number, TaskDelegation>();
  for (const { id, origin, taskKey, startedAt } of runs) {
    const aboutRun = ({ at }: { at: number }) => startedAt === undefined || at <= startedAt;
    const row = queued.get(taskKey)?.find(aboutRun);
    if (row) {
      if (row.parentRunId !== null) {
        result.set(id, { parentRunId: row.parentRunId, actor: row.actor });
      }
      continue;
    }
    if (origin !== "local" || !taskKey.startsWith(AD_HOC_KEY_PREFIX)) continue;
    const records = recorded.get(taskKey)?.filter(aboutRun);
    // A pruned task's key can be used again: the last task before the run started is its own.
    const record = startedAt === undefined ? records?.[0] : records?.at(-1);
    if (record) result.set(id, { parentRunId: record.parentRunId });
  }
  return result;
}

function resolveParent(dbs: LineageDatabases, run: RunRecord): RunLineageParent | null {
  if (run.taskKey) {
    const { id, origin, taskKey } = run;
    const parentId = delegationsOf(dbs, [{ id, origin, taskKey }]).get(id)?.parentRunId;
    const parent =
      parentId !== undefined && parentId !== run.id ? getRunRow(dbs.runs, parentId) : null;
    if (parent) return toParent(parent, "delegated");
  }
  if (FOLLOW_UP_ORIGINS.includes(run.origin)) {
    const opener = originatingRun(dbs.runs, run);
    if (opener && opener.id !== run.id) {
      return toParent(opener, "follow_up", { prNumber: run.prNumber, prUrl: run.prUrl });
    }
  }
  return null;
}

interface InjectedRow {
  id: number;
  task_key: string;
  title: string;
  status: string;
}

interface InjectedParentRow extends InjectedRow {
  parent_run_id: number | null;
}

/**
 * Whether an `injected_task` outputs record counts as a task `runId` delegated.
 * The agent can write this record: only ad-hoc keys count, and never one the
 * queue says another run (or no run) delegated.
 *
 * @param queued - Queue row with the record's task key, when it still exists
 */
export function isDelegatedTaskRecord(
  record: { id: number; taskKey: string },
  runId: number,
  queued: { id: number; parentRunId: number | null } | undefined,
): boolean {
  if (!record.taskKey.startsWith(AD_HOC_KEY_PREFIX)) return false;
  return !queued || (queued.parentRunId === runId && queued.id === record.id);
}

function latestRunFor(db: Database, taskKey: string): Partial<SpawnedDelegatedTask> {
  const row = attempt(
    null,
    () =>
      db
        .query(
          `SELECT id, status, pr_number, pr_url FROM runs WHERE task_key = ?
           ORDER BY started_at DESC, id DESC LIMIT 1`,
        )
        .get(taskKey) as Pick<RunRow, "id" | "status" | "pr_number" | "pr_url"> | null,
  );
  if (!row) return {};
  return {
    latestRunId: row.id,
    latestRunStatus: row.status as RunStatus,
    ...(row.pr_number !== null ? { prNumber: row.pr_number } : {}),
    ...(row.pr_url ? { prUrl: row.pr_url } : {}),
  };
}

function spawnedTasks(dbs: LineageDatabases, runId: number): SpawnedDelegatedTask[] {
  const rows = queueRead<InjectedRow[]>(
    dbs,
    [],
    (queue) =>
      queue
        .query(
          `SELECT id, task_key, title, status FROM injected_tasks
           WHERE parent_run_id = ? ORDER BY id LIMIT ${MAX_SPAWNED_PER_KIND}`,
        )
        .all(runId) as InjectedRow[],
  );
  const byKey = new Map<string, SpawnedDelegatedTask>();
  for (const row of rows) {
    byKey.set(row.task_key, {
      kind: "delegated_task",
      id: row.id,
      taskKey: row.task_key,
      title: row.title,
      status: row.status as InjectedTaskStatus,
    });
  }
  // Outputs records keep the link after a settled queue row is pruned.
  for (const output of attempt([], () => listRunOutputs(dbs.runs, runId))) {
    const record = output.record;
    if (record.kind !== "injected_task" || byKey.has(record.taskKey)) continue;
    if (byKey.size >= MAX_SPAWNED_PER_KIND) break;
    const row = queueRead<InjectedParentRow | null>(
      dbs,
      null,
      (queue) =>
        queue
          .query(
            "SELECT id, task_key, title, status, parent_run_id FROM injected_tasks WHERE task_key = ?",
          )
          .get(record.taskKey) as InjectedParentRow | null,
    );
    const queued = row ? { id: row.id, parentRunId: row.parent_run_id } : undefined;
    if (!isDelegatedTaskRecord(record, runId, queued)) continue;
    byKey.set(record.taskKey, {
      kind: "delegated_task",
      id: row?.id ?? record.id,
      taskKey: record.taskKey,
      ...((row?.title ?? record.title) ? { title: row?.title ?? record.title } : {}),
      ...(row ? { status: row.status as InjectedTaskStatus } : {}),
    });
  }
  return [...byKey.values()].map((task) => ({ ...task, ...latestRunFor(dbs.runs, task.taskKey) }));
}

function spawnedTrackerIssues(db: Database, runId: number): SpawnedTrackerIssue[] {
  const issues: SpawnedTrackerIssue[] = [];
  for (const output of attempt([], () => listRunOutputs(db, runId))) {
    const record = output.record;
    if (record.kind !== "tracker_issue") continue;
    issues.push({
      kind: "tracker_issue",
      key: record.key,
      ...(record.tracker ? { tracker: record.tracker } : {}),
      ...(record.url ? { url: record.url } : {}),
      ...(record.title ? { title: record.title } : {}),
    });
  }
  return issues.slice(0, MAX_SPAWNED_PER_KIND);
}

/** Follow-up runs on the PR this run opened (only for the run that opened it). */
function spawnedFollowUps(db: Database, run: RunRecord): SpawnedFollowUpRun[] {
  if (FOLLOW_UP_ORIGINS.includes(run.origin)) return [];
  const pr = samePr(run);
  if (!pr || originatingRun(db, run)?.id !== run.id) return [];
  const rows = attempt(
    [],
    () =>
      db
        .query(
          `SELECT id, origin, status, started_at FROM runs
           WHERE ${pr.where} AND origin IN (${FOLLOW_UP_SQL}) AND id != ?
           ORDER BY started_at, id LIMIT ${MAX_SPAWNED_PER_KIND}`,
        )
        .all(...pr.params, run.id) as Array<
        Pick<RunRow, "id" | "origin" | "status" | "started_at">
      >,
  );
  return rows.map((row) => ({
    kind: "follow_up_run",
    runId: row.id,
    origin: row.origin as RunOrigin,
    status: row.status as RunStatus,
    startedAt: row.started_at,
  }));
}

/**
 * Lineage of one run: its source run and the work it spawned.
 *
 * @param dbs - Connections holding runs/outputs and the injected-task queue
 * @param run - The run to describe
 */
export function computeRunLineage(dbs: LineageDatabases, run: RunRecord): RunLineage {
  return {
    parent: resolveParent(dbs, run),
    spawned: [
      ...spawnedTasks(dbs, run.id),
      ...spawnedTrackerIssues(dbs.runs, run.id),
      ...spawnedFollowUps(dbs.runs, run),
    ],
  };
}

/**
 * Run `read` over read-only connections (dashboard GET path: never creates a
 * file or schema). A missing history database or a failed read gives `none`.
 *
 * @param historyDbPath - DB holding `runs` and `run_outputs`
 * @param queueDbPath - Workspace queue DB holding `injected_tasks`
 */
export function withLineageDatabases<T>(
  historyDbPath: string,
  queueDbPath: string,
  none: T,
  read: (dbs: LineageDatabases) => T,
): T {
  if (!existsSync(historyDbPath)) return none;
  let runs: Database | undefined;
  let queue: Database | undefined;
  try {
    runs = new Database(historyDbPath, { readonly: true });
    configureSqliteConnection(runs, { readonly: true });
    const shared = resolve(queueDbPath) === resolve(historyDbPath);
    if (!shared && existsSync(queueDbPath)) {
      queue = new Database(queueDbPath, { readonly: true });
      configureSqliteConnection(queue, { readonly: true });
    }
    return read({ runs, queue: shared ? runs : (queue ?? null) });
  } catch {
    return none;
  } finally {
    queue?.close();
    runs?.close();
  }
}

/**
 * Read a run's lineage; missing databases read as no lineage.
 *
 * @param historyDbPath - DB holding `runs` and `run_outputs`
 * @param queueDbPath - Workspace queue DB holding `injected_tasks`
 * @param run - The run to describe
 */
export function readRunLineage(
  historyDbPath: string,
  queueDbPath: string,
  run: RunRecord,
): RunLineage {
  return withLineageDatabases(historyDbPath, queueDbPath, { parent: null, spawned: [] }, (dbs) =>
    computeRunLineage(dbs, run),
  );
}
