/**
 * Usage-limit gate for assistant turns. The assistant shares the worker's
 * subscription, so it reads and records the same per-harness pause the
 * worker uses: the in-process `WorkerFailover` when the dashboard runs inside
 * the worker, and the shared usage status (`buildUsageStatus`, the same
 * state the `get_usage_status` MCP tool and `worker add` read) otherwise,
 * and in addition, for limits another process recorded.
 */

import { resetHintToMs } from "@devintern/agent-harness";
import type { UsageLimitError } from "@devintern/agent-harness";

import { buildUsageStatus } from "../observability/usage-status";
import { WebhookQueue } from "../state/webhook-queue";
import { getWorkerFailover } from "../worker/failover";
import { usageLimitRetryAt } from "../worker/usage-limit-protocol";
import { decideLimitWindow } from "../worker/usage-limit-state";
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
    source: error.source,
  };
}

/**
 * The worker's usage-limit state for a workspace.
 *
 * @param workspaceDir - Workspace home (its harness chain)
 * @param queueDbPath - Workspace DB holding the usage-limit windows
 * @param now - Clock (tests)
 */
export function workerUsageLimits(
  workspaceDir: string,
  queueDbPath: string,
  now: () => number = Date.now,
): AssistantUsageLimits {
  return {
    limitedUntil(harness) {
      const current = now();
      const inProcess = getWorkerFailover()?.limitedUntil(harness) ?? null;
      const shared = buildUsageStatus(workspaceDir, queueDbPath, current).harnesses.find(
        (entry) => entry.name === harness,
      )?.limitedUntil;
      const persisted = shared ? Date.parse(shared) : 0;
      const until = Math.max(inProcess ?? 0, Number.isFinite(persisted) ? persisted : 0);
      return until > current ? until : null;
    },
    record(harness, error) {
      const current = now();
      const hint = hintFrom(error, current);
      const failover = getWorkerFailover();
      // In the worker process: the same path a limited worker child takes,
      // which also persists the window and fails the chain over.
      if (failover) return failover.recordLimit(harness, hint);
      const queue = new WebhookQueue({ dbPath: queueDbPath });
      let until: number;
      try {
        const decision = decideLimitWindow(queue.getAllUsageLimitStates()[harness], {
          source: hint.source,
          now: current,
          statedUntilMs: hint.untilMs ?? null,
          fallbackMs: () => usageLimitRetryAt(hint, current) - current,
        });
        until = decision.untilMs;
        queue.setUsageLimitState(harness, decision.state);
        queue.setRateLimit(harness, Math.max(until, queue.getRateLimit(harness) ?? 0), current);
      } finally {
        queue.close();
      }
      return until;
    },
  };
}
