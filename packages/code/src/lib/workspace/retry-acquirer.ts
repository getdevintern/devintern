/**
 * Dashboard retry queue acquirer (fleet mode).
 *
 * The dashboard's "retry this run" action inserts a `pending` row into the
 * shared `scheduled_retries` table (see `lib/run-retry.ts`); this acquirer
 * drains those rows through the normal fleet pipeline — routing, bare-clone
 * fetch, disposable per-task worktree, per-repo env, and the repo run lock —
 * with `--force` prepended so the incomplete-attempt retry gate is bypassed.
 *
 * Rows are claimed atomically, so a dashboard retry is never lost on worker
 * restart (a claimed-but-unfished row stays `running`; see the store) and a
 * busy repo re-queues the row for the next tick.
 */

import { startFirstTickInBackground } from "../acquirers/background-tick";
import type { Acquirer } from "../../worker";
import type { ScheduledRetry, ScheduledRetryStore } from "../state/run-retry";
import type { TaskExecutionResult } from "../acquirers/task-polling";
import { randomUUID } from "crypto";
import { getWorkerFailover } from "../worker/failover";
import { toRoutableTask } from "./router";
import { queueFailureReason } from "./queue-failure-reason";
import type { RoutableTask } from "./router";

export interface RetryQueueAcquirerOptions {
  store: ScheduledRetryStore;
  /** Shared workspace queue DB, for best-effort failed-run diagnostics. */
  runDbPath?: string;
  /** Fleet executor slice (same shape `createFleetTaskExecutor` returns). */
  execute: (
    taskKey: string,
    routable: RoutableTask,
    retry: ScheduledRetry,
    queueClaim: string,
    /** Call when the run actually starts; a deferred retry may never get there. */
    onStart: () => void,
  ) => Promise<TaskExecutionResult>;
  intervalSeconds: number;
  /**
   * Whether the harness chain is exhausted (usage-limited or cooling down).
   * A paused drain leaves queued retries untouched instead of claiming,
   * re-running, and requeueing one on every interval tick, which otherwise
   * floods the log for the whole limit window. Defaults to the process-wide
   * worker failover state.
   */
  isPaused?: () => boolean;
  /**
   * State of the retry's own repo/team harness chain: `undefined` when it
   * follows the worker's chain (and {@link isPaused}), `null` when it can run.
   */
  ownChainWait?: (retry: ScheduledRetry) => number | null | undefined;
  /** Rows of a held repository (one that needs a paid license) stay pending. */
  isRepoHeld?: (repo: string) => boolean;
  verbose?: boolean;
}

/** A retry was not started because its repository is held. */
export class RetryHeldError extends Error {
  constructor(readonly repo: string) {
    super(`repository "${repo}" is held`);
  }
}

/**
 * Poll the scheduled-retry table on a short interval so a dashboard-triggered
 * retry is picked up quickly — ahead of the slower task/review pollers.
 */
export class RetryQueueAcquirer implements Acquirer {
  readonly name = "retry-queue";
  private options: RetryQueueAcquirerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  /** Repositories that retries without a pinned one turned out to route to. */
  private readonly heldRoutes = new Map<number, string>();

  constructor(options: RetryQueueAcquirerOptions) {
    this.options = options;
  }

  /** Start draining: immediate first tick, then on the configured interval. */
  async start(): Promise<void> {
    console.log(`🔁 Draining scheduled dashboard retries every ${this.options.intervalSeconds}s`);
    // Arm the interval first, then run the first tick in the background: the
    // busy guard turns an interval fire during it into a no-op, and a long
    // first tick must not hold later acquirers (see background-tick.ts).
    this.timer = setInterval(() => void this.tick(), this.options.intervalSeconds * 1000);
    startFirstTickInBackground(this.name, () => this.tick());
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Claim and run every pending retry, oldest first, sequentially. Stops at
   * the first deferred row (it is back in the queue for the next tick), so a
   * requeued row is never re-claimed by the same drain.
   */
  async tick(): Promise<void> {
    if (this.busy) {
      return;
    }
    // Exhausted harness chain: claim nothing that follows it and log nothing
    // until the pause ends. The executor keeps its own pre-git guard for work
    // that starts between this check and the run.
    const paused = this.isPaused();
    if (paused && !this.options.ownChainWait) {
      return;
    }
    this.busy = true;
    try {
      for (;;) {
        const retry = this.options.store.claimNext(this.heldRetryIds(paused));
        if (!retry) {
          return;
        }
        if (!(await this.runOne(retry))) {
          return;
        }
      }
    } finally {
      this.busy = false;
    }
  }

  /**
   * Pending retries that cannot run now: their repository is held, or their
   * harness chain (own or the worker's) is limited.
   */
  private heldRetryIds(paused: boolean): number[] {
    const { store, ownChainWait, isRepoHeld } = this.options;
    if (!ownChainWait && !isRepoHeld) return [];
    return store
      .listPending()
      .filter((retry) => {
        const repo = retry.repo ?? this.heldRoutes.get(retry.id);
        if (repo && isRepoHeld?.(repo)) return true;
        if (!ownChainWait) return false;
        const wait = ownChainWait(retry);
        return wait === undefined ? paused : wait !== null;
      })
      .map((retry) => retry.id);
  }

  /** Whether the harness chain is exhausted and the drain must stay idle. */
  private isPaused(): boolean {
    return this.options.isPaused?.() ?? getWorkerFailover()?.allExhausted() ?? false;
  }

  /** Run one claimed retry; false when it was requeued for the next tick. */
  private async runOne(retry: ScheduledRetry): Promise<boolean> {
    const { store, execute, verbose } = this.options;
    // The dashboard picks the claim at schedule time so its audit entry links to this run.
    const queueClaim = retry.queueClaim ?? randomUUID();
    // Announced by the executor: a claimed row is not yet a run.
    let started = false;
    const onStart = () => {
      started = true;
      console.log(`🔁 [${this.name}] re-running ${retry.taskKey} (scheduled by ${retry.actor})`);
    };
    try {
      const result = await execute(
        retry.taskKey,
        toRoutableTask({ key: retry.taskKey, labels: [], components: [] }),
        retry,
        queueClaim,
        onStart,
      );
      if (result === true) {
        store.finish(retry.id, "done");
      } else if (result === "skipped") {
        // Defensive: the retry queue prepends `--force`, which bypasses the
        // gate. If a skip still happens, the row is settled, not failed.
        store.finish(retry.id, "done", "skipped: ticket unchanged since the incomplete attempt");
        console.log(`⏭️  [${this.name}] ${retry.taskKey} skipped; ticket unchanged`);
      } else if (result === "deferred") {
        // Repo busy (or otherwise not started): back to the queue; stop this
        // drain so the row is not re-claimed until the next tick.
        store.requeue(retry.id);
        const state = started ? "deferred after starting" : "not started yet";
        console.log(`⏳ [${this.name}] ${retry.taskKey} ${state}; still queued for the next tick`);
        return false;
      } else {
        store.finish(retry.id, "failed", queueFailureReason(this.options.runDbPath, queueClaim));
      }
    } catch (error) {
      if (error instanceof RetryHeldError) {
        store.requeue(retry.id);
        this.heldRoutes.set(retry.id, error.repo);
        // Carry on only if the row is now excluded, so it cannot be re-claimed.
        return this.options.isRepoHeld?.(error.repo) ?? false;
      }
      const message = error instanceof Error ? error.message : String(error);
      store.finish(retry.id, "failed", message);
      console.error(`❌ [${this.name}] ${retry.taskKey} failed: ${message}`);
    }
    if (verbose) {
      console.log(`   [${this.name}] ${retry.taskKey} settled`);
    }
    return true;
  }
}
