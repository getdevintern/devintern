/**
 * Injected-task queue acquirer (fleet mode).
 *
 * `devintern worker add` inserts a `pending` row into the shared
 * `injected_tasks` table (see `lib/state/injected-tasks.ts`); this acquirer
 * drains those rows through the normal fleet pipeline — bare-clone fetch,
 * disposable per-task worktree, per-repo env, and the shared concurrency
 * supervisor. The row names its repo explicitly, so no `[[routing.rules]]`
 * entry is required.
 *
 * Rows are claimed atomically, so an enqueued task is never lost on worker
 * restart (a claimed-but-unfinished row is failed by startup recovery; see
 * the store) and a busy repo re-queues the row for the next tick.
 */

import type { Acquirer } from "../../worker";
import type { InjectedCancelActor, InjectedTask } from "../state/injected-tasks";
import { randomUUID } from "crypto";
import type { DependencyGateDecision, MergeStateAnswer, StackBase } from "../dependencies/gate";
import { evaluateDependencyGate } from "../dependencies/gate";
import { overlayObservedPrState, prLookupKey } from "../dependencies/observed-pr-state";
import { applyStackBase } from "../dependencies/stacked-base";
import { getWorkerFailover } from "../worker/failover";
import { runCompletionMessage } from "../worker/run-outcome-protocol";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";
import { rewriteInjectedTaskFile } from "./injected-enqueue";
import { cleanExitFailureReason, queueFailureReason } from "./queue-failure-reason";
import { settleCancelledAndLog } from "./injected-cancel";
import { HarnessHold } from "./injected-harness-hold";
import { settleDeferredInjectedTask } from "./injected-deferral";
import type { CancelRequestMetadata } from "./injected-cancel";
import type { InjectedTaskAcquirerOptions } from "./injected-acquirer-options";

/**
 * Minimum time between code-host lookups for one dependency PR the gate is
 * waiting on (closed with unknown merge state, or still `open` locally).
 */
export const MERGE_STATE_LOOKUP_COOLDOWN_MS = 5 * 60_000;

/**
 * How long the acquirer waits on one merge-state lookup before giving up on
 * it for this cooldown window. Lookups never run inside the claim section, so
 * this bounds only how long a {@link InjectedTaskAcquirer.tick} promise stays
 * pending, not how long other tasks wait to start.
 */
export const MERGE_STATE_LOOKUP_TIMEOUT_MS = 30_000;

/** Source label surfaced in worker logs, run records, and the dashboard. */
export const INJECTED_TASK_SOURCE = "local:add";

/**
 * Poll the injected-task table on a short interval so `worker add` is picked
 * up quickly — ahead of the slower task/review pollers. Operator-initiated
 * work bypasses working windows, matching `worker run-now` and retries.
 */
/** Current value of a static or live concurrency cap (unbounded when unset). */
function resolveLimit(limit: number | (() => number) | undefined): number {
  if (limit === undefined) return Number.POSITIVE_INFINITY;
  return typeof limit === "function" ? limit() : limit;
}

export class InjectedTaskAcquirer implements Acquirer {
  readonly name = INJECTED_TASK_SOURCE;
  private options: InjectedTaskAcquirerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private claiming = false;
  private stopped = false;
  private inFlight = 0;
  private readonly inFlightByRepo = new Map<string, number>();
  /**
   * Task keys whose claimed run is currently executing in this process, with
   * the controller that stops its child. A `worker cancel` request reaches
   * this map through the control watcher; the entry is removed when the run
   * settles.
   */
  private readonly running = new Map<
    string,
    { controller: AbortController; cancellation?: CancelRequestMetadata }
  >();
  /**
   * Cancellations that arrived after the claim but before the run registered
   * its controller. `runOne` applies the request as soon as the controller
   * exists, closing the claim/registration race.
   */
  private readonly earlyCancellations = new Map<string, CancelRequestMetadata>();
  /**
   * Task keys this process claimed and has not settled. A claim precedes
   * {@link runOne} installing its controller. Rows another process claims are
   * absent, so the control handler stops the surviving child process group.
   */
  private readonly claimed = new Set<string>();

  private readonly harnessHold: HarnessHold;

  constructor(options: InjectedTaskAcquirerOptions) {
    this.options = options;
    this.harnessHold = new HarnessHold(this.name, {
      store: options.store,
      waitingHarness: options.waitingHarness,
      ownChainWait: options.ownChainWait,
      harnessLimitedUntil: (harness) => this.harnessLimitedUntil(harness),
    });
  }

  /**
   * Ask this worker to cancel a running task it owns.
   *
   * The child is aborted (SIGTERM to its process group, then SIGKILL after the
   * grace period) by the pipeline's abort handler. {@link runOne} then settles
   * the row `cancelled` and finalizes its run instead of treating the stop as a
   * failure. Returns false when this process does not own the task.
   */
  requestCancel(
    taskKey: string,
    options: { actor: InjectedCancelActor; reason?: string; graceMs?: number },
  ): boolean {
    const metadata: CancelRequestMetadata = {
      actor: options.actor,
      ...(options.reason ? { reason: options.reason } : {}),
      graceMs: options.graceMs ?? this.options.cancelGraceMs ?? 30_000,
    };
    const entry = this.running.get(taskKey);
    if (!entry) {
      // The row may be claimed by this process but not registered yet; only
      // then is an early request meaningful. A settled row, or one claimed by
      // another process, has no controller here: return false so the control
      // handler stops the surviving child process group directly.
      if (this.claimed.has(taskKey)) {
        this.earlyCancellations.set(taskKey, metadata);
        return true;
      }
      return false;
    }
    entry.cancellation = metadata;
    // Abort is idempotent; a repeated cancel updates the recorded reason so the
    // row carries the latest operator note.
    entry.controller.abort({ cancelGraceMs: metadata.graceMs });
    return true;
  }

  /** Whether this process currently owns a child for the task key. */
  ownsRunning(taskKey: string): boolean {
    return this.running.has(taskKey);
  }

  /**
   * Install the interval and kick off the first drain without waiting for it.
   *
   * Startup must never block on an injected task: `startWorker` starts its
   * acquirers sequentially, so awaiting the first drain would keep scheduled
   * automations, estimations, and event acquirers from starting until the
   * task settled. The supervisor and the caps below still bound execution.
   */
  async start(): Promise<void> {
    this.stopped = false;
    console.log(`📥 Draining injected tasks every ${this.options.intervalSeconds}s`);
    this.timer = setInterval(() => this.kick(), this.options.intervalSeconds * 1000);
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Start a drain, ignoring overlaps (the next interval will retry). */
  private kick(): void {
    if (this.stopped) return;
    void this.tick().catch((error) => {
      if (!this.options.store.isClosed()) {
        console.error(`❌ [${this.name}] drain failed: ${(error as Error).message}`);
      }
    });
  }

  /**
   * Claim pending tasks up to the available global/per-repo capacity and run
   * them concurrently. A deferred row (busy repo or exhausted harness) is
   * requeued for the next interval tick; it cannot spin here because this
   * drain never re-claims a row it already handled. The interval refills
   * freed slots without holding worker startup or another acquirer.
   *
   * The returned promise covers the executions started by this call, which
   * keeps tests deterministic; production callers use {@link start} or the
   * interval and never await it.
   */
  async tick(): Promise<void> {
    if (this.stopped || this.claiming || this.options.store.isClosed()) {
      return;
    }
    // Exhausted harness chain: claim no row that follows it and log nothing
    // until the pause ends. Rows pinned to a harness, or whose repo/team names
    // its own chain, follow those windows (below). The executor keeps its own
    // pre-git guard for work that starts between this check and the run.
    const paused = this.isPaused();
    this.harnessHold.refresh();
    const waiting = this.harnessHold.heldRows();
    const heldByPause = [
      ...waiting,
      ...(paused ? this.rowsOnWorkerChain() : []),
      ...this.rowsOfHeldRepos(),
    ];
    if (paused && !this.options.store.hasPending({ excludeIds: heldByPause })) {
      return;
    }
    this.claiming = true;
    const executions: Promise<void>[] = [];
    const excluded: number[] = [...heldByPause];
    const lookups: Promise<boolean>[] = [];
    try {
      // Dependency gate: rows still waiting on (or blocked by) a dependency
      // stay pending and are never claimed, so they take no concurrency slot
      // and never touch the deferral budget. The gate is synchronous: code-host
      // lookups it needs start in the background (collected in `lookups`) so
      // a slow or hung host never holds the claim section.
      // While paused only rows with their own harness are claimed; they are
      // gated inline below so a paused drain makes no code-host lookups for rows it cannot run.
      const ready = paused
        ? new Map<number, DependencyGateDecision>()
        : this.gatePendingDependencies(excluded, lookups);
      const admitting = !this.options.admissionsBlocked?.();
      while (admitting && this.hasCapacity()) {
        // `stop()` closes the store immediately after returning, but in-flight
        // `execute` calls may resolve later; writing then would reopen the
        // connection the successor worker has taken over. Leave those rows
        // `running` for that successor's orphan recovery instead.
        if (this.options.store.isClosed()) {
          break;
        }
        const task = this.options.store.claimNext(excluded, this.now());
        if (!task) {
          break;
        }
        // Avoid re-claiming a row we requeue in this same drain.
        excluded.push(task.id);
        if (this.harnessHold.holdClaimed(task)) continue;
        let decision = ready.get(task.id);
        if (task.dependsOn.length > 0 && !decision) {
          // Enqueued after the gate pass above: gate it now.
          decision = this.evaluateGate(task);
          if (decision.kind !== "ready") {
            this.options.store.requeue(task.id);
            this.recordGate(task, decision);
            continue;
          }
        }
        if (!this.hasRepoCapacity(task.repo)) {
          this.options.store.requeue(task.id);
          continue;
        }
        this.reserveSlot(task.repo);
        const stackBase = decision ? this.prepareDependencyBase(task, decision) : undefined;
        // Mark the claim before the promise chain yields: a cancel request can
        // arrive while `recordStackBaseHead` runs, before `runOne` registers
        // its controller.
        this.claimed.add(task.taskKey);
        executions.push(
          this.recordStackBaseHead(task, stackBase)
            .then(() => this.runOne(task))
            .finally(() => {
              this.claimed.delete(task.taskKey);
              this.releaseSlot(task.repo);
            }),
        );
      }
    } finally {
      this.claiming = false;
    }
    // A code-host answer can unblock a waiting row: re-gate as soon as the
    // lookups settle instead of a full interval later. Those PRs are now on
    // cooldown, so the re-tick does not look them up again.
    const regate = Promise.all(lookups).then((answers) =>
      answers.some(Boolean) && !this.stopped ? this.tick() : undefined,
    );
    await Promise.allSettled([...executions, regate]);
  }

  /** Pending rows whose repository is held. */
  private rowsOfHeldRepos(): number[] {
    const { isRepoHeld, store } = this.options;
    if (!isRepoHeld) return [];
    return store
      .listPending(Number.MAX_SAFE_INTEGER)
      .filter((task) => isRepoHeld(task.repo))
      .map((task) => task.id);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Last code-host merge-state lookup per dependency PR (cooldown). */
  private readonly mergeLookups = new Map<string, number>();

  /**
   * Final PR states the code host reported, per `repo#number`. Overlaid on the
   * local facts so an answer counts even when no `agent_prs` row could record
   * it (e.g. a run reported a PR the registry never saw).
   */
  private readonly observedPrStates = new Map<string, MergeStateAnswer>();

  /** Evaluate one row's dependency gate from local facts. */
  private evaluateGate(task: InjectedTask): DependencyGateDecision {
    const unsupported = this.options.dependenciesUnsupported;
    if (unsupported && task.dependsOn.length > 0) {
      return {
        kind: "blocked",
        reason: `depends on ${task.dependsOn.join(", ")}, but ${unsupported}`,
        statuses: [],
      };
    }
    const registered = this.options.isRepoRegistered;
    return evaluateDependencyGate(
      task.dependencyMode ?? "merged",
      this.options.store.dependencyFacts(task.dependsOn, task.repo).map((facts) => {
        const observed = overlayObservedPrState(task.repo, facts, this.observedPrStates, (key) => {
          this.observedPrStates.delete(key);
          this.mergeLookups.delete(key);
        });
        return facts.crossRepo && facts.repo && registered && !registered(facts.repo)
          ? { ...observed, repoUnavailable: true }
          : observed;
      }),
    );
  }

  /**
   * Gate every pending row that has dependencies: unsatisfied rows are added to
   * `excluded` (and their reason recorded for the queue view); satisfied rows
   * are returned with their decision so the claim can apply a stacked base.
   */
  private gatePendingDependencies(
    excluded: number[],
    lookups: Promise<boolean>[],
  ): Map<number, DependencyGateDecision> {
    const ready = new Map<number, DependencyGateDecision>();
    const { store } = this.options;
    for (const task of store.listPendingWithDependencies()) {
      const decision = this.evaluateGate(task);
      if (decision.kind === "waiting" && decision.mergeStateLookups.length > 0) {
        lookups.push(...this.startMergeStateLookups(task, decision));
      }
      if (decision.kind === "ready") {
        ready.set(task.id, decision);
      } else {
        excluded.push(task.id);
      }
      this.recordGate(task, decision);
    }
    return ready;
  }

  /**
   * Start (without awaiting) code-host lookups for the dependency PRs the gate
   * is waiting on. Answers land in {@link observedPrStates}, which the next
   * gate pass overlays; the caller must not await these inside the claim
   * section.
   *
   * @returns One promise per lookup started, resolving to whether it produced
   *   a `merged`/`closed` answer. Never rejects.
   */
  private startMergeStateLookups(
    task: InjectedTask,
    decision: Extract<DependencyGateDecision, { kind: "waiting" }>,
  ): Promise<boolean>[] {
    const resolve = this.options.resolveMergeState;
    if (!resolve) return [];
    const started: Promise<boolean>[] = [];
    for (const { key, pr, repo: dependencyRepo } of decision.mergeStateLookups) {
      // A cross-repo dependency's PR is asked of its own repo, with that
      // repo's credentials.
      const repo = dependencyRepo ?? task.repo;
      const lookupKey = prLookupKey(repo, pr.number);
      const last = this.mergeLookups.get(lookupKey);
      if (last !== undefined && this.now() - last < MERGE_STATE_LOOKUP_COOLDOWN_MS) continue;
      this.mergeLookups.set(lookupKey, this.now());
      started.push(
        this.withLookupTimeout(resolve({ repo, taskKey: key, pr })).then(
          (answer) => {
            if (!answer) return false;
            this.observedPrStates.set(lookupKey, answer);
            return true;
          },
          (error: unknown) => {
            console.warn(
              `⚠️  [${this.name}] could not check whether ` +
                `${repo === task.repo ? key : `${repo}:${key}`} PR #${pr.number} merged: ` +
                `${(error as Error).message}`,
            );
            return false;
          },
        ),
      );
    }
    return started;
  }

  /** Reject a lookup that has not settled within {@link MERGE_STATE_LOOKUP_TIMEOUT_MS}. */
  private withLookupTimeout<T>(lookup: Promise<T>): Promise<T> {
    const ms = this.options.mergeStateLookupTimeoutMs ?? MERGE_STATE_LOOKUP_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      timer.unref?.();
    });
    return Promise.race([lookup, timeout]).finally(() => clearTimeout(timer));
  }

  /** Persist the gate verdict on the row; log only when it changes. */
  private recordGate(task: InjectedTask, decision: DependencyGateDecision): void {
    const { store } = this.options;
    if (store.isClosed()) return;
    const state = decision.kind === "ready" ? null : decision.kind;
    const reason = decision.kind === "ready" ? null : decision.reason;
    if (!store.setDependencyState(task.id, state, reason)) return;
    if (decision.kind === "blocked") {
      console.warn(`⛔ [${this.name}] ${task.taskKey} blocked: ${decision.reason}`);
    } else if (decision.kind === "waiting") {
      console.log(`⏳ [${this.name}] ${task.taskKey} waiting: ${decision.reason}`);
    } else if (this.options.verbose) {
      console.log(`   [${this.name}] ${task.taskKey} dependencies satisfied`);
    }
  }

  /**
   * Materialize the description the run should see: a stacked task gains the
   * generated `Target branch:` section for its one unmerged dependency; any
   * other dependent task is rewritten from its original body so a stale base
   * from an earlier claim cannot linger.
   */
  private prepareDependencyBase(
    task: InjectedTask,
    decision: DependencyGateDecision,
  ): StackBase | undefined {
    if (task.dependsOn.length === 0 || decision.kind !== "ready") return undefined;
    const applied = applyStackBase(task.body, decision.stackedOn, (message) =>
      console.warn(`⚠️  [${this.name}] ${task.taskKey}: ${message}`),
    );
    // Recorded before the rewrite so dependents never read a stale base: a
    // merged PR of this task counts only once its stack base's work merged.
    this.options.store.setStackedOn(task.id, applied.stackedOn?.taskKey ?? null);
    // A re-claim (e.g. `--resume`) starts a new stacked build: forget the
    // previous claim's base head and closed-base block.
    this.options.store.setStackBaseSha(task.id, null);
    this.options.store.setStackNotice(task.id, null);
    try {
      rewriteInjectedTaskFile(task, applied.body);
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not rewrite ${task.taskKey}'s prompt: ${(error as Error).message}`,
      );
      return;
    }
    if (applied.stackedOn) {
      console.log(
        `🧱 [${this.name}] ${task.taskKey} stacked on ${applied.stackedOn.taskKey} ` +
          `PR #${applied.stackedOn.prNumber} (${applied.stackedOn.branch})`,
      );
    }
    return applied.stackedOn;
  }

  /**
   * Record the head of the branch a stacked task is about to branch from
   * (see {@link InjectedTaskAcquirerOptions.resolveBranchHead}). Best effort:
   * a failure only costs the restack its exact old-base hint.
   */
  private async recordStackBaseHead(
    task: InjectedTask,
    base: StackBase | undefined,
  ): Promise<void> {
    const resolve = this.options.resolveBranchHead;
    if (!base || !resolve) return;
    try {
      const sha = await this.withLookupTimeout(resolve(task.repo, base.branch));
      if (sha && !this.options.store.isClosed()) this.options.store.setStackBaseSha(task.id, sha);
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] ${task.taskKey}: could not read ${base.branch}'s head: ` +
          (error as Error).message,
      );
    }
  }

  /** Whether the harness chain is exhausted and the drain must stay idle. */
  private isPaused(): boolean {
    return this.options.isPaused?.() ?? getWorkerFailover()?.allExhausted() ?? false;
  }

  /** Pending rows that run on the worker's chain (no pin, no repo/team chain). */
  private rowsOnWorkerChain(): number[] {
    return this.options.store
      .listPending(-1)
      .filter((task) => !task.agent?.harness && this.options.ownChainWait?.(task) === undefined)
      .map((task) => task.id);
  }

  /** Window end for a pinned harness's usage limit, or `null` when it can run. */
  private harnessLimitedUntil(harness: string): number | null {
    const gate = this.options.harnessLimitedUntil;
    return gate ? gate(harness) : (getWorkerFailover()?.limitedUntil(harness) ?? null);
  }

  /** Whether another injected task may start globally right now. */
  private hasCapacity(): boolean {
    return this.inFlight < resolveLimit(this.options.maxConcurrency);
  }

  /** Whether another injected task may start for this repository right now. */
  private hasRepoCapacity(repo: string): boolean {
    return (this.inFlightByRepo.get(repo) ?? 0) < resolveLimit(this.options.maxConcurrencyPerRepo);
  }

  private reserveSlot(repo: string): void {
    this.inFlight += 1;
    this.inFlightByRepo.set(repo, (this.inFlightByRepo.get(repo) ?? 0) + 1);
  }

  private releaseSlot(repo: string): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const remaining = (this.inFlightByRepo.get(repo) ?? 0) - 1;
    if (remaining > 0) {
      this.inFlightByRepo.set(repo, remaining);
    } else {
      this.inFlightByRepo.delete(repo);
    }
  }

  /** Settle a skipped task, naming the reason a held one recorded. */
  private settleSkipped(
    task: Pick<InjectedTask, "id" | "taskKey">,
    recorded: RunOutcomeHint | undefined,
  ): void {
    const why = recorded?.reason ?? "ticket unchanged since the incomplete attempt";
    this.options.store.finish(task.id, "done", `skipped: ${why}`);
    console.log(`⏭️  [${this.name}] ${task.taskKey} skipped; ${why}`);
  }

  /**
   * Put a deferred row back in the queue. An admitted run that waits for the
   * harness a usage limit interrupted it on is held outside its budget.
   */
  private settleDeferred(task: InjectedTask, notAdmitted: boolean): void {
    if (!notAdmitted && this.harnessHold.settleDeferred(task)) return;
    settleDeferredInjectedTask(task, {
      ...this.options,
      name: this.name,
      notAdmitted,
      now: () => this.now(),
    });
  }

  /** Run one claimed task and settle its row. */
  private async runOne(task: InjectedTask): Promise<void> {
    const { store, execute, verbose } = this.options;
    const queueClaim = randomUUID();
    const controller = new AbortController();
    const running: { controller: AbortController; cancellation?: CancelRequestMetadata } = {
      controller,
    };
    this.running.set(task.taskKey, running);
    const early = this.earlyCancellations.get(task.taskKey);
    if (early) {
      this.earlyCancellations.delete(task.taskKey);
      running.cancellation = early;
      controller.abort({ cancelGraceMs: early.graceMs });
    }
    console.log(`📥 [${this.name}] running ${task.taskKey} → ${task.repo}`);
    try {
      let recorded: RunOutcomeHint | undefined;
      let notAdmitted = false;
      const result = await execute(task, queueClaim, {
        signal: controller.signal,
        onOutcome: (outcome) => {
          recorded = outcome;
        },
        onNotAdmitted: () => {
          notAdmitted = true;
        },
      });
      if (store.isClosed()) {
        return;
      }
      if (running.cancellation) {
        settleCancelledAndLog(this.name, this.options.store, task, running.cancellation, {
          runDbPath: this.options.runDbPath,
          queueClaim,
          exitedCleanly: result === true,
        });
        return;
      }
      if (result === true) {
        // The pipeline exits cleanly after recording a delivery failure it
        // reports on the run (pushed, but no PR), so the run record decides.
        const failure = cleanExitFailureReason(this.options.runDbPath, queueClaim);
        if (failure === undefined) {
          store.finish(task.id, "done");
          if (recorded?.status === "escalated") {
            console.log(runCompletionMessage(this.name, true, recorded, `${task.taskKey} `));
          }
        } else {
          store.finish(task.id, "failed", failure);
          console.error(`❌ [${this.name}] ${task.taskKey} failed: ${failure}`);
        }
      } else if (result === "skipped") {
        // Defensive: a skip means the ticket was left untouched, which is a
        // settled row rather than a failure.
        this.settleSkipped(task, recorded);
      } else if (result === "deferred") {
        // Harness exhausted or unable to start: back to the queue with backoff,
        // under a durable consecutive-deferral budget so an unrecognized
        // harness failure cannot re-run the task every tick forever.
        // A run rejected by an admission hold costs no budget or backoff.
        this.settleDeferred(task, notAdmitted);
      } else if (result === "interrupted") {
        // A graceful shutdown aborted this run's child, so its failure is an
        // artifact of the drain, not the pipeline. Leave the row claimed: the
        // successor worker's startup recovery settles it from the run record,
        // and a settle here would race the store close that follows the drain.
        // A genuine failure that merely happens during the shutdown window
        // arrives as `false` and is settled below, keeping its real outcome.
        console.log(
          `⏸️  [${this.name}] ${task.taskKey} interrupted by worker shutdown; ` +
            "left running for the next worker to resume",
        );
      } else {
        store.finish(task.id, "failed", queueFailureReason(this.options.runDbPath, queueClaim));
      }
    } catch (error) {
      if (store.isClosed()) {
        return;
      }
      // A cancellation can make the executor throw (for example a team lookup
      // that runs after the abort). Settlement must still be `cancelled`, never
      // `failed`, because the operator asked for the stop.
      if (running.cancellation) {
        settleCancelledAndLog(this.name, store, task, running.cancellation, {
          runDbPath: this.options.runDbPath,
          queueClaim,
          exitedCleanly: false,
        });
        return;
      }
      // Fallback for an executor that throws on a drain (rather than reporting
      // `"interrupted"`): its row must stay claimed for startup recovery.
      if (this.options.isDraining?.()) {
        console.log(
          `⏸️  [${this.name}] ${task.taskKey} interrupted by worker shutdown; ` +
            "left running for the next worker to resume",
        );
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      store.finish(task.id, "failed", message);
      console.error(`❌ [${this.name}] ${task.taskKey} failed: ${message}`);
    } finally {
      this.running.delete(task.taskKey);
      if (verbose && !store.isClosed()) {
        console.log(`   [${this.name}] ${task.taskKey} settled`);
      }
    }
  }
}
