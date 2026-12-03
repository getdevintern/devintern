/**
 * Usage-limit gate for assistant turns. The assistant shares the worker's
 * subscription, so it reads and records the same per-harness pause the
 * worker uses: the in-process `WorkerFailover` when the dashboard runs inside
 * the worker, and the `rate_limit:<harness>` windows in the workspace DB
 * otherwise (and in addition, for limits another process recorded).
 *
 * TODO(local-add-devintern-mcp-server-for-configuring): once the `devintern
 * mcp` task lands its persisted usage state for `get_usage_status`, read it
 * here instead of the raw `rate_limit:*` rows.
 */

import { resetHintToMs } from "@devintern/agent-harness";
import type { UsageLimitError } from "@devintern/agent-harness";

import { readDashboardFailoverState } from "../observability/dashboard-db";
import { WebhookQueue } from "../state/webhook-queue";
import { getWorkerFailover } from "../worker/failover";
import { usageLimitRetryAt } from "../worker/usage-limit-protocol";
import type { UsageLimitHint } from "../worker/usage-limit-protocol";

/** Read and record a harness's usage-limit pause. */
export interface AssistantUsageLimits {
  /** Epoch ms until which `harness` is paused, or null when it is usable. */
  limitedUntil(harness: string): number | null;
  /** Record a limit a turn hit; returns when the harness is usable again. */
  record(harness: string, error: UsageLimitError): number;
}

function hintFrom(error: UsageLimitError, now: number): UsageLimitHint {
  const untilMs = resetHintToMs(error.resetHint, now);
  return {
    ...(untilMs !== null ? { untilMs } : {}),
    ...(error.resetHint ? { resetsAt: error.resetHint } : {}),
    ...(error.period ? { period: error.period } : {}),
  };
}

/**
 * The worker's usage-limit state for the workspace DB at `queueDbPath`.
 *
 * @param queueDbPath - Workspace DB holding the `rate_limit:*` windows
 * @param now - Clock (tests)
 */
export function workerUsageLimits(
  queueDbPath: string,
  now: () => number = Date.now,
): AssistantUsageLimits {
  return {
    limitedUntil(harness) {
      const current = now();
      const inProcess = getWorkerFailover()?.limitedUntil(harness) ?? null;
      const persisted = readDashboardFailoverState(queueDbPath)?.rateLimits[harness];
      const until = Math.max(inProcess ?? 0, persisted ?? 0);
      return until > current ? until : null;
    },
    record(harness, error) {
      const current = now();
      const hint = hintFrom(error, current);
      const failover = getWorkerFailover();
      // In the worker process: the same path a limited worker child takes,
      // which also persists the window and fails the chain over.
      if (failover) return failover.recordLimit(harness, hint);
      const until = usageLimitRetryAt(hint, current);
      const queue = new WebhookQueue({ dbPath: queueDbPath });
      try {
        queue.setRateLimit(harness, Math.max(until, queue.getRateLimit(harness) ?? 0), current);
      } finally {
        queue.close();
      }
      return until;
    },
  };
}
