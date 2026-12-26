/**
 * The worker's advisor timer: one evaluation shortly after startup, then one a
 * day. Runs on unref'd timers, and a failure is only logged, so the advisor
 * never delays startup or affects tasks and automations.
 */

import { storeEvaluation } from "./evaluate";
import type { AdvisorTarget } from "./evaluate";
import { refreshHostActivity } from "./host-refresh";
import { storeOpportunities } from "./opportunities";

/** Leaves room for occurrences that came due while the worker was down to start. */
const STARTUP_DELAY_MS = 2 * 60_000;
const EVALUATION_INTERVAL_MS = 24 * 60 * 60_000;

export interface AdvisorSchedulerOptions extends AdvisorTarget {
  startupDelayMs?: number;
  intervalMs?: number;
}

/**
 * Start evaluating.
 *
 * @returns Stops the timers and gives up a pass that is waiting for a code host
 */
export function startAdvisor(options: AdvisorSchedulerOptions): () => void {
  const stopped = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const guarded = async (what: string, step: () => void | Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`⚠️  [advisor] ${what} failed: ${message}`);
    }
  };
  const pass = async (): Promise<void> => {
    // First on its own: a slow code host must not hold back the findings.
    await guarded("evaluation", () => storeEvaluation(options));
    await guarded("code host lookup", async () => {
      const refreshed = await refreshHostActivity(options, stopped.signal);
      if (refreshed && !stopped.signal.aborted) storeOpportunities(options);
    });
  };
  // Counted from the end of a pass, so passes never overlap and the next one finds lookups due.
  const schedule = (delayMs: number): void => {
    timer = setTimeout(async () => {
      await pass();
      if (!stopped.signal.aborted) schedule(options.intervalMs ?? EVALUATION_INTERVAL_MS);
    }, delayMs);
    timer.unref?.();
  };
  schedule(options.startupDelayMs ?? STARTUP_DELAY_MS);
  return () => {
    stopped.abort();
    clearTimeout(timer);
  };
}
