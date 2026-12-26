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
  /** Record a provider network block; true when no entry is left to take over. */
  providerBlocked(harness: string): boolean;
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
        failover.refreshQuotas();
        if (failover.allExhausted()) return undefined;
        // A cooldown may have expired on a higher-priority entry while we were
        // parked on a fallback; make sure this attempt uses a usable entry.
        failover.manager.ensureAvailableActive();
        return failover.activeName;
      },
      usageLimit: (harness, hint) => failover.reportFromHint(hint, harness).kind === "exhausted",
      startFailure: (harness) => failover.reportStartFailure(harness).kind === "exhausted",
      providerBlocked: (harness) => failover.reportProviderBlocked(harness).kind === "exhausted",
    };
  }
  const next = () => {
    failover.refreshQuotas();
    return failover.manager.selectFrom(chain);
  };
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
    providerBlocked: (harness) => {
      failover.reportProviderBlocked(harness);
      return next() === undefined;
    },
  };
}

/**
 * Preferred harness of a wait-mode run that has not started yet when only its
 * quota reserve holds it: the first chain entry that is not rate-limited or
 * cooling down, provided its quota reserve blocks it now.
 */
export function quotaHeldPreferredHarness(
  failover: WorkerFailover,
  env: Record<string, string | undefined>,
): string | undefined {
  failover.refreshQuotas();
  const chain = runHarnessChain(env) ?? failover.chain.entries.map((entry) => entry.name);
  // In wait mode a task that has not started yet waits for its preferred
  // harness when only the quota reserve blocks it, instead of silently
  // moving to a weaker fallback.
  const preferred = chain.find(
    (name) => !failover.manager.isRateLimited(name) && !failover.manager.isUnavailable(name),
  );
  if (!preferred || failover.manager.quotaBlockedUntil(preferred) === null) return undefined;
  return preferred;
}

/** `usage_limit_resume = "wait"` for one {@link runWithFailover} call. */
export interface UsageLimitWaitOptions {
  /** Harness an earlier run of this task was interrupted on; unset for a first run. */
  harness?: string;
  /** Called with the harness a usage limit just interrupted. */
  onWait: (harness: string) => void;
  /** Called when `harness` cannot start for another reason, which ends the wait. */
  onWaitEnded?: () => void;
}

/**
 * The run's route, narrowed to the one harness it waits for. A harness that
 * left the chain since cannot be waited for, so that run follows the chain.
 *
 * A wait is for a usage limit only. A harness that fails to start, or is
 * cooling down from an earlier start failure with no limit open, ends the wait
 * (`onWaitEnded`) so the task can fail over instead of being deferred forever.
 */
export function waitingRoute(
  failover: WorkerFailover,
  env: Record<string, string | undefined>,
  wait: UsageLimitWaitOptions | undefined,
): HarnessRoute & { waitingFor?: string } {
  failover.refreshQuotas();
  const route = harnessRoute(failover, env);
  const harness = wait?.harness;
  if (!harness) {
    if (!wait) return route;
    const preferred = quotaHeldPreferredHarness(failover, env);
    if (!preferred) return route;
    return {
      size: 1,
      usageLimit: (name, hint) => {
        failover.recordLimit(name, hint);
        return true;
      },
      startFailure: (name) => {
        failover.reportStartFailure(name);
        wait.onWaitEnded?.();
        return true;
      },
      providerBlocked: (name) => {
        failover.reportProviderBlocked(name);
        wait.onWaitEnded?.();
        return true;
      },
      next: () => {
        failover.refreshQuotas();
        if (failover.manager.quotaBlockedUntil(preferred) !== null) {
          wait.onWait(preferred);
          return undefined;
        }
        return failover.manager.selectFrom([preferred]);
      },
    };
  }
  const chain = runHarnessChain(env) ?? failover.chain.entries.map((entry) => entry.name);
  if (!chain.includes(harness)) return route;
  const coolingDown =
    failover.limitedUntil(harness) === null && failover.manager.selectFrom([harness]) === undefined;
  if (coolingDown) {
    wait.onWaitEnded?.();
    return route;
  }
  return {
    size: 1,
    waitingFor: harness,
    next: () => failover.manager.selectFrom([harness]),
    usageLimit: (name, hint) => {
      failover.recordLimit(name, hint);
      return true;
    },
    startFailure: (name) => {
      failover.reportStartFailure(name);
      wait.onWaitEnded?.();
      return true;
    },
    providerBlocked: (name) => {
      failover.reportProviderBlocked(name);
      wait.onWaitEnded?.();
      return true;
    },
  };
}
