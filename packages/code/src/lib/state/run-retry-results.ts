/**
 * Run retry results
 *
 * Links each dashboard retry audit entry to the run it produced. The audit
 * table stores no resulting run id (a retry is dispatched as a detached CLI,
 * an automation re-run, or a re-queued injected row, so the id is unknown at
 * trigger time), so the link is resolved at read time from the run history:
 *
 * - task and injected retries: the first run with the same task key that
 *   started at or after the audit entry (a re-queued injected row keeps its key);
 * - automation retries: the first `manual` run of the same automation, since
 *   the occurrence stem in `task_key` changes per run and scheduled
 *   occurrences are not retries.
 *
 * Each run is attributed to at most one audit entry.
 */

import type { RunFilter, RunRecord, RunStatus } from "./run-recorder";
import type { RunRetryAuditEntry } from "./run-retry";

/** How long after a retry its resulting run may start and still be attributed. */
export const RETRY_RESULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Candidate runs read per lookup; the window keeps the relevant ones recent. */
const MAX_RESULT_CANDIDATES = 500;

/** The run a retry produced, as embedded in a run-detail response. */
export interface RetryResultRun {
  id: number;
  status: RunStatus;
  outcomeReason?: string;
  startedAt: number;
}

/** An audit entry plus the run it produced, once that run has started. */
export interface RunRetryAuditEntryWithResult extends RunRetryAuditEntry {
  resultRun?: RetryResultRun;
}

/**
 * Run filter selecting the runs a retry of `run` may have produced, or null
 * when nothing identifies them. Mirrors how the retry dispatches (see
 * `isRunRetriable`) but does not depend on current eligibility, so the history
 * of a run that is no longer retriable still resolves.
 */
export function retryResultFilter(
  run: Pick<RunRecord, "origin" | "taskKey" | "automationId">,
): RunFilter | null {
  if (run.origin !== "local" && run.automationId) {
    return { automationId: run.automationId, origin: "manual" };
  }
  if (run.taskKey) {
    return { taskKey: run.taskKey };
  }
  return null;
}

/**
 * Attribute candidate runs to audit entries: walking `triggered`/`scheduled`
 * entries oldest first, each claims the earliest unclaimed run that started
 * within {@link RETRY_RESULT_WINDOW_MS} of it. The retried run itself is never
 * a result. `failed` entries (spawn failures) produced no run.
 *
 * @param audit - Audit entries in any order; returned in the same order
 * @param candidates - Runs matching {@link retryResultFilter}, in any order
 * @param retriedRunId - The original run, excluded from results
 */
export function attributeRetryResults(
  audit: RunRetryAuditEntry[],
  candidates: RunRecord[],
  retriedRunId: number,
): RunRetryAuditEntryWithResult[] {
  const runs = candidates
    .filter((run) => run.id !== retriedRunId)
    .sort((a, b) => a.startedAt - b.startedAt || a.id - b.id);
  const claimed = new Set<number>();
  const results = new Map<number, RetryResultRun>();
  const entries = audit
    .filter((entry) => entry.action !== "failed")
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  for (const entry of entries) {
    const until = entry.createdAt + RETRY_RESULT_WINDOW_MS;
    const match = runs.find(
      (run) => !claimed.has(run.id) && run.startedAt >= entry.createdAt && run.startedAt <= until,
    );
    if (match) {
      claimed.add(match.id);
      results.set(entry.id, toResultRun(match));
    }
  }
  return audit.map((entry) => {
    const resultRun = results.get(entry.id);
    return resultRun ? { ...entry, resultRun } : entry;
  });
}

/**
 * Resolve the result run of every audit entry of `run`.
 *
 * @param run - The retried run
 * @param audit - Its audit entries (from `RunRetryAuditStore.listForRun`)
 * @param listRuns - Reads runs matching a filter, most recent first
 */
export function resolveRetryResults(
  run: Pick<RunRecord, "id" | "origin" | "taskKey" | "automationId">,
  audit: RunRetryAuditEntry[],
  listRuns: (filter: RunFilter & { limit: number }) => RunRecord[],
): RunRetryAuditEntryWithResult[] {
  const filter = retryResultFilter(run);
  if (!filter || !audit.some((entry) => entry.action !== "failed")) {
    return audit;
  }
  const oldest = Math.min(...audit.map((entry) => entry.createdAt));
  const candidates = listRuns({ ...filter, limit: MAX_RESULT_CANDIDATES }).filter(
    (candidate) => candidate.startedAt >= oldest,
  );
  return attributeRetryResults(audit, candidates, run.id);
}

function toResultRun(run: RunRecord): RetryResultRun {
  return {
    id: run.id,
    status: run.status,
    ...(run.outcomeReason ? { outcomeReason: run.outcomeReason } : {}),
    startedAt: run.startedAt,
  };
}
