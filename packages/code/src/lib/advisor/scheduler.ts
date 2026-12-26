/**
 * The worker's advisor timer: one evaluation shortly after startup, then one a
 * day. Runs on unref'd timers, and a failure is only logged, so the advisor
 * never delays startup or affects tasks and automations.
 */

import { storeEvaluation } from "./evaluate";
import type { AdvisorTarget } from "./evaluate";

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
 * @returns Stops the timers
 */
export function startAdvisor(options: AdvisorSchedulerOptions): () => void {
  const evaluate = (): void => {
    try {
      storeEvaluation(options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`⚠️  [advisor] evaluation failed: ${message}`);
    }
  };
  const startup = setTimeout(evaluate, options.startupDelayMs ?? STARTUP_DELAY_MS);
  const daily = setInterval(evaluate, options.intervalMs ?? EVALUATION_INTERVAL_MS);
  startup.unref?.();
  daily.unref?.();
  return () => {
    clearTimeout(startup);
    clearInterval(daily);
  };
}
