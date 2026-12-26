/**
 * Run retry results
 *
 * Links each dashboard retry audit entry to the run it produced.
 *
 * - task retries (spawned CLI or scheduled for the worker): the entry stores
 *   the queue claim handed to the retry, and the run records the same claim
 *   (`runs.queue_claim`), so the link is exact. An entry without a claim
 *   (written before claims were recorded) is never guessed: a worker or
 *   webhook pickup of the same ticket would look just like the retry's run;
 * - injected retries: the first run of the same `local-…` key that started at
 *   or after the entry. Only the re-queued row runs that key;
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
  run: Pick<RunRecord, "origin" | "taskKey" | "automationId" | "trial">,
): RunFilter | null {
  if (run.origin !== "local" && run.automationId) {
    return { automationId: run.automationId, origin: "manual", trial: run.trial === true };
  }
  if (run.taskKey) {
    return { taskKey: run.taskKey };
  }
  return null;
}

/**
 * How an entry without a queue claim is matched: `window` takes the next run
 * (injected and automation retries, whose runs only a retry or a manual
 * trigger starts), `none` leaves it unlinked (task retries, whose ticket the
 * worker or a webhook may also pick up).
 */
export type ClaimlessMatch = "window" | "none";

/**
 * Attribute candidate runs to audit entries. An entry with a queue claim
 * takes the latest run that recorded that claim, wherever it started. Then, walking
 * the claimless `triggered`/`scheduled` entries oldest first under `window`,
 * each takes the earliest unclaimed run that started within
 * {@link RETRY_RESULT_WINDOW_MS} of it. The retried run itself is never a
 * result. `failed` entries (spawn failures) produced no run.
 *
 * @param audit - Audit entries in any order; returned in the same order
 * @param candidates - Runs matching {@link retryResultFilter}, in any order
 * @param retriedRunId - The original run, excluded from results
 * @param claimless - How entries without a queue claim are matched
 */
export function attributeRetryResults(
  audit: RunRetryAuditEntry[],
  candidates: RunRecord[],
  retriedRunId: number,
  claimless: ClaimlessMatch = "window",
): RunRetryAuditEntryWithResult[] {
  const runs = candidates
    .filter((run) => run.id !== retriedRunId)
    .sort((a, b) => a.startedAt - b.startedAt || a.id - b.id);
  const entries = audit
    .filter((entry) => entry.action !== "failed")
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  const claimed = new Set<number>();
  const results = new Map<number, RetryResultRun>();
  const take = (entry: RunRetryAuditEntry, match: RunRecord | undefined) => {
    if (match) {
      claimed.add(match.id);
      results.set(entry.id, toResultRun(match));
    }
  };
  // Claim matches run first, so the window below never takes a claimed run.
  // A deferred claim is requeued and runs again under the same claim, so one
  // claim can record several runs: take the latest, as RunStore.runForQueueClaim
  // does, and keep the earlier ones away from the window too.
  const latestFirst = [...runs].reverse();
  for (const entry of entries.filter((item) => item.queueClaim)) {
    take(
      entry,
      latestFirst.find((run) => run.queueClaim === entry.queueClaim),
    );
    for (const run of runs) {
      if (run.queueClaim === entry.queueClaim) claimed.add(run.id);
    }
  }
  if (claimless === "window") {
    for (const entry of entries.filter((item) => !item.queueClaim)) {
      const until = entry.createdAt + RETRY_RESULT_WINDOW_MS;
      take(
        entry,
        runs.find(
          (run) =>
            !claimed.has(run.id) && run.startedAt >= entry.createdAt && run.startedAt <= until,
        ),
      );
    }
  }
  return audit.map(({ queueClaim: _claim, ...entry }) => {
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
  run: Pick<RunRecord, "id" | "origin" | "taskKey" | "automationId" | "trial">,
  audit: RunRetryAuditEntry[],
  listRuns: (filter: RunFilter & { limit: number }) => RunRecord[],
): RunRetryAuditEntryWithResult[] {
  const filter = retryResultFilter(run);
  if (!filter || !audit.some((entry) => entry.action !== "failed")) {
    return audit.map(({ queueClaim: _claim, ...entry }) => entry);
  }
  const oldest = Math.min(...audit.map((entry) => entry.createdAt));
  const candidates = listRuns({ ...filter, limit: MAX_RESULT_CANDIDATES }).filter(
    (candidate) => candidate.startedAt >= oldest,
  );
  // Task retries link only through their queue claim (see the module comment).
  const claimless = run.origin === "local" || filter.automationId ? "window" : "none";
  return attributeRetryResults(audit, candidates, run.id, claimless);
}

function toResultRun(run: RunRecord): RetryResultRun {
  return {
    id: run.id,
    status: run.status,
    ...(run.outcomeReason ? { outcomeReason: run.outcomeReason } : {}),
    startedAt: run.startedAt,
  };
}
