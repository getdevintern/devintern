/**
 * Holds ad-hoc queue rows whose agent harness cannot run now: a row pinned to
 * a harness, a row on its repo's own chain, or a row waiting for the harness a
 * usage limit interrupted it on (`usage_limit_resume = "wait"`).
 *
 * Every hold follows the live window, so clearing or moving a limit releases or
 * re-times the row. Pinned and own-chain rows also store the window end as
 * `not_before` (queue and dashboard wait text), which {@link HarnessHold.refresh}
 * keeps current.
 */

import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import { getWorkerFailover } from "../worker/failover";
import { harnessRunBlockedUntil, providerBlockedMessage } from "../worker/harness-block";
import { PROVIDER_BLOCKED_REASON } from "../worker/failover-types";

/** Log that a row waits for a pinned harness's limit, or for its repo's own chain. */
function logHarnessWait(
  source: string,
  task: InjectedTask,
  harness: string | undefined,
  until: number,
): void {
  console.log(
    `⏳ [${source}] ${task.taskKey} waits ` +
      (harness
        ? providerBlockedMessage(undefined, harness)
          ? `for ${harness}: ${PROVIDER_BLOCKED_REASON} `
          : `for ${harness}'s usage limit to reset `
        : "for its repo's agent harness ") +
      `(${new Date(until).toISOString()})`,
  );
}

interface HarnessHoldOptions {
  store: InjectedTaskStore;
  /** Harness a row waits for, or undefined; unset disables the hold. */
  waitingHarness?: (task: InjectedTask) => string | undefined;
  /** State of an unpinned row's own repo/team chain; see the acquirer option. */
  ownChainWait?: (task: InjectedTask) => number | null | undefined;
  /** Composed env of an unpinned row's run; see the acquirer option. */
  runEnv?: (task: InjectedTask) => Record<string, string | undefined> | undefined;
  /** Window end for a harness's usage limit, or `null` when it can run. */
  harnessLimitedUntil: (harness: string) => number | null;
}

export class HarnessHold {
  /** Window end last logged per task, so a wait is logged once per window. */
  private readonly logged = new Map<string, number>();

  constructor(
    private readonly source: string,
    private readonly options: HarnessHoldOptions,
  ) {}

  /** Requeue a claimed row while its pinned harness or own chain cannot run. */
  holdClaimed(task: InjectedTask): boolean {
    const until = this.blockedUntil(task);
    if (until === null) return false;
    this.options.store.requeue(task.id, until);
    this.logWaitOnce(task, task.agent?.harness, until);
    return true;
  }

  /** Release or re-time held pinned and own-chain rows whose window changed. */
  refresh(): void {
    for (const task of this.options.store.harnessHolds().list()) {
      const until = this.blockedUntil(task);
      if (until === task.notBefore) continue;
      this.options.store.harnessHolds().move(task.id, until);
      if (until === null) this.logged.delete(task.taskKey);
      else this.logWaitOnce(task, task.agent?.harness, until);
    }
  }

  /** When a pinned harness or own chain can run again, or `null` when it can now. */
  private blockedUntil(task: InjectedTask): number | null {
    const pinned = task.agent?.harness;
    return pinned
      ? this.options.harnessLimitedUntil(pinned)
      : (this.options.ownChainWait?.(task) ?? null);
  }

  /** Ids of pending rows to leave unclaimed until the harness they wait for is free. */
  heldRows(): number[] {
    if (!this.options.waitingHarness) return [];
    return this.options.store
      .listPending(-1)
      .filter((task) => {
        const wait = this.waitFor(task);
        if (!wait) return false;
        this.logWaitOnce(task, wait.harness, wait.until);
        return true;
      })
      .map((task) => task.id);
  }

  /**
   * Requeue a claimed row whose run was deferred while it waits for a usage
   * limit, outside its deferral budget. False when the row is not waiting.
   */
  settleDeferred(task: InjectedTask): boolean {
    if (this.settleNetworkBlocked(task)) return true;
    const wait = this.waitFor(task);
    if (!wait) return false;
    this.options.store.harnessHolds().requeueForUsageLimit(task.id, wait.until);
    // Log after the row is back to pending: readers of the log may inspect it.
    this.logWaitOnce(task, wait.harness, wait.until);
    return true;
  }

  /**
   * A provider network block is not the task's fault: requeue the row outside
   * its deferral budget until the harness is tried again. Judged on the chain
   * the row runs on: its pin, its repo/team's own chain, or the worker's.
   */
  private settleNetworkBlocked(task: InjectedTask): boolean {
    const failover = getWorkerFailover();
    const pinned = task.agent?.harness;
    const env = pinned ? undefined : this.options.runEnv?.(task);
    if (!failover || !providerBlockedMessage(env, pinned)) return false;
    const until = pinned ? failover.heldUntil(pinned) : harnessRunBlockedUntil(env, failover);
    if (!until) return false;
    this.options.store.harnessHolds().requeueForUsageLimit(task.id, until);
    console.log(
      `⏳ ${task.taskKey} requeued: ${PROVIDER_BLOCKED_REASON} ` +
        `(next try after ${new Date(until).toISOString()})`,
    );
    return true;
  }

  /** Harness and end of the usage limit the row waits out, when it is waiting. */
  private waitFor(task: InjectedTask): { harness: string; until: number } | undefined {
    if (task.agent?.harness) return undefined;
    const harness = this.options.waitingHarness?.(task);
    if (!harness) return undefined;
    const until = this.options.harnessLimitedUntil(harness);
    return until === null ? undefined : { harness, until };
  }

  /** Log a wait once per task and window. */
  private logWaitOnce(task: InjectedTask, harness: string | undefined, until: number): void {
    if (this.logged.get(task.taskKey) === until) return;
    this.logged.set(task.taskKey, until);
    logHarnessWait(this.source, task, harness, until);
  }
}
