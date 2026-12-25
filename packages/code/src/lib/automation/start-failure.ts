/**
 * Scheduling after a claimed occurrence whose run could not start (repo fetch
 * or network error, a full disk, a prompt file that cannot be read): one
 * bounded catch-up, and a failed run record so the failure is visible.
 */

import type { AutomationConfig } from "./config";
import type { AutomationScheduleState, AutomationStateStore } from "./state";
import { catchUpJitterMs } from "./usage-limit-catch-up";
import { RunStore } from "../state/run-recorder";
import type { RunOrigin } from "../state/run-recorder";

/** `failure_stage` of a run recorded for an occurrence that never started. */
export const START_FAILURE_STAGE = "start";

/** A start failure is retried this long after it happened, plus the per-job jitter. */
export const START_RETRY_DELAY_MS = 5 * 60_000;

/**
 * Next due time for an occurrence that failed to start. A scheduled
 * occurrence gets one catch-up shortly after the failure, provided it comes
 * before the next scheduled occurrence; a catch-up that fails again is not
 * retried, so a persistent fault never piles up retries.
 *
 * @param stateId - Durable schedule id (seeds the jitter)
 * @param nextScheduledAt - Next regular occurrence
 * @param now - Current epoch ms
 * @param wasCatchUp - The failed occurrence was itself a queued catch-up
 */
export function startFailureNextDue(
  stateId: string,
  nextScheduledAt: number,
  now: number,
  wasCatchUp: boolean,
): { nextDueAt: number; retry: boolean } {
  if (wasCatchUp) return { nextDueAt: nextScheduledAt, retry: false };
  const retryAt = now + START_RETRY_DELAY_MS + catchUpJitterMs(stateId);
  return retryAt < nextScheduledAt
    ? { nextDueAt: retryAt, retry: true }
    : { nextDueAt: nextScheduledAt, retry: false };
}

/**
 * Queue the one bounded catch-up for a claimed occurrence that failed to
 * start, releasing its lease.
 *
 * @param unclaimed - The schedule row as read just before the claim
 * @returns When the catch-up is due, or null when none was queued (the lease
 *   is then still held; the caller releases it)
 */
export function queueStartRetry(
  store: AutomationStateStore,
  owner: string,
  unclaimed: AutomationScheduleState,
  now: number,
): number | null {
  const next = startFailureNextDue(
    unclaimed.automationId,
    store.get(unclaimed.automationId)?.nextDueAt ?? Infinity,
    now,
    unclaimed.catchUpPending,
  );
  return next.retry && store.queueStartRetry(owner, unclaimed, next.nextDueAt)
    ? next.nextDueAt
    : null;
}

/**
 * Whether a queued catch-up retries a failed start. A usage-limit catch-up
 * records its deferral, which a claim clears and {@link queueStartRetry} leaves
 * empty; it is the first attempt at its occurrence.
 */
export function isStartRetry(unclaimed: AutomationScheduleState): boolean {
  return unclaimed.catchUpPending && unclaimed.deferredUntil === undefined;
}

/**
 * Record a failed run for an occurrence that never started, so run history and
 * the dashboard show it. Best-effort: never throws.
 *
 * @param isRetry - The occurrence's first start failed too: recorded as attempt 2
 * @returns The run id, or null when it could not be recorded
 */
export function recordStartFailureRun(
  dbPath: string,
  automation: Pick<AutomationConfig, "id" | "repo">,
  origin: RunOrigin,
  error: unknown,
  isRetry = false,
): number | null {
  const message = error instanceof Error ? error.message : String(error);
  let store: RunStore | undefined;
  try {
    store = new RunStore(dbPath);
    const runId = store.createRun({
      origin,
      automationId: automation.id,
      ...(automation.repo ? { repo: automation.repo } : {}),
      ...(isRetry ? { attempt: 2 } : {}),
    });
    store.finishRun(runId, "failed", `could not start: ${message}`, {
      failure: { outcomeClass: "environment", stage: START_FAILURE_STAGE, cause: message },
    });
    return runId;
  } catch (recordError) {
    console.warn(`⚠️  Could not record the start failure: ${(recordError as Error).message}`);
    return null;
  } finally {
    try {
      store?.close();
    } catch {
      // Best-effort recorder cleanup.
    }
  }
}
