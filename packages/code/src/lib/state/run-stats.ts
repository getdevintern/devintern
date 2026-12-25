/**
 * Run statistics for the dashboard Stats view and `devintern worker stats`:
 * the response types and the aggregation over the `runs` table behind
 * `RunStore.getStats`.
 */

import type { Database } from "bun:sqlite";
import { endedAtPlanApproval } from "../task/plan-approval/outcome";
import { computeRunActivity } from "./run-activity";
import type { RunActivity } from "./run-activity";
import type { RunOrigin, RunStatus } from "./run-recorder";
import { median, weekStartIso } from "./run-stats-math";

export interface RunStatsWeek {
  /** ISO date (Monday, UTC) of the week's start. */
  weekStart: string;
  count: number;
}

/** Terminal-status counts for one run origin. */
export type RunStatsOutcomeCounts = Record<TerminalRunStatus, number>;

/**
 * Run origin left out of the headline rates and the per-harness table. An
 * `auto_merge` run records the merge gate's verdict (escalated = PR left open
 * for a human), not agent quality; see `byOriginStatus.auto_merge`.
 */
export const STATS_EXCLUDED_ORIGIN: RunOrigin = "auto_merge";

export interface RunStatsHarness {
  harness: string;
  /** Runs of every origin except `auto_merge`, minus runs interrupted by a clean worker stop. */
  runs: number;
  succeeded: number;
  failed: number;
  escalated: number;
  /** Median duration of succeeded runs, or null when none finished. */
  medianDurationMs: number | null;
}

export interface RunStats {
  totals: { runs: number; byStatus: Record<RunStatus, number> };
  /**
   * Fraction of terminal runs that succeeded, counting every origin except
   * `auto_merge` (gate verdicts, reported in `byOriginStatus.auto_merge`);
   * null when there are no such terminal runs.
   */
  successRate: number | null;
  /**
   * Fraction of terminal runs that escalated, counting every origin except
   * `auto_merge`; null when there are no such terminal runs.
   */
  escalationRate: number | null;
  /**
   * Counts behind `successRate` and `escalationRate`: terminal, non-`auto_merge`
   * runs, minus runs interrupted by a clean worker stop and runs that ended by
   * asking for a plan's approval on the ticket.
   */
  rateBasis: { terminal: number; succeeded: number; escalated: number };
  /**
   * Failed runs a clean worker stop interrupted (`clean_stop = 1`, failed on
   * the next start); the work resumes in a new run. Counted in
   * `totals.byStatus` and `byOriginStatus` but left out of the rates, the
   * median duration, and `byHarness`.
   */
  interruptedByStop: number;
  runsPerWeek: RunStatsWeek[];
  /** Median duration of succeeded non-`auto_merge` runs with a PR; null when none. */
  medianDurationMs: number | null;
  byHarness: RunStatsHarness[];
  byOrigin: Record<RunOrigin, number>;
  /** Terminal-status counts per origin (all origins, including `auto_merge`). */
  byOriginStatus: Record<RunOrigin, RunStatsOutcomeCounts>;
  /** When runs happen: local weekday × hour buckets (starts and busy time) per origin. */
  activity: RunActivity<RunOrigin>;
}

/** Statuses that no longer change (excluded: in_progress and deferred-for-retry). */
const TERMINAL_STATUSES = ["succeeded", "failed", "escalated", "abandoned"] as const;
type TerminalRunStatus = (typeof TERMINAL_STATUSES)[number];

/** A run a clean worker stop interrupted and the next start marked failed. */
function isInterruptedByStop(row: { status: RunStatus; clean_stop: number | null }): boolean {
  return row.status === "failed" && row.clean_stop === 1;
}

function isTerminalStatus(status: RunStatus): status is TerminalRunStatus {
  return (TERMINAL_STATUSES as readonly RunStatus[]).includes(status);
}

/** Per-harness run counts and succeeded durations, keyed by harness name. */
type HarnessTally = Map<
  string,
  { runs: number; byStatus: Map<RunStatus, number>; durations: number[] }
>;

function addHarnessRun(
  harnesses: HarnessTally,
  row: {
    harness: string | null;
    status: RunStatus;
    started_at: number;
    finished_at: number | null;
  },
): void {
  const key = row.harness ?? "unknown";
  let harness = harnesses.get(key);
  if (!harness) {
    harness = { runs: 0, byStatus: new Map(), durations: [] };
    harnesses.set(key, harness);
  }
  harness.runs += 1;
  harness.byStatus.set(row.status, (harness.byStatus.get(row.status) ?? 0) + 1);
  if (row.status === "succeeded" && row.finished_at !== null) {
    harness.durations.push(row.finished_at - row.started_at);
  }
}

/** Harness table rows, busiest first. */
function harnessRows(harnesses: HarnessTally): RunStatsHarness[] {
  return [...harnesses.entries()]
    .sort(([, a], [, b]) => b.runs - a.runs)
    .map(([harness, data]) => ({
      harness,
      runs: data.runs,
      succeeded: data.byStatus.get("succeeded") ?? 0,
      failed: data.byStatus.get("failed") ?? 0,
      escalated: data.byStatus.get("escalated") ?? 0,
      medianDurationMs: median(data.durations),
    }));
}

/**
 * Aggregate run statistics; see `RunStore.getStats`.
 *
 * Rates are computed over terminal runs only (in-progress and deferred runs
 * have no outcome yet). Durations use `finished_at - started_at` of succeeded
 * runs, a proxy for ticket-to-PR time.
 */
export function queryRunStats(db: Database, windowMs: number | null, timeZone: string): RunStats {
  const now = Date.now();
  const since = windowMs === null ? 0 : now - windowMs;
  const rows = db
    .query(
      `SELECT origin, harness, status, pr_url, started_at, finished_at, clean_stop,
              outcome_class, failure_stage
       FROM runs WHERE started_at >= ? ORDER BY started_at ASC`,
    )
    .all(since) as {
    origin: RunOrigin;
    harness: string | null;
    status: RunStatus;
    pr_url: string | null;
    started_at: number;
    finished_at: number | null;
    clean_stop: number | null;
    outcome_class: string | null;
    failure_stage: string | null;
  }[];

  const byStatus: Record<RunStatus, number> = {
    in_progress: 0,
    succeeded: 0,
    failed: 0,
    deferred: 0,
    escalated: 0,
    abandoned: 0,
  };
  const byOrigin: Record<RunOrigin, number> = {
    task: 0,
    error_monitor: 0,
    pr_mention: 0,
    ci_fix: 0,
    conflict_resolution: 0,
    auto_merge: 0,
    scheduled: 0,
    estimate: 0,
    manual: 0,
    local: 0,
  };
  const byOriginStatus = Object.fromEntries(
    Object.keys(byOrigin).map((origin) => [
      origin,
      { succeeded: 0, failed: 0, escalated: 0, abandoned: 0 },
    ]),
  ) as Record<RunOrigin, RunStatsOutcomeCounts>;
  const rateBasis = { terminal: 0, succeeded: 0, escalated: 0 };
  let interruptedByStop = 0;
  const weekCounts = new Map<string, number>();
  const harnesses: HarnessTally = new Map();
  const durations: number[] = [];

  for (const row of rows) {
    byStatus[row.status] += 1;
    byOrigin[row.origin] = (byOrigin[row.origin] ?? 0) + 1;

    const week = weekStartIso(row.started_at);
    weekCounts.set(week, (weekCounts.get(week) ?? 0) + 1);

    // A clean worker stop's interrupted run is not an outcome: the work
    // resumes in a new run, so it stays out of rates, durations, and harnesses.
    const interrupted = isInterruptedByStop(row);
    if (interrupted) interruptedByStop += 1;
    // Neither is a plan posted for approval: the implementation is a later run.
    const awaitedPlan = endedAtPlanApproval({
      status: row.status,
      outcomeClass: row.outcome_class,
      failureStage: row.failure_stage,
    });
    const counted = row.origin !== STATS_EXCLUDED_ORIGIN && !interrupted && !awaitedPlan;
    if (isTerminalStatus(row.status)) {
      byOriginStatus[row.origin] ??= { succeeded: 0, failed: 0, escalated: 0, abandoned: 0 };
      byOriginStatus[row.origin][row.status] += 1;
      if (counted) {
        rateBasis.terminal += 1;
        if (row.status === "succeeded") rateBasis.succeeded += 1;
        if (row.status === "escalated") rateBasis.escalated += 1;
      }
    }

    // Median duration and per-harness rows describe agent work, so they skip
    // auto-merge gate verdicts (which always carry the PR they checked) and
    // clean-stop interruptions.
    if (!counted) continue;

    if (row.status === "succeeded" && row.finished_at !== null && row.pr_url) {
      durations.push(row.finished_at - row.started_at);
    }

    addHarnessRun(harnesses, row);
  }

  const { terminal } = rateBasis;

  return {
    totals: { runs: rows.length, byStatus },
    successRate: terminal > 0 ? rateBasis.succeeded / terminal : null,
    escalationRate: terminal > 0 ? rateBasis.escalated / terminal : null,
    rateBasis,
    interruptedByStop,
    runsPerWeek: [...weekCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([weekStart, count]) => ({ weekStart, count })),
    medianDurationMs: median(durations),
    byHarness: harnessRows(harnesses),
    byOrigin,
    byOriginStatus,
    activity: computeRunActivity(rows, timeZone, since, now),
  };
}
