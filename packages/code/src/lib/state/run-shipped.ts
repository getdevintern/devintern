/**
 * Run rows behind the stats "shipped" metric. The classification (dedupe,
 * window, teammate vs agent PR) lives in `observability/dashboard-stats.ts`.
 */

import type { Database } from "bun:sqlite";

import { isPrRef } from "./pr-ref";
import { notTrialSql } from "./run-trial";

/** Raw rows behind the stats "shipped" metric; see {@linkcode listShippedRunCandidates}. */
export interface ShippedRunCandidates {
  /** Succeeded `auto_merge` runs (each one merged its PR), all time. */
  autoMerges: { repo: string; prNumber: number; startedAt: number }[];
  /** Succeeded scheduled/manual automation runs started in the window. */
  automationRuns: { startedAt: number; hasPr: boolean; outcomeReason?: string }[];
}

/**
 * Succeeded runs that may have shipped something, for the stats "shipped"
 * metric (classified in `dashboard-stats.ts`).
 *
 * - `autoMerges`: every succeeded `auto_merge` run with a PR, all time, so
 *   callers can dedupe repeated runs on one PR by its first merge. The
 *   auto-merge watcher finishes a run as `succeeded` only when the merge
 *   gate merged the PR (`merged`); holds are `escalated`, and dry runs
 *   (`would-merge`) are discarded.
 * - `automationRuns`: succeeded `scheduled`/`manual` runs of an automation
 *   started at or after `since` (the `getStats` boundary).
 *
 * @param db - Runs database
 * @param since - Epoch ms lower bound on `started_at` for automation runs
 */
export function listShippedRunCandidates(db: Database, since: number): ShippedRunCandidates {
  const autoMerges = db
    .query(
      `SELECT repo, pr_number, started_at FROM runs
       WHERE origin = 'auto_merge' AND status = 'succeeded'
         AND repo IS NOT NULL AND pr_number IS NOT NULL`,
    )
    .all() as { repo: unknown; pr_number: unknown; started_at: number }[];
  const automationRuns = db
    .query(
      `SELECT started_at, pr_number, pr_url, outcome_reason FROM runs
       WHERE origin IN ('scheduled', 'manual') AND status = 'succeeded'
         AND automation_id IS NOT NULL AND started_at >= ? AND ${notTrialSql(db)}`,
    )
    .all(since) as {
    started_at: number;
    pr_number: number | null;
    pr_url: string | null;
    outcome_reason: string | null;
  }[];
  return {
    // SQLite does not enforce column types: skip a corrupted repo or number.
    autoMerges: autoMerges.flatMap((row) =>
      isPrRef(row) ? [{ repo: row.repo, prNumber: row.pr_number, startedAt: row.started_at }] : [],
    ),
    automationRuns: automationRuns.map((row) => ({
      startedAt: row.started_at,
      hasPr: row.pr_number !== null || (row.pr_url ?? "") !== "",
      outcomeReason: row.outcome_reason ?? undefined,
    })),
  };
}
