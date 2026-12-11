/**
 * Which chain one worker spawn follows: the worker's own failover chain, or
 * the run's repo/team chain (see `agent/run-harness-chain`).
 */

import { runHarnessChain } from "../agent/run-harness-chain";
import type { WorkerFailover } from "./failover";
import type { UsageLimitHint } from "./usage-limit-protocol";

export interface HarnessRoute {
  /** Number of chain entries, the most spawns one run may take. */
  readonly size: number;
  /** Harness for the next spawn; undefined when every entry is blocked. */
  next(): string | undefined;
  /** Record a usage limit; true when no entry is left to take over. */
  usageLimit(harness: string, hint: UsageLimitHint | undefined): boolean;
  /** Record a start failure; true when no entry is left to take over. */
  startFailure(harness: string): boolean;
}

/** The route a run composed as `env` takes through `failover`'s shared state. */
export function harnessRoute(
  failover: WorkerFailover,
  env: Record<string, string | undefined>,
): HarnessRoute {
  const chain = runHarnessChain(env);
  if (!chain) {
    return {
      size: failover.chain.entries.length,
      next: () => {
        if (failover.allExhausted()) return undefined;
        // A cooldown may have expired on a higher-priority entry while we were
        // parked on a fallback; make sure this attempt uses a usable entry.
        failover.manager.ensureAvailableActive();
        return failover.activeName;
      },
      usageLimit: (harness, hint) => failover.reportFromHint(hint, harness).kind === "exhausted",
      startFailure: (harness) => failover.reportStartFailure(harness).kind === "exhausted",
    };
  }
  const next = () => failover.manager.selectFrom(chain);
  return {
    size: chain.length,
    next,
    usageLimit: (harness, hint) => {
      failover.recordLimit(harness, hint);
      return next() === undefined;
    },
    startFailure: (harness) => {
      failover.reportStartFailure(harness);
      return next() === undefined;
    },
  };
}
