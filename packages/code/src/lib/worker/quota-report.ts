/**
 * Harness capacity shared through the queue database.
 *
 * Records the quota a harness reported during a run. In a process with the
 * worker's failover controller the snapshot updates routing directly; in a
 * worker child (or a one-shot CLI run) it is written to the shared queue so
 * the worker and dashboard can pick it up without waiting for this process.
 */

import { existsSync } from "fs";

import type { AgentHarness, AgentQuotaSnapshot } from "@devintern/agent-harness";

import { WebhookQueue, resolveQueueDbPath } from "../state/webhook-queue";
import { getWorkerFailover } from "./failover";
import { toPersistedQuotaSnapshot } from "./harness-quota";

/**
 * Report one quota snapshot from `harness`.
 *
 * @param harness - Harness that emitted the snapshot
 * @param snapshot - Latest quota windows from the CLI
 * @param observedAtMs - When the snapshot was observed (epoch ms)
 */
export function reportHarnessQuota(
  harness: Pick<AgentHarness, "name">,
  snapshot: AgentQuotaSnapshot,
  observedAtMs: number = Date.now(),
): void {
  const failover = getWorkerFailover();
  if (failover) {
    try {
      failover.recordQuota(harness.name, snapshot, observedAtMs);
    } catch {
      // Quota reporting is best-effort: a busy queue must not fail an agent run.
    }
    return;
  }
  try {
    const dbPath = resolveQueueDbPath();
    const queue = new WebhookQueue({ dbPath });
    try {
      const record = toPersistedQuotaSnapshot(snapshot, observedAtMs);
      const existing = queue.getQuotaSnapshot(harness.name);
      if (existing && existing.observedAtMs > record.observedAtMs) return;
      queue.setQuotaSnapshot(harness.name, record);
    } finally {
      queue.close();
    }
  } catch {
    // Quota reporting is best-effort: an unreadable queue must not fail an agent run.
  }
}

/** A run's live quota updates (the relevant slice of `spawnAgent`'s decoded run). */
export interface QuotaUpdateSource {
  onQuota(listener: (snapshot: AgentQuotaSnapshot) => void): () => void;
  quota(): AgentQuotaSnapshot | undefined;
}

/**
 * Report a run's quota as it changes, and once more when it ends. Returns a
 * stop function that unsubscribes and reports the final snapshot.
 */
export function trackHarnessQuota(
  harness: Pick<AgentHarness, "name">,
  run: QuotaUpdateSource | undefined,
): () => void {
  let lastJson: string | undefined;
  const report = (snapshot: AgentQuotaSnapshot): void => {
    const json = JSON.stringify(snapshot);
    if (json === lastJson) return;
    lastJson = json;
    reportHarnessQuota(harness, snapshot);
  };
  const stopWatch = run?.onQuota(report);
  return () => {
    stopWatch?.();
    const final = run?.quota();
    if (final) report(final);
  };
}

/**
 * When a harness's usage limit recorded by the worker ends, for a process that
 * does not own the queue. A missing or unreadable database counts as no limit.
 *
 * @param harness - Canonical harness name
 * @returns Epoch ms, or null without a recorded limit
 */
export function readHarnessLimit(harness: string): number | null {
  let queue: WebhookQueue | null = null;
  try {
    const dbPath = resolveQueueDbPath();
    if (!existsSync(dbPath)) return null;
    queue = new WebhookQueue({ dbPath, readonly: true });
    return queue.getRateLimit(harness);
  } catch {
    return null;
  } finally {
    queue?.close();
  }
}
