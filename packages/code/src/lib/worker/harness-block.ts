/**
 * Why, and until when, the harness chain cannot run: the reads pickup loops
 * and acquirers share to pause once with a reason.
 */

import { runHarnessChain } from "../agent/run-harness-chain";
import { getWorkerFailover } from "./failover";
import type { WorkerFailover } from "./failover";
import { PROVIDER_BLOCKED_REASON } from "./failover-types";
import type { HarnessExhaustionCause } from "./failover-types";

/**
 * {@link harnessChainBlockedUntil} for one run: judged on the run's own chain
 * when its env names one.
 */
export function harnessRunBlockedUntil(
  env: Record<string, string | undefined> | undefined,
  failover: WorkerFailover | null = getWorkerFailover(),
  now: number = Date.now(),
): number | undefined {
  const own = env && runHarnessChain(env);
  if (!own) return harnessChainBlockedUntil(failover, now);
  return failover?.manager.usableAtMs(own) ?? undefined;
}

/**
 * When no harness in the chain can start a run, the earliest time one of them
 * becomes usable again; `undefined` while any entry can start a run. Each
 * entry is blocked by a usage-limit window, a startup-failure cooldown, or
 * both (then the later of the two counts for it).
 *
 * Pickup loops use this to pause once with a reason instead of claiming and
 * deferring every ready task on each tick.
 */
export function harnessChainBlockedUntil(
  failover: WorkerFailover | null = getWorkerFailover(),
  now: number = Date.now(),
): number | undefined {
  if (!failover) return undefined;
  if (failover.allLimited()) return failover.earliestChainResetMs(now);
  if (!failover.allExhausted()) return undefined;
  return failover.chainUsableAtMs();
}

/**
 * {@link PROVIDER_BLOCKED_REASON} when no harness can run a job composed as
 * `env` (or its pinned harness) and a provider network block is why, at least
 * in part.
 */
export function providerBlockedMessage(
  env?: Record<string, string | undefined>,
  harnessPin?: string,
  failover: WorkerFailover | null = getWorkerFailover(),
): string | undefined {
  if (!failover) return undefined;
  const names = harnessPin
    ? [harnessPin]
    : ((env && runHarnessChain(env)) ?? failover.chain.entries.map((entry) => entry.name));
  if (failover.manager.selectFrom(names) !== undefined) return undefined;
  return names.some((name) => failover.manager.isNetworkBlocked(name))
    ? PROVIDER_BLOCKED_REASON
    : undefined;
}

const EXHAUSTION_CAUSE_LABELS: Record<HarnessExhaustionCause, string> = {
  usage_limit: "usage limit",
  start_failure: "agent start failures",
  network_block: "the AI provider refused this network; check your VPN, proxy or region",
  mixed: "usage limits and agent start failures",
};

/**
 * Human-readable reason for a harness-chain pause, shared by pickup loops.
 *
 * @param untilMs - When the chain becomes usable again
 * @param failover - Controller to word the cause from (usage limit when unknown)
 */
export function harnessBlockedReason(
  untilMs: number,
  failover: WorkerFailover | null = getWorkerFailover(),
): string {
  const cause = failover?.exhaustionCause() ?? "usage_limit";
  return (
    `no agent harness is available until ${new Date(untilMs).toISOString()} ` +
    `(${EXHAUSTION_CAUSE_LABELS[cause]})`
  );
}
