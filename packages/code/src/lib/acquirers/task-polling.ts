/**
 * Task polling acquirer (worker Mode 1): the detect-then-evaluate loop.
 *
 * Each tick:
 * 1. Detect — the tracker's change detector answers "did anything change
 *    since the persisted cursor?" (cheap, cursor-based).
 * 2. Evaluate — re-run the user's configured query via the tracker's
 *    `searchTasks` to get the tasks that are actually ready.
 * 3. Dedupe — skip tasks already picked up at the same `updated` stamp
 *    (`processed_events`), so a task re-enters only when it changes again.
 *    Skips are logged when nothing new is claimed. An empty stamp is sticky
 *    (tracker search must return `updated`) and is warned on.
 * 4. Execute — hand each ready task to the executor. The detect/evaluate/claim
 *    phase is gated against overlap, but the executions are not: polling keeps
 *    running on its interval so newly available tasks fill free concurrency
 *    slots without waiting for the current batch to finish.
 *
 * The cursor advances once a tick's executions settle; a crash mid-tick
 * re-detects on restart and the dedupe prevents double execution. An edit to a
 * task whose run is still in flight advances the cursor too, but its unclaimed
 * stamp is persisted durably and re-admitted once that run settles — or on the
 * next start after a crash — so the cursor is not held (and the tracker
 * re-queried) for the whole run. A deferred task is tracked the same way, so it
 * is re-evaluated even when an overlapping tick already advanced the cursor.
 */

import { AdmissionHoldNotice } from "./admission-hold-notice";
import { startFirstTickInBackground } from "./background-tick";
import { PendingRescans } from "./pending-rescans";
import type { TaskExecutionResult } from "./run-task-cli";
import { logTaskPollEvaluation } from "./task-poll-evaluation";
import type { TaskPollEvaluation } from "./task-poll-evaluation";
import { WaitingRechecks } from "./waiting-recheck";
import { runCompletionMessage } from "../worker/run-outcome-protocol";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";

import type { ChangeDetector } from "./change-detector";
import type { PickupGate } from "../worker/schedule";
import { TASK_POLL_LAST_DRAIN_KEY } from "../state/worker-state";
import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";
import type { Acquirer } from "../../worker";
import { harnessBlockedReason } from "../worker/harness-block";

export type { TaskExecutionResult } from "./run-task-cli";
export { WAITING_RECHECK_MAX_MS, waitingRecheckDelayMs } from "./waiting-recheck";

export interface ReadyTask {
  key: string;
  updated?: string;
}

/**
 * Outcome of a polled task execution: a {@link TaskExecutionResult}, or
 * `"waiting"` when the dependency gate held the ticket back on its blockers
 * without starting anything, so it is re-evaluated on every poll until they
 * are satisfied. Only the fleet executor's gated path produces `"waiting"`.
 */
export type TaskPollOutcome = TaskExecutionResult | "waiting";

/** Dedupe key for a ready task: one execution per `(key, update stamp)`. */
export function processedTaskId(task: ReadyTask): string {
  return `task:${task.key}:${task.updated?.trim() ?? ""}`;
}

function hasUpdateStamp(task: ReadyTask): boolean {
  return Boolean(task.updated?.trim());
}

export interface TaskPollingAcquirerOptions {
  trackerType: string;
  /** The user's task-selection query (same language as `--query`). */
  query: string | (() => string | undefined);
  intervalSeconds: number;
  detector: ChangeDetector;
  workerState: WorkerState;
  queue: WebhookQueue;
  /** Evaluate step: run the user's query (injected for tests). */
  searchTasks: (query: string) => Promise<{ tasks: ReadyTask[] }>;
  /** Execute step: process, fail, or defer one ready task (injected for tests). */
  executeTask: (
    taskKey: string,
    onOutcome: (outcome: RunOutcomeHint) => void,
  ) => Promise<TaskPollOutcome>;
  /**
   * Actioned gate: `true` when the task already produced a PR and has not
   * changed since, so it must not be re-implemented even though it still
   * matches the sweep query. Injected by the workspace wiring, which has
   * tracker access to compare the ticket's current signal (see
   * lib/task/actioned-state.ts). Omitted in focused tests.
   */
  isTaskActionedUnchanged?: (task: ReadyTask) => Promise<boolean>;
  /**
   * Keys another acquirer currently owns (a pending or running dashboard
   * retry in `scheduled_retries`). The poller never starts a held key: its
   * own `inFlightKeys` cannot see a run the retry drain started, and that
   * run's transition and comment bump the ticket's stamp mid-run. A held key
   * is remembered like an in-flight edit and re-evaluated once the hold
   * clears, when the actioned gate sees the settled run's marker.
   */
  heldTaskKeys?: () => ReadonlySet<string>;
  /**
   * Working-window gate (quiet hours). When closed, ticks start no new
   * detection/evaluation/execution; already-running executions finish
   * naturally. Manual overrides and startup catch-up are the gate's decisions
   * surfaced as one-shot bypasses.
   */
  gate?: PickupGate;
  /**
   * Optional live capacity snapshot used for verbose diagnostics, so a stalled
   * worker is observable as "N in flight, M slots free".
   */
  capacity?: () => { available: number; inFlight: number };
  /**
   * Harness-chain gate: the epoch-ms time the chain becomes usable again while
   * every harness is usage-limited, else `undefined`. While it returns a future
   * time the tick claims nothing and runs no detection or search, so the
   * cursor and pending re-admissions are kept for the first tick after the
   * limit clears. Wired to the worker failover state; omitted in focused tests.
   */
  harnessBlockedUntil?: () => number | undefined;
  /**
   * Per-task harness gate for a source whose tasks run on different chains:
   * `true` while this task's chain cannot run. The task is left unclaimed and
   * pending, without holding back the cursor or other tasks.
   */
  isTaskHarnessBlocked?: (taskKey: string) => boolean;
  /**
   * Whether the worker is rejecting new jobs (waiting to restart, or shutting
   * down). While `true` the tick claims nothing and runs no detection or
   * search, so the cursor, pending re-admissions, and a queued manual pickup
   * are kept for the first tick after the hold.
   */
  admissionsBlocked?: () => boolean;
  /** Clock for the waiting re-check backoff (injected for tests). */
  now?: () => number;
  verbose?: boolean;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();

/**
 * How long one detect/evaluate/claim phase may run before a skipped tick says
 * so. Ticks never overlap that phase, so a tracker request that does not
 * return holds every later pickup; this makes the hold visible in the log.
 */
export const POLL_STALL_NOTICE_MS = 60_000;

/** What one tick's executions and cursor bookkeeping share. */
interface PollBatch {
  executions: Promise<void>[];
  /** A claimed task was deferred: it never started. */
  deferred: boolean;
  /** Detection, evaluation, or claiming failed partway. */
  evaluateFailed: boolean;
  /** Cursor when the tick began. */
  cursorBefore: string | null;
  /** Cursor detection reported. */
  nextCursor: string | null;
}

/**
 * Polling acquirer for one tracker source.
 */
export class TaskPollingAcquirer implements Acquirer {
  readonly name: string;
  private options: TaskPollingAcquirerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  /** When the running detect/evaluate/claim phase started (set while busy). */
  private busySince = 0;
  /** Whether the running phase was already reported as stalled. */
  private stallNoticed = false;
  /** Task keys with an execution in flight, to avoid running one key twice at once. */
  private readonly inFlightKeys = new Set<string>();
  /**
   * Tasks that must be re-admitted once their run settles. Covers both a task
   * edited mid-run and a deferred task whose claim was released.
   */
  private readonly pendingRescans: PendingRescans;
  /** Tickets the dependency gate held back on their last pickup. */
  private readonly waitingRechecks = new WaitingRechecks();
  private readonly gateErrors = new Set<string>();
  /** Resume time of the harness-chain pause last logged, so it is logged once. */
  private pausedUntil: number | undefined;
  /** Keys the per-task harness gate is holding, so each hold is logged once. */
  private readonly harnessHeldKeys = new Set<string>();
  private readonly admissionHold: AdmissionHoldNotice;

  constructor(options: TaskPollingAcquirerOptions) {
    this.options = options;
    this.name = `poll:${options.trackerType}`;
    this.pendingRescans = new PendingRescans(
      options.detector.source,
      options.workerState,
      (operation, fallback) => this.scheduleGuard(operation, fallback),
    );
    this.admissionHold = new AdmissionHoldNotice(options.admissionsBlocked, {
      held:
        `⏸️  [${this.name}] pickup paused: the worker is not starting new work ` +
        "(waiting to restart or shutting down); ready tasks start afterwards",
      resumed: `▶️  [${this.name}] pickup resumed: the worker is starting new work again`,
    });
  }

  /** Start polling: immediate first tick, then on the configured interval. */
  async start(): Promise<void> {
    if (this.timer) return;
    const query = this.resolveQuery();
    console.log(
      `🔎 Polling ${this.options.trackerType} every ${this.options.intervalSeconds}s ` +
        `(query: ${query ?? "disabled until task_query is configured"})`,
    );
    const lastDrainAt = this.readLastDrainAt();
    // Arm the interval before the first batch settles: the startup/catch-up
    // drain must also keep polling while its executions run, and a slow first
    // batch must not delay the cadence.
    this.timer = setInterval(() => void this.tick(), this.options.intervalSeconds * 1000);
    if (this.options.gate?.shouldCatchUpOnStart(lastDrainAt)) {
      // The laptop slept through the entire previous window; drain once now
      // instead of waiting for the next one.
      console.log(`🌙 [${this.name}] working window(s) elapsed while idle; running catch-up drain`);
      startFirstTickInBackground(this.name, () => this.tick({ ignoreGate: true }));
    } else {
      startFirstTickInBackground(this.name, () => this.tick());
    }
  }

  private readLastDrainAt(): number | null {
    try {
      const raw = this.options.workerState.getMeta(TASK_POLL_LAST_DRAIN_KEY);
      if (!raw) return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Stop polling (in-flight executions continue until the supervisor drains). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Apply a new poll cadence without restarting (live workspace config
   * reload). Re-arms the repeating timer with the new interval.
   */
  updateInterval(intervalSeconds: number): void {
    this.options.intervalSeconds = intervalSeconds;
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.tick(), intervalSeconds * 1000);
  }

  /**
   * One detect → evaluate → dedupe → execute cycle. The detect/evaluate/claim
   * phase is skipped while busy, while the worker admits no new jobs, while
   * every harness is usage-limited, and while the working-window gate is closed
   * (unless overridden for a manual run or startup catch-up). The scheduled
   * executions are awaited only after the busy gate is released, so the next
   * interval tick keeps polling and fills free concurrency slots while the
   * current batch runs.
   */
  async tick(bypass: { ignoreGate?: boolean } = {}): Promise<void> {
    if (this.busy) {
      this.noticeStalledPhase();
      return;
    }
    const query = this.resolveQuery();
    if (!query) return;

    if (!this.pickupAllowed(bypass)) return;

    this.busy = true;
    this.busySince = this.now();
    this.stallNoticed = false;

    const batch: PollBatch = {
      executions: [],
      deferred: false,
      evaluateFailed: false,
      cursorBefore: null,
      nextCursor: null,
    };
    await this.detectAndClaim(query, batch);

    const outcomes = await Promise.allSettled(batch.executions);
    const rejected = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    if (rejected) {
      console.warn(`⚠️  [${this.name}] polling tick failed: ${(rejected.reason as Error).message}`);
    }

    // After a failed evaluation, leave the cursor untouched so the next tick
    // re-detects the same change instead of skipping its tasks.
    if (batch.evaluateFailed) return;
    if (batch.deferred) {
      this.rollBackCursor(batch);
      return;
    }
    if (!rejected) this.advanceCursor(batch);
  }

  /**
   * The busy phase of a tick: detect a change, evaluate the query, and claim
   * and start the ready tasks into `batch`. Releases the busy gate itself, as
   * soon as the last task is claimed.
   */
  private async detectAndClaim(query: string, batch: PollBatch): Promise<void> {
    const { detector, workerState, searchTasks } = this.options;
    try {
      // Replay any pending re-admissions persisted before a restart before
      // deciding whether this tick has work to evaluate.
      this.pendingRescans.load();
      batch.cursorBefore = workerState.getCursor(detector.source)?.cursorValue ?? null;
      const detection = await detector.changesSince(batch.cursorBefore);
      batch.nextCursor = detection.nextCursor;
      // A task edited mid-run or deferred keeps a pending stamp. Re-evaluate
      // once its run has settled — not on every tick — so the cursor can
      // advance while the potentially many-minute agent run is still in flight.
      const heldAtStart = this.heldKeys();
      const hasReadyPending = this.pendingRescans
        .keys()
        .some((key) => this.pendingReady(key, this.now(), heldAtStart));
      if (!detection.changed && !hasReadyPending) return;

      const { tasks } = await searchTasks(query);
      // Snapshot the held keys before the actioned gate and again after it.
      // A held run records its actioned marker before its hold clears, so a
      // key that was held when the gate began may have been judged against
      // the pre-run marker; skipping it is the only safe answer. A hold that
      // starts while the gate is reading is caught by the second snapshot.
      const heldBefore = this.heldKeys();
      // Resolve the actioned gate for every candidate before claiming any:
      // batching keeps the async tracker reads out of the per-task claim loop
      // so releasing the busy gate is not delayed by an in-flight execution
      // starting mid-loop (see the pending-rescan timing the tests pin).
      const actionedKeys = await this.resolveActionedKeys(tasks);
      const held = new Set([...heldBefore, ...this.heldKeys()]);
      this.claimReadyTasks(tasks, actionedKeys, held, batch);
    } catch (error) {
      // Detection, evaluation, or claim failed partway: do not advance the
      // cursor, or the detected change would be silently consumed and its
      // tasks skipped until the ticket is edited again.
      batch.evaluateFailed = true;
      console.warn(`⚠️  [${this.name}] polling tick failed: ${(error as Error).message}`);
    } finally {
      // Release the polling gate before awaiting the batch: polling must keep
      // picking up newly available tasks while these executions run.
      this.busy = false;
    }
  }

  /**
   * Claim and start every matched task nothing holds back, then log the
   * evaluation and drop bookkeeping for tasks the search no longer returns.
   * Synchronous on purpose: the claim loop must not yield mid-batch.
   */
  private claimReadyTasks(
    tasks: readonly ReadyTask[],
    actionedKeys: ReadonlySet<string>,
    held: ReadonlySet<string>,
    batch: PollBatch,
  ): void {
    const { detector, workerState, queue, verbose } = this.options;
    const evaluation: TaskPollEvaluation = {
      matched: tasks.length,
      pickedUp: 0,
      skipped: [],
      actionedSkips: [],
      heldSkips: [],
      missingStamp: [],
    };
    /** Keys left unclaimed this tick (see holdUnclaimed): kept pending. */
    const backedOff = new Set<string>();

    for (const task of tasks) {
      const externalId = processedTaskId(task);
      if (!hasUpdateStamp(task)) {
        evaluation.missingStamp.push(task.key);
      }
      if (held.has(task.key)) {
        // Another acquirer (a scheduled dashboard retry) owns the ticket.
        // Keep the stamp pending so a genuine edit made meanwhile is
        // re-evaluated once the hold clears, instead of being dropped.
        evaluation.heldSkips.push(task.key);
        this.pendingRescans.remember(task.key, externalId);
        continue;
      }
      // Already actioned (a PR exists) and unchanged: keep it out of the
      // sweep even though the query still matches, until a human changes it.
      if (actionedKeys.has(task.key)) {
        evaluation.actionedSkips.push(task.key);
        continue;
      }
      if (queue.hasProcessed(detector.source, externalId)) {
        evaluation.skipped.push(task.key);
        continue;
      }
      if (this.holdUnclaimed(task.key, externalId)) {
        backedOff.add(task.key);
        continue;
      }
      // This stamp is being admitted now: drop any pending marker for it.
      this.pendingRescans.forget(task.key);
      // Mark before executing: a persistently failing task must not loop
      // every tick. It re-enters when the ticket is updated again (new
      // stamp), and the pipeline's own incomplete-attempt check guards
      // the retry. An empty stamp is also sticky — tracker search must
      // return `updated` or a later edit cannot retrigger this task.
      queue.markProcessed(detector.source, externalId);

      evaluation.pickedUp++;
      // A ticket the dependency gate keeps holding back is re-checked every
      // tick; announce only its first pickup (the gate logs verdict changes).
      if (!this.waitingRechecks.has(task.key)) {
        console.log(`\n📌 [${this.name}] picking up ${task.key}`);
      }
      this.inFlightKeys.add(task.key);
      batch.executions.push(this.runClaimedTask(task.key, externalId, batch));
    }

    logTaskPollEvaluation(this.name, evaluation, verbose);
    // Remember that a drain ran so working-window catch-up can tell an
    // elapsed-but-idle window apart from one that was already served.
    this.scheduleGuard(
      () => workerState.setMeta(TASK_POLL_LAST_DRAIN_KEY, String(Date.now())),
      undefined,
    );
    this.logCapacity(evaluation.pickedUp, verbose);
    // A pending stamp that is neither still in flight nor returned by
    // search is no longer eligible; drop it so it cannot force future
    // re-evaluations forever.
    this.pendingRescans.prune(
      (key) => this.inFlightKeys.has(key) || backedOff.has(key) || held.has(key),
    );
    // A held-back ticket the search no longer returns starts afresh.
    const returned = new Set(tasks.map((task) => task.key));
    this.waitingRechecks.prune((key) => returned.has(key) || this.inFlightKeys.has(key));
  }

  /**
   * Execute one claimed task and settle its claim: a task that never started
   * is unclaimed and kept pending; any other outcome keeps the dedupe claim.
   */
  private async runClaimedTask(key: string, externalId: string, batch: PollBatch): Promise<void> {
    const { detector, queue, executeTask } = this.options;
    try {
      let recorded: RunOutcomeHint | undefined;
      const result = await executeTask(key, (outcome) => {
        recorded = outcome;
      });
      if (result === "waiting") {
        // Held back by its blockers (the gate logged why). Unlike a deferral
        // the cursor stays put: nothing about the ticket changed, so only this
        // key is re-admitted on the next tick, which re-runs the gate.
        this.waitingRechecks.recordWait(key, externalId, this.now(), this.options.intervalSeconds);
        queue.unmarkProcessed(detector.source, externalId);
        this.pendingRescans.remember(key, externalId);
        return;
      }
      this.waitingRechecks.clear(key);
      if (result === "deferred") {
        // The task never started. Release the provisional claim and track the
        // key explicitly so the same tracker change is re-evaluated on the next
        // tick even when an overlapping tick already advanced the cursor past
        // it (the best-effort rollback in rollBackCursor is not always
        // possible). Other tasks completed in this tick stay deduped.
        queue.unmarkProcessed(detector.source, externalId);
        this.pendingRescans.remember(key, externalId);
        batch.deferred = true;
        console.log(`⏳ [${this.name}] ${key} deferred; will retry next poll`);
      } else if (result === "skipped") {
        // The retry gate skipped an unchanged incomplete ticket. This is not a
        // run: report it as skipped, and keep the dedupe claim so it stays out
        // of the sweep until the ticket changes.
        const why = recorded?.reason ?? "previous attempt reported incomplete; ticket unchanged";
        console.log(`⏭️  [${this.name}] ${key} skipped (${why})`);
      } else {
        console.log(runCompletionMessage(this.name, result === true, recorded, `${key} `));
      }
    } finally {
      this.inFlightKeys.delete(key);
    }
  }

  /**
   * A deferred task never started. Roll the cursor back to where this tick
   * began so the change is re-detected next tick; dedupe keeps completed
   * siblings from re-running. Deleting the row is only correct when there
   * was no prior cursor — otherwise a sync-token tracker would be forced
   * into a full resync, and an overlapping tick's progress would be lost.
   */
  private rollBackCursor({ cursorBefore, nextCursor }: PollBatch): void {
    const { detector, workerState } = this.options;
    if (cursorBefore === null) {
      this.scheduleGuard(() => workerState.clearCursor(detector.source), undefined);
      return;
    }
    this.replaceCursor(nextCursor, cursorBefore);
  }

  /** Move the cursor past the change this tick served. */
  private advanceCursor({ cursorBefore, nextCursor }: PollBatch): void {
    if (nextCursor === null || nextCursor === cursorBefore) return;
    this.replaceCursor(cursorBefore, nextCursor);
  }

  /**
   * Compare-and-set: overlapping ticks must not regress a newer cursor.
   * Both the read and the write go through the guard: a bookkeeping failure
   * must degrade to a warning, never crash the fire-and-forget tick.
   */
  private replaceCursor(expected: string | null, value: string): void {
    const { detector, workerState } = this.options;
    const current = this.scheduleGuard(
      () => workerState.getCursor(detector.source)?.cursorValue ?? null,
      null,
    );
    if (current === expected) {
      this.scheduleGuard(() => workerState.setCursor(detector.source, value), undefined);
    }
  }

  /**
   * A tick found the previous detect/evaluate/claim phase still running. Say
   * once, after {@link POLL_STALL_NOTICE_MS}, that new pickups wait on it.
   */
  private noticeStalledPhase(): void {
    if (this.stallNoticed) return;
    const waitedMs = this.now() - this.busySince;
    if (waitedMs < POLL_STALL_NOTICE_MS) return;
    this.stallNoticed = true;
    console.warn(
      `⏳ [${this.name}] no new tasks are picked up: the poll started ${Math.round(waitedMs / 1000)}s ago ` +
        "is still waiting on the tracker; polling resumes when it returns or fails",
    );
  }

  /**
   * Actioned gate: `true` when the task already produced a PR and has not
   * changed since, so it must be skipped even though the query still matches.
   */
  private async isActionedUnchanged(task: ReadyTask): Promise<boolean> {
    if (!this.options.isTaskActionedUnchanged) return false;
    return this.options.isTaskActionedUnchanged(task);
  }

  /**
   * Resolve the actioned gate for a whole batch before any task is claimed, so
   * the async tracker reads never interleave with the claim loop (which must
   * reach the busy-gate release without yielding mid-batch).
   */
  private async resolveActionedKeys(tasks: ReadyTask[]): Promise<Set<string>> {
    const actioned = new Set<string>();
    if (!this.options.isTaskActionedUnchanged) return actioned;
    const decisions = await Promise.all(
      tasks.map(async (task) => ((await this.isActionedUnchanged(task)) ? task.key : null)),
    );
    for (const key of decisions) {
      if (key !== null) actioned.add(key);
    }
    return actioned;
  }

  /**
   * Pre-tick gates: the admission hold and the harness-chain pause, then the
   * working window (quiet hours) unless bypassed. The first two run first so a
   * queued manual pickup is not consumed by a tick that could not start
   * anything anyway.
   * Gated out means no detection, no evaluation, no new tasks, and no cursor
   * movement; whatever is already running finishes naturally.
   */
  private pickupAllowed(bypass: { ignoreGate?: boolean }): boolean {
    if (this.admissionHold.holds() || this.harnessPaused()) return false;
    const gate = this.options.gate;
    if (bypass.ignoreGate || !gate) return true;
    if (this.scheduleGuard(() => gate.consumeManualPickup(), false)) {
      console.log(`▶️  [${this.name}] manual run requested; draining now`);
      return true;
    }
    return this.scheduleGuard(() => gate.pickupAllowed(), true);
  }

  /**
   * Harness-chain pause: while every harness is usage-limited, picking tasks up
   * would only claim, defer, and unclaim each one on every tick. Logs the pause
   * once (again only when the resume time moves) and once more on resume.
   */
  private harnessPaused(): boolean {
    const resolve = this.options.harnessBlockedUntil;
    if (!resolve) return false;
    const until = this.scheduleGuard(resolve, undefined);
    if (until !== undefined && until > Date.now()) {
      if (this.pausedUntil !== until) {
        this.pausedUntil = until;
        this.pendingRescans.load();
        const waiting = this.pendingRescans.size;
        const waitingNote = waiting > 0 ? `; ${waiting} task(s) waiting` : "";
        console.log(
          `⏳ [${this.name}] pickup paused: ${harnessBlockedReason(until)}${waitingNote}`,
        );
      }
      return true;
    }
    if (this.pausedUntil !== undefined) {
      this.pausedUntil = undefined;
      console.log(`▶️  [${this.name}] pickup resumed: an agent harness is available again`);
    }
    return false;
  }

  /** Whether this task's own harness chain cannot run right now. */
  private taskHarnessBlocked(key: string): boolean {
    const blocked = this.options.isTaskHarnessBlocked;
    return blocked ? this.scheduleGuard(() => blocked(key), false) : false;
  }

  /** Whether a ready task must stay unclaimed for a later tick. */
  private holdUnclaimed(key: string, externalId: string): boolean {
    if (this.waitingRechecks.notDue(key, externalId, this.now())) return true;
    if (this.inFlightKeys.has(key)) {
      // The same task is still running (it was edited mid-run). Advance the
      // cursor past the edit instead of holding it, and persist the unclaimed
      // stamp so the settled run (or a restart) re-admits it exactly once,
      // rather than running one task twice concurrently.
      this.pendingRescans.remember(key, externalId);
      return true;
    }
    if (!this.taskHarnessBlocked(key)) {
      this.harnessHeldKeys.delete(key);
      return false;
    }
    if (!this.harnessHeldKeys.has(key)) {
      this.harnessHeldKeys.add(key);
      console.log(`⏳ [${this.name}] ${key} waits for its agent harness to be available`);
    }
    this.pendingRescans.remember(key, externalId);
    return true;
  }

  /** Keys another acquirer owns right now; a lookup failure holds nothing. */
  private heldKeys(): ReadonlySet<string> {
    const resolve = this.options.heldTaskKeys;
    if (!resolve) return EMPTY_KEYS;
    return this.scheduleGuard(resolve, EMPTY_KEYS);
  }

  /** Clock for the waiting re-check backoff. */
  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** A pending re-admission is ready once nothing holds it: run, retry, backoff, or harness. */
  private pendingReady(key: string, now: number, held: ReadonlySet<string>): boolean {
    return (
      !this.inFlightKeys.has(key) &&
      !held.has(key) &&
      !this.waitingRechecks.notDue(key, undefined, now) &&
      !this.taskHarnessBlocked(key)
    );
  }

  private resolveQuery(): string | undefined {
    const raw = this.options.query;
    return typeof raw === "function" ? raw() : raw;
  }

  /**
   * Scheduling must never break polling: gate or bookkeeping failures are
   * downgraded to a single warning per error identity.
   */
  private scheduleGuard<T>(operation: () => T, fallback: T): T {
    try {
      return operation();
    } catch (error) {
      const message = (error as Error).message;
      if (!this.gateErrors.has(message)) {
        this.gateErrors.add(message);
        console.warn(`⚠️  [${this.name}] schedule check failed: ${message}`);
      }
      return fallback;
    }
  }

  /**
   * Verbose capacity line so a worker that stops filling free slots is
   * observable from the log.
   */
  private logCapacity(pickedUp: number, verbose?: boolean): void {
    if (!verbose || pickedUp === 0) return;
    const snapshot = this.options.capacity?.();
    if (!snapshot) return;
    console.log(
      `   [${this.name}] ${snapshot.inFlight} in flight, ${snapshot.available} slot(s) available`,
    );
  }
}
