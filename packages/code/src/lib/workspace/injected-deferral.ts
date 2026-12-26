/**
 * How a `worker add` row is settled when its run did no work. A skipped one is
 * done. A deferred one goes back to the queue: a genuine deferral spends the
 * durable budget and backs off; a run the supervisor never admitted costs
 * nothing.
 */

import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";

/**
 * Consecutive deferrals after which an injected task is settled `failed`.
 * A real usage limit pauses the drain for its whole window, so a healthy task
 * defers about once per window; dozens of deferrals mean the harness keeps
 * failing in a way the worker does not recognize.
 */
export const MAX_INJECTED_DEFERRALS = 24;

/** Backoff cap between deferred attempts of one injected task. */
const MAX_INJECTED_DEFER_BACKOFF_MS = 60 * 60_000;

/**
 * Exponential backoff after the Nth consecutive deferral: 1m, 2m, 4m, ...,
 * capped at {@link MAX_INJECTED_DEFER_BACKOFF_MS}.
 *
 * @param deferCount - Consecutive deferrals including this one (1-based).
 */
export function injectedDeferBackoffMs(deferCount: number): number {
  const exponent = Math.min(Math.max(0, deferCount - 1), 20);
  return Math.min(60_000 * 2 ** exponent, MAX_INJECTED_DEFER_BACKOFF_MS);
}

/**
 * Settle a claimed row whose run came back deferred: requeue it untouched when
 * the run was never admitted (admission hold or drain), otherwise requeue it
 * with backoff or fail it once its budget is spent.
 */
export function settleDeferredInjectedTask(
  task: InjectedTask,
  options: {
    name: string;
    store: InjectedTaskStore;
    notAdmitted: boolean;
    now: () => number;
    maxDeferrals?: number;
    deferBackoffMs?: (deferCount: number) => number;
  },
): void {
  const { name, store } = options;
  if (options.notAdmitted) {
    store.requeue(task.id);
    console.log(`⏸️  [${name}] ${task.taskKey} waits until the worker starts new jobs`);
    return;
  }
  const maxDeferrals = options.maxDeferrals ?? MAX_INJECTED_DEFERRALS;
  const outcome = store.defer(task.id, {
    maxDeferrals,
    backoffMs: options.deferBackoffMs ?? injectedDeferBackoffMs,
    exhaustedMessage:
      `deferred ${maxDeferrals} times in a row without the agent harness doing the work; ` +
      `check the harness logs, then re-queue with \`devintern worker add --resume ${task.taskKey}\``,
    now: options.now(),
  });
  if (!outcome) return;
  if (outcome.requeued) {
    const retryAt = outcome.task.notBefore ?? options.now();
    console.log(
      `⏳ [${name}] ${task.taskKey} deferred (${outcome.task.deferCount}/${maxDeferrals}); ` +
        `next attempt after ${new Date(retryAt).toISOString()}`,
    );
  } else {
    console.error(
      `❌ [${name}] ${task.taskKey} failed: deferred ${outcome.task.deferCount} times in a row; ` +
        "giving up until it is re-queued",
    );
  }
}

/** Settle a skipped task, naming the reason a held one recorded. */
export function settleSkippedInjectedTask(
  task: Pick<InjectedTask, "id" | "taskKey">,
  options: { name: string; store: InjectedTaskStore; recorded: RunOutcomeHint | undefined },
): void {
  const why = options.recorded?.reason ?? "ticket unchanged since the incomplete attempt";
  options.store.finish(task.id, "done", `skipped: ${why}`);
  console.log(`⏭️  [${options.name}] ${task.taskKey} skipped; ${why}`);
}
