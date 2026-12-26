/**
 * What the advisor's checks read: one evaluation's view of the workspace
 * database (read-only) and its configured schedules.
 *
 * The database may be older than this version. A check names the columns it
 * needs with {@link AdvisorData.requireColumns}; a missing one means "unknown",
 * never zero.
 */

import type { Database } from "bun:sqlite";

import type { CronOrIntervalSchedule } from "../automation/config";
import { ESTIMATION_JOB_PREFIX } from "../automation/scheduled-jobs";
import { START_FAILURE_STAGE } from "../automation/start-failure";
import { listMergedPrUrls } from "../state/agent-pr-stats";
import { RunPrWorkReader } from "../state/run-pr-work";
import { notTrialSql } from "../state/run-trial";
import { loadWorkspaceConfig } from "../workspace/config";
import { workspaceConfigPath } from "../workspace/paths";
import { scheduledEstimations } from "../workspace/worker-mode";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Look-back window of every check that does not name its own. */
export const ADVISOR_WINDOW_DAYS = 30;

/** Newest runs of one schedule read to find its last start and last success. */
const SCHEDULE_HISTORY_LIMIT = 50;

/** Data a check needs does not exist here; its result is unknown, not "all fine". */
export class MissingAdvisorDataError extends Error {}

/** An enabled `[[automations]]` or `[[estimations]]` entry. */
export interface AdvisorSchedule {
  /** Dashboard id and `automation_schedules` key (`estimation:<id>` for a sweep). */
  id: string;
  /** `runs.automation_id` of its runs. */
  runKey: string;
  kind: "automation" | "estimation";
  schedule: CronOrIntervalSchedule;
}

/**
 * The enabled schedules of a workspace, or null when `workspace.toml` cannot
 * be read (its problems are `worker doctor`'s to report).
 */
export function readAdvisorSchedules(workspaceDir: string): AdvisorSchedule[] | null {
  try {
    const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    const scheduleOf = ({ cron, interval, intervalMs }: CronOrIntervalSchedule) => ({
      cron,
      interval,
      intervalMs,
    });
    return [
      ...config.automations
        .filter((entry) => entry.enabled)
        .map((entry) => ({
          id: entry.id,
          runKey: entry.id,
          kind: "automation" as const,
          schedule: scheduleOf(entry),
        })),
      ...scheduledEstimations(config)
        .filter((entry) => entry.enabled)
        .map((entry) => ({
          id: `${ESTIMATION_JOB_PREFIX}${entry.id}`,
          runKey: entry.id,
          kind: "estimation" as const,
          schedule: scheduleOf(entry),
        })),
    ];
  } catch {
    return null;
  }
}

/** The part of a run the checks look at. */
export interface AdvisorRun {
  id: number;
  origin: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  taskKey?: string;
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  hasPr: boolean;
  automationId?: string;
  reason?: string;
  outcomeClass?: string;
  failureStage?: string;
  attempt?: number;
  /** A clean worker stop interrupted the run; its work resumes in a new one. */
  cleanStop: boolean;
}

/** One `automation_schedules` row. */
export interface ScheduleState {
  scheduleSpec?: string;
  nextDueAt?: number;
  lastScheduledAt?: number;
  leaseExpiresAt?: number;
  deferredUntil?: number;
  catchUpPending: boolean;
  registeredAt?: number;
  lastStartedAt?: number;
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "escalated",
  "abandoned",
]);

/** Whether a run has an outcome: ended, and not interrupted by a clean worker stop. */
export function isSettled(run: AdvisorRun): boolean {
  return TERMINAL_STATUSES.has(run.status) && !(run.status === "failed" && run.cleanStop);
}

const RUN_COLUMNS = [
  "id",
  "origin",
  "status",
  "started_at",
  "finished_at",
  "task_key",
  "repo",
  "pr_number",
  "pr_url",
  "automation_id",
  "outcome_reason",
  "outcome_class",
  "failure_stage",
  "attempt",
  "clean_stop",
] as const;

type Row = Record<string, unknown>;

// SQLite does not enforce column types: a value of the wrong type reads as absent.
const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function toRun(row: Row): AdvisorRun | null {
  const id = number(row.id);
  const startedAt = number(row.started_at);
  const origin = text(row.origin);
  const status = text(row.status);
  if (id === undefined || startedAt === undefined || !origin || !status) return null;
  return {
    id,
    origin,
    status,
    startedAt,
    finishedAt: number(row.finished_at),
    taskKey: text(row.task_key),
    repo: text(row.repo),
    prNumber: number(row.pr_number),
    prUrl: text(row.pr_url),
    hasPr: number(row.pr_number) !== undefined || text(row.pr_url) !== undefined,
    automationId: text(row.automation_id),
    reason: text(row.outcome_reason),
    outcomeClass: text(row.outcome_class),
    failureStage: text(row.failure_stage),
    attempt: number(row.attempt),
    cleanStop: row.clean_stop === 1,
  };
}

/** Whether a run stands for an occurrence that never started. */
export function isStartFailure(run: AdvisorRun): boolean {
  return run.status === "failed" && run.failureStage === START_FAILURE_STAGE;
}

/** Whether a failed start was the retry of an occurrence whose first start failed too. */
export function isStartRetry(run: AdvisorRun): boolean {
  return isStartFailure(run) && (run.attempt ?? 1) > 1;
}

export class AdvisorData {
  private readonly columnCache = new Map<string, ReadonlySet<string>>();
  private windowRuns: AdvisorRun[] | undefined;

  /**
   * @param db - Read-only connection to the workspace database
   * @param now - Evaluation time (epoch ms)
   * @param configured - Enabled schedules; null when the config is unreadable
   * @param after - Only runs that started later count (a finding marked as fixed)
   */
  constructor(
    private readonly db: Database,
    readonly now: number,
    private readonly configured: AdvisorSchedule[] | null,
    readonly after?: number,
  ) {}

  /** The same view, counting only runs that started after `at`. */
  startedAfter(at: number): AdvisorData {
    const later = new AdvisorData(this.db, this.now, this.configured, at);
    later.windowRuns = this.runs().filter((run) => later.counts(run));
    return later;
  }

  /** Whether a run may be judged; {@link runs} has only these. */
  counts(run: AdvisorRun): boolean {
    return this.after === undefined || run.startedAt > this.after;
  }

  private columns(table: string): ReadonlySet<string> {
    let names = this.columnCache.get(table);
    if (!names) {
      const rows = this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
      names = new Set(rows.map((row) => row.name));
      this.columnCache.set(table, names);
    }
    return names;
  }

  /** @throws {MissingAdvisorDataError} When the database predates one of the columns */
  requireColumns(table: string, columns: readonly string[]): void {
    const present = this.columns(table);
    if (columns.some((column) => !present.has(column))) {
      throw new MissingAdvisorDataError("this database does not record the needed data yet");
    }
  }

  private runSelect(): string {
    this.requireColumns("runs", ["id", "origin", "status", "started_at"]);
    const present = this.columns("runs");
    return RUN_COLUMNS.map((name) => (present.has(name) ? name : `NULL AS ${name}`)).join(", ");
  }

  /** Whether run history exists at all. */
  get hasRuns(): boolean {
    return this.columns("runs").size > 0;
  }

  /** Runs started within the last `days` (at most the advisor window), newest first; no trials. */
  runs(days: number = ADVISOR_WINDOW_DAYS): readonly AdvisorRun[] {
    this.windowRuns ??= (
      this.db
        .query(
          `SELECT ${this.runSelect()} FROM runs
           WHERE started_at >= ? AND ${notTrialSql(this.db)} ORDER BY id DESC`,
        )
        .all(this.now - ADVISOR_WINDOW_DAYS * DAY_MS) as Row[]
    )
      .flatMap((row) => toRun(row) ?? [])
      .filter((run) => this.counts(run));
    if (days >= ADVISOR_WINDOW_DAYS) return this.windowRuns;
    const since = this.now - days * DAY_MS;
    return this.windowRuns.filter((run) => run.startedAt >= since);
  }

  /** @throws {MissingAdvisorDataError} When `workspace.toml` cannot be read */
  schedules(): AdvisorSchedule[] {
    if (!this.configured) throw new MissingAdvisorDataError("workspace.toml cannot be read");
    return this.configured;
  }

  /** Runs in the window of every enabled automation (estimation sweeps left out). */
  automationRuns(): Map<string, AdvisorRun[]> {
    const automations = this.schedules().filter((schedule) => schedule.kind === "automation");
    this.requireColumns("runs", ["automation_id"]);
    const byId = new Map<string, AdvisorRun[]>(automations.map(({ runKey }) => [runKey, []]));
    for (const run of this.runs()) {
      if (run.automationId && run.origin !== "estimate") byId.get(run.automationId)?.push(run);
    }
    return byId;
  }

  /** Durable state of one schedule; undefined when the worker never registered it. */
  scheduleState(id: string): ScheduleState | undefined {
    this.requireColumns("automation_schedules", ["automation_id", "schedule_spec"]);
    const row = this.db
      .query("SELECT * FROM automation_schedules WHERE automation_id = ?")
      .get(id) as Row | null;
    if (!row) return undefined;
    return {
      scheduleSpec: text(row.schedule_spec),
      nextDueAt: number(row.next_due_at),
      lastScheduledAt: number(row.last_scheduled_at),
      leaseExpiresAt: number(row.lease_expires_at),
      deferredUntil: number(row.deferred_until),
      catchUpPending: row.catch_up_pending === 1,
      registeredAt: number(row.registered_at),
      lastStartedAt: number(row.last_started_at),
    };
  }

  /**
   * Newest runs of one schedule (any age, newest first) and the start of its
   * first one. Not limited to {@link counts}: older runs still show that the
   * schedule was alive.
   */
  scheduleHistory(schedule: AdvisorSchedule): { runs: AdvisorRun[]; firstStartedAt?: number } {
    this.requireColumns("runs", ["automation_id"]);
    const where = `automation_id = ? AND origin ${schedule.kind === "estimation" ? "=" : "<>"} 'estimate'
      AND ${notTrialSql(this.db)}`;
    const runs = this.db
      .query(`SELECT ${this.runSelect()} FROM runs WHERE ${where} ORDER BY id DESC LIMIT ?`)
      .all(schedule.runKey, SCHEDULE_HISTORY_LIMIT) as Row[];
    const first = this.db
      .query(`SELECT started_at FROM runs WHERE ${where} ORDER BY id LIMIT 1`)
      .get(schedule.runKey) as Row | null;
    return {
      runs: runs.flatMap((row) => toRun(row) ?? []),
      firstStartedAt: number(first?.started_at),
    };
  }

  /**
   * Which of these runs' PRs are recorded as merged, by web URL (it names the
   * repository and the number). Empty when the database does not record PRs by URL.
   */
  mergedPrUrls(runs: readonly AdvisorRun[]): Set<string> {
    if (!this.columns("agent_prs").has("web_url")) return new Set();
    return listMergedPrUrls(
      this.db,
      runs.flatMap(({ prUrl }) => prUrl ?? []),
    );
  }

  /** Verification rounds by run id; a run that reached no verdict has no entry. */
  verifyRounds(runIds: readonly number[]): Map<number, number> {
    this.requireColumns("run_stages", ["run_id", "stage", "detail"]);
    return new RunPrWorkReader(this.db).verifyRounds(runIds);
  }

  /** Recorded agent time by run id; a run without a finished agent call has no entry. */
  agentTimeMs(runIds: readonly number[]): Map<number, number> {
    this.requireColumns("run_agent_usage", ["run_id", "duration_ms"]);
    const rows = this.db
      .query(
        `SELECT run_id, SUM(duration_ms) AS total FROM run_agent_usage
         WHERE duration_ms IS NOT NULL AND run_id IN (SELECT value FROM json_each(?))
         GROUP BY run_id`,
      )
      .all(JSON.stringify(runIds)) as { run_id: number; total: number }[];
    return new Map(rows.map((row) => [row.run_id, row.total]));
  }

  /** Of these runs, those that delegated a task, filed a ticket, or reported a suggestion. */
  runsWithFollowUpWork(runIds: readonly number[]): Set<number> {
    this.requireColumns("run_suggestions", ["run_id"]);
    this.requireColumns("run_outputs", ["run_id"]);
    this.requireColumns("injected_tasks", ["parent_run_id"]);
    const ids = JSON.stringify(runIds);
    const rows = this.db
      .query(
        `SELECT run_id FROM run_suggestions WHERE run_id IN (SELECT value FROM json_each(?1))
         UNION SELECT run_id FROM run_outputs WHERE run_id IN (SELECT value FROM json_each(?1))
         UNION SELECT parent_run_id FROM injected_tasks
           WHERE parent_run_id IN (SELECT value FROM json_each(?1))`,
      )
      .all(ids) as { run_id: number }[];
    return new Set(rows.map((row) => row.run_id));
  }
}
