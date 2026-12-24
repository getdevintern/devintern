/**
 * Per-day caps on agent work (`[workspace.execution]` `max_runs_per_day` and
 * `max_agent_minutes_per_day`).
 *
 * Usage is counted from the run records in the queue DB, so a restart keeps
 * the day's count. One run record is one job: verification passes and
 * auto-review rounds happen inside a task's run and do not count separately.
 * The day is the worker host's local calendar day.
 *
 * - Runs: records started since local midnight, except `deferred` ones (a
 *   usage-limit or busy-worktree deferral re-runs the same work later, and
 *   that re-run counts), plus the jobs the supervisor is running right now
 *   (their records are still `in_progress`, or not written yet).
 * - Minutes: the part of each settled record's wall-clock time that falls
 *   after midnight, deferred records included (their time was spent), plus
 *   the elapsed part of every running job.
 *
 * The supervisor consults {@link createDailyCapAdmission} before starting a
 * queued job; when a cap is reached the job stays queued with
 * `waitingOn: "daily-cap"` until local midnight or until the cap is raised.
 * Running jobs are never interrupted, so the minutes cap can overshoot by the
 * length of the jobs already running when it is reached.
 */

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "fs";

import { configureSqliteConnection } from "../state/sqlite";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceExecutionSettings } from "../workspace/config-types";
import { workspaceConfigPath } from "../workspace/paths";

/** The configured caps; an unset field means no cap. */
export type DailyCaps = Pick<WorkspaceExecutionSettings, "maxRunsPerDay" | "maxAgentMinutesPerDay">;

/** Usage of the current local day. */
export interface DailyUsage {
  /** Jobs started today (see the module comment for what counts). */
  runs: number;
  /** Agent wall-clock minutes spent today, rounded down. */
  agentMinutes: number;
  /** Local midnight that started the day (epoch ms). */
  dayStart: number;
  /** Next local midnight, when the counts reset (epoch ms). */
  resetsAt: number;
}

/** Caps, usage, and whether new jobs are held (`worker status`, `/api/worker`). */
export interface DailyCapStatus extends DailyUsage {
  maxRunsPerDay?: number;
  maxAgentMinutesPerDay?: number;
  /** Why new jobs wait, when a cap is reached; absent otherwise. */
  reached?: string;
}

const MINUTE_MS = 60_000;

/** Whether at least one cap is set. */
export function hasDailyCaps(caps: DailyCaps): boolean {
  return caps.maxRunsPerDay !== undefined || caps.maxAgentMinutesPerDay !== undefined;
}

/** Local midnight at the start of the day containing `now`. */
export function localDayStart(now: number): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** The next local midnight after `now` (DST-safe: built from calendar fields). */
export function nextLocalMidnight(now: number): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

interface RunRow {
  started_at: number;
  finished_at: number | null;
  status: string;
}

/**
 * Today's usage from the `runs` table plus the jobs running now.
 *
 * `in_progress` records are skipped: their jobs are passed in `runningSince`
 * instead, so a job whose record is not written yet still counts. A reader
 * without a live supervisor (`worker status`) passes the `in_progress`
 * records' start times.
 *
 * @param db - Queue DB connection (read-only is fine)
 * @param now - Clock (epoch ms)
 * @param runningSince - Start times of the jobs running now
 */
export function readDailyUsage(
  db: Database,
  now: number,
  runningSince: readonly number[] = [],
): DailyUsage {
  const dayStart = localDayStart(now);
  const rows = db
    .query(
      `SELECT started_at, finished_at, status FROM runs
       WHERE status != 'in_progress' AND (started_at >= ?1 OR finished_at >= ?1)`,
    )
    .all(dayStart) as RunRow[];
  let runs = 0;
  let spentMs = 0;
  const spentSince = (start: number, end: number): number =>
    Math.max(0, Math.min(end, now) - Math.max(start, dayStart));
  for (const row of rows) {
    if (row.started_at >= dayStart && row.status !== "deferred") runs += 1;
    spentMs += spentSince(row.started_at, row.finished_at ?? row.started_at);
  }
  for (const start of runningSince) {
    if (start >= dayStart) runs += 1;
    spentMs += spentSince(start, now);
  }
  return {
    runs,
    agentMinutes: Math.floor(spentMs / MINUTE_MS),
    dayStart,
    resetsAt: nextLocalMidnight(now),
  };
}

function formatClock(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * Why new jobs must wait, or null while both caps have room.
 *
 * @param caps - Configured caps
 * @param usage - Today's usage
 */
export function dailyCapReason(caps: DailyCaps, usage: DailyUsage): string | null {
  const reached: string[] = [];
  if (caps.maxRunsPerDay !== undefined && usage.runs >= caps.maxRunsPerDay) {
    reached.push(`${usage.runs}/${caps.maxRunsPerDay} runs (max_runs_per_day)`);
  }
  if (
    caps.maxAgentMinutesPerDay !== undefined &&
    usage.agentMinutes >= caps.maxAgentMinutesPerDay
  ) {
    reached.push(
      `${usage.agentMinutes}/${caps.maxAgentMinutesPerDay} agent minutes (max_agent_minutes_per_day)`,
    );
  }
  if (reached.length === 0) return null;
  return `daily cap reached: ${reached.join(", ")}; new jobs wait until ${formatClock(usage.resetsAt)} local time`;
}

/** Options of {@link createDailyCapAdmission}. */
export interface DailyCapAdmissionOptions {
  /** Queue DB holding the run records. */
  dbPath: string;
  /** Current caps; read on every check so a config reload applies at once. */
  caps: () => DailyCaps;
  now?: () => number;
}

/**
 * The supervisor's daily-cap probe: given the start times of the jobs it is
 * running, returns why a new job must wait, or null. Without caps it never
 * touches the DB. The connection opens lazily and is reused.
 */
export function createDailyCapAdmission(
  options: DailyCapAdmissionOptions,
): (runningSince: readonly number[]) => string | null {
  const now = options.now ?? Date.now;
  let db: Database | undefined;
  return (runningSince) => {
    const caps = options.caps();
    if (!hasDailyCaps(caps)) return null;
    if (!db) {
      if (!existsSync(options.dbPath)) return null;
      db = new Database(options.dbPath, { readonly: true });
      configureSqliteConnection(db, { readonly: true });
    }
    return dailyCapReason(caps, readDailyUsage(db, now(), runningSince));
  };
}

/**
 * Worker-log line for the supervisor's `onDailyCapChange`: task jobs held
 * back are not listed in the dashboard queue, so the log says why.
 *
 * @param reason - The cap reason when admission pauses, null when it resumes
 */
export function logDailyCapChange(reason: string | null): void {
  if (reason !== null) {
    console.warn(`⏸️  [worker] pausing new jobs: ${reason}; running jobs continue`);
  } else {
    console.log("▶️  [worker] no jobs are waiting on the daily cap any more");
  }
}

/**
 * The worker supervisor's daily-cap options. `caps` must read the live config
 * (reloads mutate it), so a raised cap applies on the next admission check;
 * the reload also re-pumps the queue through `updateLimits`.
 *
 * @param dbPath - Queue DB holding the run records
 * @param caps - Current caps
 */
export function dailyCapSupervisorOptions(
  dbPath: string,
  caps: () => DailyCaps,
): {
  dailyCap: (runningSince: readonly number[]) => string | null;
  onDailyCapChange: (reason: string | null) => void;
} {
  return {
    dailyCap: createDailyCapAdmission({ dbPath, caps }),
    onDailyCapChange: logDailyCapChange,
  };
}

let cachedCaps: { key: string; caps: DailyCaps } | null = null;

/** The caps in `workspace.toml`, re-parsed only when the file changes; `{}` when unreadable. */
function readConfiguredCaps(workspaceDir: string): DailyCaps {
  try {
    const path = workspaceConfigPath(workspaceDir);
    if (!existsSync(path)) return {};
    const stat = statSync(path);
    const key = `${path}:${stat.mtimeMs}:${stat.size}`;
    if (cachedCaps?.key === key) return cachedCaps.caps;
    const { maxRunsPerDay, maxAgentMinutesPerDay } = loadWorkspaceConfig(path).workspace.execution;
    const caps: DailyCaps = {
      ...(maxRunsPerDay !== undefined ? { maxRunsPerDay } : {}),
      ...(maxAgentMinutesPerDay !== undefined ? { maxAgentMinutesPerDay } : {}),
    };
    cachedCaps = { key, caps };
    return caps;
  } catch {
    return {};
  }
}

/** Default `AGENT_HARNESS_TIMEOUT_MINUTES`. */
const DEFAULT_AGENT_TIMEOUT_MINUTES = 60;

/**
 * How long an `in_progress` record may go without recorded activity (its
 * start or its latest step) before {@link readDailyCapStatus} treats it as
 * dead: twice the agent timeout, so a step bounded by one agent call is
 * never cut short.
 */
export function staleRunAfterMs(env: Record<string, string | undefined> = process.env): number {
  const parsed = parseInt(env.AGENT_HARNESS_TIMEOUT_MINUTES ?? "", 10);
  const minutes = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AGENT_TIMEOUT_MINUTES;
  return 2 * minutes * MINUTE_MS;
}

/**
 * Auto-merge step of a check whose run record exists but that the supervisor
 * has not admitted yet (`AUTO_MERGE_WAITING_STEP` in
 * `acquirers/auto-merge-watcher.ts`; inlined to keep this module free of the
 * acquirer's imports).
 */
export const AUTO_MERGE_WAITING_STEP = "waiting-for-slot";

/**
 * Start times of the `in_progress` records that may belong to a live job.
 * Skipped: records with no activity within {@link staleRunAfterMs} (left by a
 * crashed or killed run until orphan recovery settles them on the next worker
 * start) and auto-merge checks still waiting for the supervisor's slot. The
 * live supervisor counts neither, so the status view matches its decision.
 */
function readLiveRunStarts(db: Database, now: number): number[] {
  const rows = db
    .query(
      `SELECT started_at FROM runs
       WHERE status = 'in_progress'
         AND MAX(started_at, COALESCE(step_started_at, started_at)) >= ?1
         AND NOT (origin = 'auto_merge' AND step = ?2 AND step_active = 1)`,
    )
    .all(now - staleRunAfterMs(), AUTO_MERGE_WAITING_STEP) as Array<{ started_at: number }>;
  return rows.map((row) => row.started_at);
}

/**
 * Today's cap status for `worker status` and `GET /api/worker`, read from
 * `workspace.toml` and the queue DB without a live supervisor: running jobs
 * are the live `in_progress` records (see {@link readLiveRunStarts}). Null when no cap is set or nothing is
 * readable.
 *
 * @param workspaceDir - Workspace home holding `workspace.toml`
 * @param dbPath - Queue DB holding the run records
 * @param now - Clock (tests)
 */
export function readDailyCapStatus(
  workspaceDir: string,
  dbPath: string,
  now: number = Date.now(),
): DailyCapStatus | null {
  const caps = readConfiguredCaps(workspaceDir);
  if (!hasDailyCaps(caps)) return null;
  let db: Database | undefined;
  try {
    if (!existsSync(dbPath)) return null;
    db = new Database(dbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    const running = readLiveRunStarts(db, now);
    const usage = readDailyUsage(db, now, running);
    const reached = dailyCapReason(caps, usage);
    return { ...caps, ...usage, ...(reached ? { reached } : {}) };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * `{ dailyCap }` for `GET /api/worker` when a per-day cap is configured,
 * else `{}` (the field is additive).
 */
export function withDailyCap(workspaceDir: string, dbPath: string): { dailyCap?: DailyCapStatus } {
  const dailyCap = readDailyCapStatus(workspaceDir, dbPath);
  return dailyCap ? { dailyCap } : {};
}
