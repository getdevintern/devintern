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

import { startFirstTickInBackground } from "./background-tick";
import { spawn } from "child_process";

import type { ChangeDetector } from "./change-detector";
import type { PickupGate } from "../worker/schedule";
import { TASK_POLL_LAST_DRAIN_KEY } from "../state/worker-state";
import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";
import type { Acquirer } from "../../worker";
import { cliResultToTaskResult, harnessBlockedReason, runWithFailover } from "../worker/failover";
import { jobMemoryLimitReason, jobMemorySpawn } from "../worker/job-cgroup";
import { stopProcessTree } from "../worker/process-group";

export interface ReadyTask {
  key: string;
  updated?: string;
}

/**
 * Outcome of one task execution. `true` means the run completed; `"deferred"`
 * means it never started (repo busy or every harness usage-limited) and must be
 * evaluated again next tick; `"skipped"` means the retry gate skipped an
 * unchanged incomplete ticket, which is deliberately not a run; `"interrupted"`
 * means a shutdown drain killed the run before it settled, so its outcome is
 * unknown rather than failed.
 */
export type TaskExecutionResult = boolean | "deferred" | "skipped" | "interrupted";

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

/** Parse a persisted `[key, externalId]` list, ignoring anything malformed. */
function parsePendingRescans(raw: string | null): Array<[string, string]> {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const result: Array<[string, string]> = [];
  for (const entry of parsed as unknown[]) {
    if (!Array.isArray(entry)) continue;
    const [key, externalId] = entry as unknown[];
    if (typeof key === "string" && typeof externalId === "string") {
      result.push([key, externalId]);
    }
  }
  return result;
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
  executeTask: (taskKey: string) => Promise<TaskPollOutcome>;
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

/** Longest gap between re-checks of a ticket its blockers keep holding back. */
export const WAITING_RECHECK_MAX_MS = 15 * 60_000;

/**
 * Delay before re-checking a ticket the gate held back `waits` times in a row
 * with the same update stamp: the next poll after the first wait, then one
 * interval, doubling up to {@link WAITING_RECHECK_MAX_MS}.
 */
export function waitingRecheckDelayMs(waits: number, intervalSeconds: number): number {
  if (waits <= 1) return 0;
  return Math.min(intervalSeconds * 1000 * 2 ** (waits - 2), WAITING_RECHECK_MAX_MS);
}

/** Default CLI flags the worker passes to each task run. */
export function workerTaskArgs(): string[] {
  return ["--create-pr"];
}

/**
 * Run one task through the CLI pipeline as a subprocess, inheriting stdio.
 * Reuses the whole single-task flow (locks, license, tracker transitions,
 * PR creation, run records) without refactoring the entry point.
 *
 * @param taskKey - Task key to process
 * @param extraArgs - CLI flags (default from {@link workerTaskArgs})
 * @param opts - Working directory and environment for the subprocess;
 *               the workspace worker routes each task to its repo's worktree
 *               with per-repo env; direct callers inherit both
 * @returns true when the CLI exited 0, `"deferred"` when every harness in
 *   the failover chain is usage-limited, `"skipped"` when the retry gate
 *   skipped the task, `"interrupted"` when a shutdown drain killed the child
 *   (its exit code is meaningless then), false on any other failure
 */
export async function runTaskViaCli(
  taskKey: string,
  extraArgs: string[] = workerTaskArgs(),
  opts: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
    /**
     * True once the worker has begun a shutdown drain. A child that exits on a
     * termination signal while this holds was stopped together with the
     * worker (a service manager signals the whole service, not just the
     * daemon), so it counts as interrupted even before the drain aborts it.
     */
    isDraining?: () => boolean;
    /** Called once with the spawned child pid, for durable interrupt recovery. */
    onChildSpawn?: (pid: number) => void;
    /** Run on this one harness only, bypassing the failover chain. */
    harnessPin?: string;
  } = {},
): Promise<TaskExecutionResult> {
  // Distinguishes "the drain killed this run" from "the run failed and the
  // drain happened to start around the same time". Only the abort handler (or
  // an already-aborted signal) sets it, so the SIGTERM exit code of a drained
  // child is never mistaken for a genuine pipeline failure.
  let interrupted = false;
  const result = await runWithFailover(
    (env) =>
      new Promise<number>((resolve) => {
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let stopping: Promise<boolean> | undefined;
        let abort: (() => void) | undefined;
        const finish = (code: number) => {
          if (settled) return;
          settled = true;
          if (abort) opts.signal?.removeEventListener("abort", abort);
          if (killTimer) clearTimeout(killTimer);
          // oxlint-disable-next-line promise/no-multiple-resolved -- settled guards a single resolution.
          resolve(code);
        };
        if (opts.signal?.aborted) {
          interrupted = true;
          finish(1);
          return;
        }
        const detached = process.platform !== "win32";
        const job = jobMemorySpawn(process.execPath, [process.argv[1], taskKey, ...extraArgs], env);
        const child = spawn(job.command, job.args, {
          stdio: "inherit",
          cwd: opts.cwd,
          env: job.env,
          detached,
        });
        if (child.pid !== undefined) {
          try {
            opts.onChildSpawn?.(child.pid);
          } catch (error) {
            console.warn(
              `⚠️  Could not record the task child pid for ${taskKey}: ${(error as Error).message}`,
            );
          }
        }
        abort = () => {
          if (child.pid === undefined) return;
          interrupted = true;
          const graceMs = abortGraceMs(opts.signal);
          if (detached) {
            // The harness runs in its own session (`spawnReapable`), outside
            // the child's group: stop the whole tree, and keep escalating to
            // SIGKILL even after the child itself has exited.
            stopping = stopProcessTree(child.pid, { graceMs });
            return;
          }
          try {
            child.kill("SIGTERM");
          } catch {
            // The child may already have exited.
          }
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // The child may already have exited.
            }
          }, graceMs);
          killTimer.unref?.();
        };
        opts.signal?.addEventListener("abort", abort, { once: true });
        child.on("close", (code, signal) => {
          const memory = job.onClose();
          if (!interrupted && opts.isDraining?.() && exitedOnTermination(code, signal)) {
            interrupted = true;
          }
          if (memory.exceeded && !interrupted) {
            console.warn(`⚠️  ${taskKey}: ${jobMemoryLimitReason(memory.label)}`);
          }
          // An aborted run settles only once its harness groups are gone, so
          // the next claim never races a surviving agent in the worktree.
          if (stopping) void stopping.finally(() => finish(code ?? 1));
          else finish(code ?? 1);
        });
        child.on("error", (error) => {
          job.onClose();
          console.error(`❌ Failed to spawn task run for ${taskKey}: ${error.message}`);
          finish(1);
        });
      }),
    opts.env ?? process.env,
    opts.harnessPin ? { harnessPin: opts.harnessPin } : {},
  );
  if (interrupted) return "interrupted";
  return cliResultToTaskResult(result);
}

/**
 * SIGTERM → SIGKILL grace for an aborted task child: a cancel passes its own
 * (`{ cancelGraceMs }` as the abort reason); a shutdown drain uses 5 s.
 */
function abortGraceMs(signal: AbortSignal | undefined): number {
  const reason: unknown = signal?.reason;
  const requested =
    typeof reason === "object" && reason !== null && "cancelGraceMs" in reason
      ? Number((reason as { cancelGraceMs?: unknown }).cancelGraceMs)
      : Number.NaN;
  return Number.isFinite(requested) && requested >= 0 ? requested : 5_000;
}

/**
 * Exit codes of a task child that stopped on a termination signal: its own
 * SIGINT/SIGTERM handler exits 130/143, and an unhandled SIGHUP/SIGINT/SIGTERM
 * reaches `close` as the signal itself.
 */
const TERMINATION_EXIT_CODES = new Set([129, 130, 143]);
const TERMINATION_SIGNALS = new Set<string>(["SIGHUP", "SIGINT", "SIGTERM"]);

function exitedOnTermination(code: number | null, signal: string | null): boolean {
  if (signal !== null) return TERMINATION_SIGNALS.has(signal);
  return code !== null && TERMINATION_EXIT_CODES.has(code);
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
   * Tasks that must be re-admitted once their run settles, keyed to the newest
   * unclaimed `(key, stamp)` id. Covers both a task edited mid-run and a
   * deferred task whose claim was released. The cursor advances past the change
   * so ticks do not re-query the tracker while the in-flight run is still
   * going; the map is persisted to `worker_meta` so a crash before the run
   * settles still replays the re-admission on restart.
   */
  private readonly pendingRescans = new Map<string, string>();
  /**
   * Keys the dependency gate held back on their last pickup, with the stamp it
   * saw, how many times in a row, and when the next re-check is due. Without
   * the backoff every waiting ticket would force a tracker search plus one
   * blocker read per tick. A new stamp (the ticket changed) re-checks at once.
   */
  private readonly waitingKeys = new Map<
    string,
    { externalId: string; waits: number; nextCheckAt: number }
  >();
  private readonly gateErrors = new Set<string>();
  /** Resume time of the harness-chain pause last logged, so it is logged once. */
  private pausedUntil: number | undefined;
  /** Keys the per-task harness gate is holding, so each hold is logged once. */
  private readonly harnessHeldKeys = new Set<string>();

  constructor(options: TaskPollingAcquirerOptions) {
    this.options = options;
    this.name = `poll:${options.trackerType}`;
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
   * phase is skipped while busy, while every harness is usage-limited, and
   * while the working-window gate is closed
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

    const { detector, workerState, queue, searchTasks, executeTask, verbose } = this.options;
    const executions: Promise<void>[] = [];
    let tickDeferred = false;
    let evaluateFailed = false;
    let cursorBefore: string | null = null;
    let nextCursor: string | null = null;

    try {
      // Replay any pending re-admissions persisted before a restart before
      // deciding whether this tick has work to evaluate.
      this.loadPendingRescans(detector.source);
      cursorBefore = workerState.getCursor(detector.source)?.cursorValue ?? null;
      const detection = await detector.changesSince(cursorBefore);
      nextCursor = detection.nextCursor;
      // A task edited mid-run or deferred keeps a pending stamp. Re-evaluate
      // once its run has settled — not on every tick — so the cursor can
      // advance while the potentially many-minute agent run is still in flight.
      const heldAtStart = this.heldKeys();
      const hasReadyPending = [...this.pendingRescans.keys()].some((key) =>
        this.pendingReady(key, this.now(), heldAtStart),
      );

      if (detection.changed || hasReadyPending) {
        const { tasks } = await searchTasks(query);
        const skipped: string[] = [];
        const actionedSkips: string[] = [];
        const heldSkips: string[] = [];
        const missingStamp: string[] = [];
        /** Keys left unclaimed this tick (see holdUnclaimed): kept pending. */
        const backedOff = new Set<string>();
        let pickedUp = 0;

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

        for (const task of tasks) {
          if (!hasUpdateStamp(task)) {
            missingStamp.push(task.key);
          }
          if (held.has(task.key)) {
            // Another acquirer (a scheduled dashboard retry) owns the ticket.
            // Keep the stamp pending so a genuine edit made meanwhile is
            // re-evaluated once the hold clears, instead of being dropped.
            heldSkips.push(task.key);
            this.rememberPendingRescan(detector.source, task.key, processedTaskId(task));
            continue;
          }
          // Already actioned (a PR exists) and unchanged: keep it out of the
          // sweep even though the query still matches, until a human changes it.
          if (actionedKeys.has(task.key)) {
            actionedSkips.push(task.key);
            continue;
          }
          const externalId = processedTaskId(task);
          if (queue.hasProcessed(detector.source, externalId)) {
            skipped.push(task.key);
            continue;
          }
          if (this.holdUnclaimed(detector.source, task.key, externalId)) {
            backedOff.add(task.key);
            continue;
          }
          // This stamp is being admitted now: drop any pending marker for it.
          this.forgetPendingRescan(detector.source, task.key);
          // Mark before executing: a persistently failing task must not loop
          // every tick. It re-enters when the ticket is updated again (new
          // stamp), and the pipeline's own incomplete-attempt check guards
          // the retry. An empty stamp is also sticky — tracker search must
          // return `updated` or a later edit cannot retrigger this task.
          queue.markProcessed(detector.source, externalId);

          pickedUp++;
          // A ticket the dependency gate keeps holding back is re-checked every
          // tick; announce only its first pickup (the gate logs verdict changes).
          if (!this.waitingKeys.has(task.key)) {
            console.log(`\n📌 [${this.name}] picking up ${task.key}`);
          }
          this.inFlightKeys.add(task.key);
          executions.push(
            (async () => {
              try {
                const result = await executeTask(task.key);
                this.trackWaiting(task.key, externalId, result === "waiting", this.now());
                if (result === "deferred") {
                  // The task never started. Release the provisional claim and
                  // track the key explicitly so the same tracker change is
                  // re-evaluated on the next tick even when an overlapping tick
                  // already advanced the cursor past it (the best-effort
                  // rollback below is not always possible). Other tasks
                  // completed in this tick stay deduped.
                  queue.unmarkProcessed(detector.source, externalId);
                  this.rememberPendingRescan(detector.source, task.key, externalId);
                  tickDeferred = true;
                  console.log(`⏳ [${this.name}] ${task.key} deferred; will retry next poll`);
                } else if (result === "waiting") {
                  // Held back by its blockers (the gate logged why). Unlike a
                  // deferral the cursor stays put: nothing about the ticket
                  // changed, so only this key is re-admitted on the next tick,
                  // which re-runs the gate.
                  queue.unmarkProcessed(detector.source, externalId);
                  this.rememberPendingRescan(detector.source, task.key, externalId);
                } else if (result === "skipped") {
                  // The retry gate skipped an unchanged incomplete ticket. This
                  // is not a run: report it as skipped, and keep the dedupe
                  // claim so it stays out of the sweep until the ticket changes.
                  console.log(
                    `⏭️  [${this.name}] ${task.key} skipped (previous attempt reported incomplete; ticket unchanged)`,
                  );
                } else {
                  console.log(
                    result
                      ? `✅ [${this.name}] ${task.key} completed`
                      : `⚠️  [${this.name}] ${task.key} did not complete cleanly`,
                  );
                }
              } finally {
                this.inFlightKeys.delete(task.key);
              }
            })(),
          );
        }

        this.logEvaluate(
          tasks.length,
          { skipped, actionedSkips, heldSkips, missingStamp },
          pickedUp,
          verbose,
        );
        // Remember that a drain ran so working-window catch-up can tell an
        // elapsed-but-idle window apart from one that was already served.
        this.scheduleGuard(
          () => workerState.setMeta(TASK_POLL_LAST_DRAIN_KEY, String(Date.now())),
          undefined,
        );
        this.logCapacity(pickedUp, verbose);
        // A pending stamp that is neither still in flight nor returned by
        // search is no longer eligible; drop it so it cannot force future
        // re-evaluations forever.
        let droppedPending = false;
        for (const key of Array.from(this.pendingRescans.keys())) {
          if (!this.keepPending(key, backedOff, held)) {
            this.pendingRescans.delete(key);
            droppedPending = true;
          }
        }
        if (droppedPending) {
          this.persistPendingRescans(detector.source);
        }
        this.pruneWaiting(tasks);
      }
    } catch (error) {
      // Detection, evaluation, or claim failed partway: do not advance the
      // cursor, or the detected change would be silently consumed and its
      // tasks skipped until the ticket is edited again.
      evaluateFailed = true;
      console.warn(`⚠️  [${this.name}] polling tick failed: ${(error as Error).message}`);
    } finally {
      // Release the polling gate before awaiting the batch: polling must keep
      // picking up newly available tasks while these executions run.
      this.busy = false;
    }

    const outcomes = await Promise.allSettled(executions);
    const rejected = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    if (rejected) {
      console.warn(`⚠️  [${this.name}] polling tick failed: ${(rejected.reason as Error).message}`);
    }

    if (evaluateFailed) {
      // Leave the cursor untouched so the next tick re-detects the same change
      // instead of skipping its tasks.
      return;
    }

    if (tickDeferred) {
      // A deferred task never started. Roll the cursor back to where this tick
      // began so the change is re-detected next tick; dedupe keeps completed
      // siblings from re-running. Deleting the row is only correct when there
      // was no prior cursor — otherwise a sync-token tracker would be forced
      // into a full resync, and an overlapping tick's progress would be lost.
      if (cursorBefore === null) {
        this.scheduleGuard(() => workerState.clearCursor(detector.source), undefined);
      } else {
        const current = this.scheduleGuard(
          () => workerState.getCursor(detector.source)?.cursorValue ?? null,
          null,
        );
        if (current === nextCursor) {
          this.scheduleGuard(() => workerState.setCursor(detector.source, cursorBefore), undefined);
        }
      }
      return;
    }

    if (rejected) {
      return;
    }

    const finalCursor = nextCursor;
    if (finalCursor !== null && finalCursor !== cursorBefore) {
      // Compare-and-set: overlapping ticks must not regress a newer cursor.
      // Both the read and the write go through the guard: a bookkeeping failure
      // must degrade to a warning, never crash the fire-and-forget tick.
      const current = this.scheduleGuard(
        () => workerState.getCursor(detector.source)?.cursorValue ?? null,
        null,
      );
      if (current === cursorBefore) {
        this.scheduleGuard(() => workerState.setCursor(detector.source, finalCursor), undefined);
      }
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
   * Pre-tick gates: the harness-chain pause, then the working window (quiet
   * hours) unless bypassed. The harness check runs first so a queued manual
   * pickup is not consumed by a tick that could not start anything anyway.
   * Gated out means no detection, no evaluation, no new tasks, and no cursor
   * movement; whatever is already running finishes naturally.
   */
  private pickupAllowed(bypass: { ignoreGate?: boolean }): boolean {
    if (this.harnessPaused()) return false;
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
        this.loadPendingRescans(this.options.detector.source);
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
  private holdUnclaimed(source: string, key: string, externalId: string): boolean {
    if (this.waitingNotDue(key, externalId, this.now())) return true;
    if (this.inFlightKeys.has(key)) {
      // The same task is still running (it was edited mid-run). Advance the
      // cursor past the edit instead of holding it, and persist the unclaimed
      // stamp so the settled run (or a restart) re-admits it exactly once,
      // rather than running one task twice concurrently.
      this.rememberPendingRescan(source, key, externalId);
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
    this.rememberPendingRescan(source, key, externalId);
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
      !this.waitingNotDue(key, undefined, now) &&
      !this.taskHarnessBlocked(key)
    );
  }

  /** Whether a pending re-admission must survive this tick's prune. */
  private keepPending(
    key: string,
    backedOff: ReadonlySet<string>,
    held: ReadonlySet<string>,
  ): boolean {
    return this.inFlightKeys.has(key) || backedOff.has(key) || held.has(key);
  }

  /** Record a pickup's gate outcome for the waiting re-check backoff. */
  private trackWaiting(key: string, externalId: string, waiting: boolean, now: number): void {
    if (!waiting) {
      this.waitingKeys.delete(key);
      return;
    }
    const previous = this.waitingKeys.get(key);
    const waits = previous?.externalId === externalId ? previous.waits + 1 : 1;
    this.waitingKeys.set(key, {
      externalId,
      waits,
      nextCheckAt: now + waitingRecheckDelayMs(waits, this.options.intervalSeconds),
    });
  }

  /** A held-back ticket the search no longer returns starts afresh. */
  private pruneWaiting(tasks: readonly ReadyTask[]): void {
    const returned = new Set(tasks.map((task) => task.key));
    for (const key of Array.from(this.waitingKeys.keys())) {
      if (!returned.has(key) && !this.inFlightKeys.has(key)) this.waitingKeys.delete(key);
    }
  }

  /**
   * Whether a held-back key's re-check backoff has not elapsed yet. With an
   * `externalId`, a different stamp (the ticket changed) is always due.
   */
  private waitingNotDue(key: string, externalId: string | undefined, now: number): boolean {
    const waiting = this.waitingKeys.get(key);
    if (!waiting) return false;
    if (externalId !== undefined && waiting.externalId !== externalId) return false;
    return now < waiting.nextCheckAt;
  }

  private resolveQuery(): string | undefined {
    const raw = this.options.query;
    return typeof raw === "function" ? raw() : raw;
  }

  /** `worker_meta` key holding one source's durable pending re-admissions. */
  private pendingRescansKey(source: string): string {
    return `task-poll:pending-rescans:${source}`;
  }

  /**
   * Merge persisted pending re-admissions into the in-memory map. Runs at the
   * start of every tick: a restart loses the map but not the advanced cursor,
   * so without this an edit that landed while a run was in flight would be
   * silently dropped.
   */
  private loadPendingRescans(source: string): void {
    const raw = this.scheduleGuard(
      () => this.options.workerState.getMeta(this.pendingRescansKey(source)),
      null,
    );
    for (const [key, externalId] of parsePendingRescans(raw)) {
      if (!this.pendingRescans.has(key)) {
        this.pendingRescans.set(key, externalId);
      }
    }
  }

  /** Remember one unclaimed stamp and persist it for replay after a restart. */
  private rememberPendingRescan(source: string, key: string, externalId: string): void {
    this.pendingRescans.set(key, externalId);
    this.persistPendingRescans(source);
  }

  /** Drop a pending re-admission and persist the removal. */
  private forgetPendingRescan(source: string, key: string): void {
    if (!this.pendingRescans.delete(key)) return;
    this.persistPendingRescans(source);
  }

  /** Write the whole map through to `worker_meta`; failures degrade to a warning. */
  private persistPendingRescans(source: string): void {
    const serialized = JSON.stringify([...this.pendingRescans.entries()]);
    this.scheduleGuard(
      () => this.options.workerState.setMeta(this.pendingRescansKey(source), serialized),
      undefined,
    );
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

  /**
   * Always-on skip/stamp diagnosis. Silent skips made "ticket matches query
   * but was never picked up" undebuggable from the worker log.
   */
  private logEvaluate(
    matched: number,
    skips: {
      skipped: string[];
      actionedSkips: string[];
      heldSkips: string[];
      missingStamp: string[];
    },
    pickedUp: number,
    verbose?: boolean,
  ): void {
    const { skipped, actionedSkips, heldSkips, missingStamp } = skips;
    if (verbose) {
      const skipNote = skipped.length > 0 ? ` (${skipped.length} already processed)` : "";
      console.log(`   [${this.name}] change detected; ${matched} task(s) match query${skipNote}`);
    }

    // Always log when every match was skipped — that is the "why didn't it
    // pick up KEY?" case. Mixed pickup/skip stays verbose-only to avoid noise.
    if (skipped.length > 0 && (pickedUp === 0 || verbose)) {
      console.log(
        `⏭️  [${this.name}] skipping ${skipped.join(", ")} (already processed at this update)`,
      );
    }

    // An actioned-but-unchanged ticket still matching the query is the exact
    // duplicate-PR hazard this gate prevents; always say why it was skipped.
    if (actionedSkips.length > 0) {
      console.log(
        `⏭️  [${this.name}] skipping ${actionedSkips.join(", ")} (already actioned; no change since the PR)`,
      );
    }

    // A held ticket is owned by a scheduled dashboard retry; starting it here
    // would be a duplicate run of the same ticket.
    if (heldSkips.length > 0) {
      console.log(
        `⏭️  [${this.name}] skipping ${heldSkips.join(", ")} (another run or a scheduled retry owns it; re-checking once it settles)`,
      );
    }

    if (missingStamp.length > 0) {
      const names = missingStamp.join(", ");
      const singular = missingStamp.length === 1;
      console.warn(
        `⚠️  [${this.name}] ${names} ${singular ? "has" : "have"} no update stamp from the tracker. ` +
          `Editing ${singular ? "that ticket" : "those tickets"} will not retrigger polling until search returns \`updated\`.`,
      );
    }
  }
}
