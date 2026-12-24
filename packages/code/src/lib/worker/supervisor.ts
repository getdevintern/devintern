/**
 * Process-local admission supervisor for worker agent jobs.
 *
 * The request metadata is intentionally independent from the temporary host
 * executor. A later durable scheduler can retain the Promise facade while
 * replacing the callback with executor dispatch.
 */

import type { RunOrigin } from "../state/run-types";

export type JobKind =
  | "task"
  | "review"
  | "ci_fix"
  | "conflict"
  | "auto_merge"
  | "automation"
  | "estimation";

/**
 * What a job occupies on the worker host while it runs.
 *
 * - `task_worktree`: a disposable per-task worktree. Counts against
 *   `maxConcurrencyPerRepo`.
 * - `pr_worktree`: a branch-scoped PR worktree (review replies, conflict
 *   resolution, CI fix, auto-merge). Shares the `maxConcurrencyPerRepo`
 *   budget with `task_worktree`, except that the first PR job on a repo
 *   always starts, even when tasks fill the budget; pair it with
 *   {@link ScheduleRequest.exclusiveKey} so two jobs on one PR never run at
 *   once.
 * - `shared_base`: the repository's persistent base checkout (automations).
 *   Exclusive per repository and outside the per-repo budget.
 * - `workspace`: no repository checkout.
 */
export type HostCheckoutClass = "task_worktree" | "pr_worktree" | "shared_base" | "workspace";

/**
 * Checkout class of the job that records runs of each origin, for readers that
 * only have the runs database. Keep it in step with the `schedule()` callers:
 * `workspace/fleet-executor.ts` (tasks), `workspace/fleet-events.ts` and
 * `workspace/gitlab-fleet-events.ts` (PR jobs), and
 * `workspace/worker-scheduled-acquirers.ts` (automations and estimations; an
 * automation without a repository is a `workspace` job, and its runs carry no
 * repository either).
 */
export const RUN_ORIGIN_CHECKOUT_CLASS = {
  task: "task_worktree",
  error_monitor: "task_worktree",
  local: "task_worktree",
  pr_mention: "pr_worktree",
  ci_fix: "pr_worktree",
  conflict_resolution: "pr_worktree",
  auto_merge: "pr_worktree",
  scheduled: "shared_base",
  manual: "shared_base",
  estimate: "workspace",
} as const satisfies Record<RunOrigin, HostCheckoutClass>;

/** Jobs running on one repository that share its `maxConcurrencyPerRepo` budget. */
export interface RepoWorktreeCounts {
  /** `task_worktree` jobs. */
  tasks: number;
  /** `pr_worktree` jobs. */
  prs: number;
}

/**
 * Whether the per-repo budget lets one more worktree job start.
 *
 * The first PR job on a repo always gets a slot, even when tasks fill the
 * per-repo budget: before PR jobs had their own worktrees, one PR job per repo
 * ran alongside tasks, and review replies, CI fixes, and merge checks must not
 * wait for a long task to finish. Further PR jobs share the budget with tasks.
 */
export function repoBudgetAdmits(
  checkoutClass: "task_worktree" | "pr_worktree",
  running: RepoWorktreeCounts,
  limit: number,
): boolean {
  if (checkoutClass === "pr_worktree" && running.prs === 0) return true;
  return running.tasks + running.prs < limit;
}

/** How a repository's running worktree jobs fill its budget. */
export interface RepoBudgetUse {
  /** Jobs counted against the limit, without the exempt PR job. */
  used: number;
  /** 1 when the only running PR job started on top of a full budget. */
  exemptPrJobs: 0 | 1;
  /** More jobs run than any sequence of {@link repoBudgetAdmits} starts allows. */
  over: boolean;
}

/**
 * Judge a set of running jobs by the rule {@link repoBudgetAdmits} applies.
 * The exemption only ever adds a repo's single PR job: a second one starts
 * only within the budget, so with two or more nothing is exempt.
 */
export function repoBudgetUse(running: RepoWorktreeCounts, limit: number): RepoBudgetUse {
  const total = running.tasks + running.prs;
  const exemptPrJobs = running.prs === 1 && total > limit ? 1 : 0;
  const used = total - exemptPrJobs;
  return { used, exemptPrJobs, over: used > limit };
}

export interface ScheduleRequest<T> {
  id: string;
  source: string;
  repo?: string;
  kind: JobKind;
  label?: string;
  checkoutClass: HostCheckoutClass;
  /**
   * Mutual-exclusion key (for PR jobs, `owner/repo#123`). A queued job whose
   * key is held by a running job stays queued without taking a slot, so jobs
   * on one PR run strictly one after another.
   */
  exclusiveKey?: string;
  /**
   * Withdraws the job while it is still queued: {@link TaskSupervisor.schedule}
   * rejects with {@link JobWithdrawnError} and frees the id. Ignored once
   * `run` has been called; stopping a running job is the callback's business.
   */
  signal?: AbortSignal;
  run: (signal: AbortSignal) => Promise<T>;
}

/** Why a queued job has not started yet. */
export type QueuedJobWaitReason =
  /** Another job holding the same {@link ScheduleRequest.exclusiveKey} is running. */
  | "exclusive"
  /** The repository's checkout budget (per-repo limit or shared base) is in use. */
  | "repo"
  /** Every global slot is in use. */
  | "global"
  /** Host memory pressure: starting another job now could push the machine into swap. */
  | "memory"
  /** A filesystem the worker writes to (temp or workspace) is nearly full. */
  | "disk"
  /** A per-day cap (`max_runs_per_day`, `max_agent_minutes_per_day`) is reached until local midnight. */
  | "daily-cap";

/** A queued job as reported by {@link TaskSupervisor.queuedJobs}. */
export interface QueuedJobSnapshot {
  id: string;
  source: string;
  repo?: string;
  kind: JobKind;
  label?: string;
  checkoutClass: HostCheckoutClass;
  exclusiveKey?: string;
  enqueuedAt: number;
  waitingOn: QueuedJobWaitReason;
  /**
   * `waitingOn: "memory"`: the probe's detailed reason (which threshold fired
   * and its numbers), so an operator can tell a false positive from real OOM
   * risk without guessing. `waitingOn: "daily-cap"`: which cap is reached and
   * when it resets.
   */
  blockReason?: string;
}

export interface SupervisorLimits {
  maxConcurrency: number;
  maxConcurrencyPerRepo: number;
}

export interface DrainOptions {
  graceMs?: number;
}

/** Point-in-time capacity snapshot for diagnostics and metrics. */
export interface SupervisorStats {
  /** Jobs whose callbacks are currently running. */
  running: number;
  /** Admitted-but-not-yet-running jobs waiting for a free slot. */
  queued: number;
  maxConcurrency: number;
  /** Free global slots right now (never negative). */
  available: number;
}

export interface TaskSupervisor {
  schedule<T>(request: ScheduleRequest<T>): Promise<T>;
  updateLimits(limits: SupervisorLimits): void;
  stats(): SupervisorStats;
  drain(options?: DrainOptions): Promise<void>;
  /**
   * Reject new admissions until {@link resume} without touching running
   * jobs — the idle self-update gate. Unlike {@link drain}, this never
   * aborts in-flight work. Callers observe {@link JobNotStartedError} for
   * rejected jobs and must treat it as a deferral: their source (task poll,
   * event, automation) re-offers the work on a later pass.
   */
  holdAdmissions(): void;
  /**
   * Lift the admission hold {@link holdAdmissions} set. A shutdown
   * {@link drain} is terminal for the process: this never re-opens
   * admissions after it, so an update attempt finishing mid-drain cannot
   * re-admit work the drain is waiting on.
   */
  resume(): void;
  /**
   * Whether a shutdown {@link drain} has begun. A draining supervisor rejects
   * new admissions and aborts running jobs, so acquirers use this to avoid
   * settling their durable rows as failures while the process is exiting.
   */
  isDraining(): boolean;
  /**
   * Whether new admissions are rejected right now: an admission hold or a
   * shutdown drain. Durable sources check this before claiming work.
   */
  admissionsBlocked(): boolean;
  /** How many admitted jobs are currently running. */
  inFlightCount(): number;
  /**
   * Jobs waiting to start, oldest first, with what each is waiting on
   * (dashboard Queued list). Optional so lightweight test doubles can omit it.
   */
  queuedJobs?(): QueuedJobSnapshot[];
  /**
   * How many admitted jobs are waiting to start (queued behind concurrency
   * limits). Supervisors that defer admissions instead of rejecting them
   * must count them here so idle detection (the self-update gate) does not
   * mistake a backed-up queue for an idle worker.
   */
  queuedCount(): number;
}

export const DEFAULT_SUPERVISOR_DRAIN_GRACE_MS = 20_000;

/** A scheduled job was rejected before its callback began. */
export class JobNotStartedError extends Error {
  constructor(message = "The worker is draining; the queued job was not started.") {
    super(message);
    this.name = "JobNotStartedError";
  }
}

/**
 * The caller withdrew the job through {@link ScheduleRequest.signal} before its
 * callback began. Deliberately not a {@link JobNotStartedError}: that one is a
 * deferral to re-offer, this work must not run.
 */
export class JobWithdrawnError extends Error {
  constructor(message = "The queued job was withdrawn before it started.") {
    super(message);
    this.name = "JobWithdrawnError";
  }
}

interface QueuedJob {
  request: ScheduleRequest<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  enqueuedAt: number;
  /** Stop listening for withdrawal; set when the request carries a signal. */
  detach?: () => void;
}

/**
 * Admission priority by job kind; lower starts first among jobs that can
 * start. Short, PR-facing work (merge checks, review replies, CI fixes) jumps
 * ahead of long agent runs that would otherwise hold a repository's shared
 * base checkout for many minutes. Within a level the queue stays FIFO.
 */
export const JOB_PRIORITY: Record<JobKind, number> = {
  auto_merge: 0,
  review: 0,
  ci_fix: 0,
  conflict: 1,
  task: 2,
  automation: 2,
  estimation: 2,
};

/**
 * A job that has waited this long is promoted to the top level, so a steady
 * stream of short jobs cannot starve conflict resolution or automations.
 */
export const PRIORITY_AGING_MS = 15 * 60 * 1000;

/** Default wait before re-checking host pressure for jobs it held back. */
export const DEFAULT_BACKPRESSURE_RETRY_MS = 15_000;

export interface SupervisorOptions {
  /** Clock for priority aging; injectable for tests. */
  now?: () => number;
  /**
   * Host-pressure probe consulted before a queued job starts. Returning a
   * reason defers admission (the job stays queued and is reported with
   * `waitingOn: "memory"`); running jobs are never interrupted. A throwing
   * probe fails open so a broken reader cannot idle the worker.
   */
  backpressure?: () => string | null;
  /** How long to wait before probing again while jobs are held back. */
  backpressureRetryMs?: number;
  /**
   * Called when host pressure starts holding back at least one queued job
   * (with the probe's reason) and again with `null` once nothing is held back
   * by it. Fires only on those transitions, so a long pressure spell logs
   * twice, not once per retry.
   */
  onBackpressureChange?: (reason: string | null) => void;
  /**
   * Daily-cap probe consulted before a queued job starts, given the start
   * times of the jobs running now. Returning a reason defers admission (the
   * job stays queued with `waitingOn: "daily-cap"`); running jobs are never
   * interrupted. A throwing probe fails open. See `worker/daily-cap.ts`.
   */
  dailyCap?: (runningSince: readonly number[]) => string | null;
  /**
   * Disk probe, like {@link backpressure} but for a nearly full temp or
   * workspace filesystem (jobs are reported with `waitingOn: "disk"`).
   */
  diskPressure?: () => string | null;
  /** Like {@link onBackpressureChange}, for jobs held back by disk space. */
  onDiskPressureChange?: (reason: string | null) => void;
  /** Like {@link onBackpressureChange}, for jobs held back by the daily cap. */
  onDailyCapChange?: (reason: string | null) => void;
}

interface RunningJob {
  request: ScheduleRequest<unknown>;
  startedAt: number;
  controller: AbortController;
  settled: Promise<void>;
}

function validateLimits(limits: SupervisorLimits): void {
  if (!Number.isInteger(limits.maxConcurrency) || limits.maxConcurrency < 1) {
    throw new Error("maxConcurrency must be a positive integer.");
  }
  if (!Number.isInteger(limits.maxConcurrencyPerRepo) || limits.maxConcurrencyPerRepo < 1) {
    throw new Error("maxConcurrencyPerRepo must be a positive integer.");
  }
  if (limits.maxConcurrencyPerRepo > limits.maxConcurrency) {
    throw new Error("maxConcurrencyPerRepo cannot exceed maxConcurrency.");
  }
}

function validateRequest(request: ScheduleRequest<unknown>): void {
  if (!request.id.trim()) throw new Error("Scheduled jobs require a non-empty id.");
  if (!request.source.trim()) throw new Error("Scheduled jobs require a non-empty source.");
  if (request.checkoutClass !== "workspace" && !request.repo?.trim()) {
    throw new Error(`${request.checkoutClass} jobs require a repository.`);
  }
  if (request.exclusiveKey !== undefined && !request.exclusiveKey.trim()) {
    throw new Error("exclusiveKey must be non-empty when set.");
  }
}

/** Create the minimal in-memory supervisor used by the host executor. */
export function createTaskSupervisor(
  initialLimits: SupervisorLimits,
  options: SupervisorOptions = {},
): TaskSupervisor {
  validateLimits(initialLimits);
  const now = options.now ?? Date.now;
  const backpressureRetryMs = options.backpressureRetryMs ?? DEFAULT_BACKPRESSURE_RETRY_MS;

  let limits = { ...initialLimits };
  // Two independent closed states: `draining` is the shutdown drain (terminal
  // for the process), `holding` is the idle self-update's temporary hold.
  // resume() clears only the hold, so an update attempt completing while a
  // SIGTERM drain is in flight cannot re-admit jobs mid-shutdown.
  let draining = false;
  let holding = false;
  const admissionsBlocked = (): boolean => draining || holding;
  const queued: QueuedJob[] = [];
  const running = new Map<string, RunningJob>();
  const knownIds = new Set<string>();
  const taskCounts = new Map<string, number>();
  const prCounts = new Map<string, number>();
  const occupiedBaseRepos = new Set<string>();
  const heldExclusiveKeys = new Set<string>();

  const increment = (counts: Map<string, number>, repo: string): void => {
    counts.set(repo, (counts.get(repo) ?? 0) + 1);
  };
  const decrement = (counts: Map<string, number>, repo: string): void => {
    const next = (counts.get(repo) ?? 1) - 1;
    if (next <= 0) counts.delete(repo);
    else counts.set(repo, next);
  };
  /** Task and PR worktree jobs running on `repo` (the per-repo budget). */
  const repoWorktrees = (repo: string): RepoWorktreeCounts => ({
    tasks: taskCounts.get(repo) ?? 0,
    prs: prCounts.get(repo) ?? 0,
  });

  /** Current host-pressure reason, or null. A throwing probe fails open. */
  const pressureReason = (): string | null => {
    if (!options.backpressure) return null;
    try {
      return options.backpressure();
    } catch {
      return null;
    }
  };

  /** Current disk-space reason, or null. A throwing probe fails open. */
  const diskReason = (): string | null => {
    if (!options.diskPressure) return null;
    try {
      return options.diskPressure();
    } catch {
      return null;
    }
  };

  /** Current daily-cap reason, or null. A throwing probe fails open. */
  const capReason = (): string | null => {
    if (!options.dailyCap) return null;
    try {
      return options.dailyCap([...running.values()].map((job) => job.startedAt));
    } catch {
      return null;
    }
  };

  /** One admission snapshot: host pressure and the daily cap. */
  interface Gates {
    pressure: string | null;
    disk: string | null;
    cap: string | null;
  }

  /**
   * Why `request` cannot start right now, or null when it can. `gates` is
   * the pump's snapshot: probing per job makes admission and the retry timer
   * disagree when the reading changes mid-pump.
   */
  const blockedOn = (
    request: ScheduleRequest<unknown>,
    { pressure, disk, cap }: Gates,
  ): QueuedJobWaitReason | null => {
    if (request.exclusiveKey !== undefined && heldExclusiveKeys.has(request.exclusiveKey)) {
      return "exclusive";
    }
    const { checkoutClass } = request;
    if (checkoutClass === "task_worktree" || checkoutClass === "pr_worktree") {
      const running = repoWorktrees(request.repo!);
      if (!repoBudgetAdmits(checkoutClass, running, limits.maxConcurrencyPerRepo)) return "repo";
    } else if (checkoutClass === "shared_base") {
      if (occupiedBaseRepos.has(request.repo!)) return "repo";
    }
    if (running.size >= limits.maxConcurrency) return "global";
    // A slot is free, but today's run or agent-minute budget is spent. The
    // job stays queued until midnight or until the cap is raised.
    if (cap !== null) return "daily-cap";
    // Last: a slot is free, but the host has no memory headroom for another
    // agent process tree. The job stays queued and a timer re-checks.
    if (pressure !== null) return "memory";
    // A full temp or workspace filesystem fails every start with ENOSPC.
    if (disk !== null) return "disk";
    return null;
  };

  const canStart = (request: ScheduleRequest<unknown>, gates: Gates): boolean =>
    blockedOn(request, gates) === null;

  const acquireResources = (request: ScheduleRequest<unknown>): void => {
    if (request.checkoutClass === "task_worktree") {
      increment(taskCounts, request.repo!);
    } else if (request.checkoutClass === "pr_worktree") {
      increment(prCounts, request.repo!);
    } else if (request.checkoutClass === "shared_base") {
      occupiedBaseRepos.add(request.repo!);
    }
    if (request.exclusiveKey !== undefined) heldExclusiveKeys.add(request.exclusiveKey);
  };

  const releaseResources = (request: ScheduleRequest<unknown>): void => {
    if (request.checkoutClass === "task_worktree") {
      decrement(taskCounts, request.repo!);
    } else if (request.checkoutClass === "pr_worktree") {
      decrement(prCounts, request.repo!);
    } else if (request.checkoutClass === "shared_base") {
      occupiedBaseRepos.delete(request.repo!);
    }
    if (request.exclusiveKey !== undefined) heldExclusiveKeys.delete(request.exclusiveKey);
  };

  /** Effective priority: the kind's level, or the top level once aged. */
  const priorityOf = (job: QueuedJob, at: number): number =>
    at - job.enqueuedAt >= PRIORITY_AGING_MS ? 0 : JOB_PRIORITY[job.request.kind];

  /** Index of the highest-priority job that can start (FIFO within a level), or -1. */
  const nextAdmissible = (gates: Gates): number => {
    const at = now();
    let best = -1;
    let bestPriority = Infinity;
    for (let index = 0; index < queued.length; index++) {
      const job = queued[index]!;
      if (!canStart(job.request, gates)) continue;
      const priority = priorityOf(job, at);
      if (priority < bestPriority) {
        best = index;
        bestPriority = priority;
        if (priority === 0) break;
      }
    }
    return best;
  };

  let pumping = false;
  /** Whether the last pump left at least one queued job held back by pressure / the cap. */
  let heldByPressure = false;
  let heldByDisk = false;
  let heldByCap = false;
  const reportGates = (gates: Gates): void => {
    const heldBy = (reason: QueuedJobWaitReason): boolean =>
      queued.some((job) => blockedOn(job.request, gates) === reason);
    const pressureHeld = gates.pressure !== null && heldBy("memory");
    const diskHeld = gates.disk !== null && heldBy("disk");
    const capHeld = gates.cap !== null && heldBy("daily-cap");
    try {
      if (pressureHeld !== heldByPressure) {
        heldByPressure = pressureHeld;
        options.onBackpressureChange?.(pressureHeld ? gates.pressure : null);
      }
      if (diskHeld !== heldByDisk) {
        heldByDisk = diskHeld;
        options.onDiskPressureChange?.(diskHeld ? gates.disk : null);
      }
      if (capHeld !== heldByCap) {
        heldByCap = capHeld;
        options.onDailyCapChange?.(capHeld ? gates.cap : null);
      }
    } catch {
      // A broken logger must not break admission.
    }
  };
  let pressureTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPressureTimer = (): void => {
    if (pressureTimer === undefined) return;
    clearTimeout(pressureTimer);
    pressureTimer = undefined;
  };
  const pump = (): void => {
    if (pumping || admissionsBlocked()) return;
    pumping = true;
    // One host-pressure reading per pump: the admission scan and the retry
    // timer below must agree. A second probe could return clear right after
    // the scan saw pressure, leaving queued work with nothing to re-pump it.
    // The daily cap is re-read after every admission (each one uses up part
    // of it); the last reading drives the timer.
    const gates: Gates = { pressure: null, disk: null, cap: null };
    try {
      gates.pressure = pressureReason();
      gates.disk = diskReason();
      // Scan for the best admissible job each time. A saturated repository
      // must not block unrelated work queued behind it.
      for (;;) {
        gates.cap = queued.length > 0 ? capReason() : null;
        const index = nextAdmissible(gates);
        if (index < 0) return;
        const [job] = queued.splice(index, 1);
        if (!job) return;
        job.detach?.();

        const { request } = job;
        const controller = new AbortController();
        acquireResources(request);
        let settleRunning!: () => void;
        const settled = new Promise<void>((resolve) => {
          settleRunning = resolve;
        });
        running.set(request.id, { request, startedAt: now(), controller, settled });

        let runPromise: Promise<unknown>;
        try {
          // Invoke immediately after recording the running state. This closes
          // the shutdown race where a controller could be aborted before the
          // callback had installed its signal listener.
          runPromise = Promise.resolve(request.run(controller.signal));
        } catch (error) {
          runPromise = Promise.reject(error);
        }
        const release = () => {
          running.delete(request.id);
          knownIds.delete(request.id);
          releaseResources(request);
          settleRunning();
          pump();
        };
        const settleJob = async (): Promise<void> => {
          try {
            const result = await runPromise;
            release();
            job.resolve(result);
          } catch (error) {
            release();
            job.reject(error);
          }
        };
        void settleJob();
      }
    } finally {
      pumping = false;
      reportGates(gates);
      // A job held back only by host pressure or the daily cap has no
      // completion event to re-pump: poll while the queue is non-empty so it
      // starts once memory recovers or the day rolls over. One unref'd timer
      // at a time. The snapshot from this pump, not a fresh probe, decides
      // whether a job was actually held back; the `running.size === 0` arm is
      // the safety net for a queue that ended the scan with nothing running
      // and nothing scheduled to call pump again.
      if (queued.length === 0) {
        clearPressureTimer();
      } else if (
        pressureTimer === undefined &&
        (gates.pressure !== null || gates.disk !== null || gates.cap !== null || running.size === 0)
      ) {
        pressureTimer = setTimeout(() => {
          pressureTimer = undefined;
          pump();
        }, backpressureRetryMs);
        pressureTimer.unref?.();
      }
    }
  };

  /** Reject queued-but-unstarted jobs; callers treat this as a deferral. */
  const rejectQueued = (): void => {
    const error = new JobNotStartedError();
    for (const job of queued.splice(0)) {
      job.detach?.();
      knownIds.delete(job.request.id);
      job.reject(error);
    }
  };

  /** Remove `job` if `signal` aborts while it is still queued. */
  const withdrawOnAbort = (job: QueuedJob, signal: AbortSignal): void => {
    const withdraw = (): void => {
      const index = queued.indexOf(job);
      if (index < 0) return;
      queued.splice(index, 1);
      knownIds.delete(job.request.id);
      job.reject(new JobWithdrawnError());
      // Re-evaluate the gates: this may have been the only job they held.
      pump();
    };
    signal.addEventListener("abort", withdraw, { once: true });
    job.detach = () => signal.removeEventListener("abort", withdraw);
  };

  /** Stop admitting new jobs for shutdown; queued-but-unstarted ones are rejected. */
  const beginDraining = (): void => {
    if (draining) return;
    draining = true;
    clearPressureTimer();
    rejectQueued();
  };

  return {
    schedule<T>(request: ScheduleRequest<T>): Promise<T> {
      try {
        validateRequest(request as ScheduleRequest<unknown>);
      } catch (error) {
        return Promise.reject(error);
      }
      if (request.signal?.aborted) return Promise.reject(new JobWithdrawnError());
      if (admissionsBlocked()) return Promise.reject(new JobNotStartedError());
      if (knownIds.has(request.id)) {
        return Promise.reject(new Error(`A job with id "${request.id}" is already scheduled.`));
      }
      knownIds.add(request.id);
      const promise = new Promise<T>((resolve, reject) => {
        const job: QueuedJob = {
          request: request as ScheduleRequest<unknown>,
          resolve: resolve as (value: unknown) => void,
          reject,
          enqueuedAt: now(),
        };
        queued.push(job);
        if (request.signal) withdrawOnAbort(job, request.signal);
      });
      pump();
      return promise;
    },

    updateLimits(next: SupervisorLimits): void {
      validateLimits(next);
      limits = { ...next };
      pump();
    },

    stats(): SupervisorStats {
      return {
        running: running.size,
        queued: queued.length,
        maxConcurrency: limits.maxConcurrency,
        available: Math.max(0, limits.maxConcurrency - running.size),
      };
    },

    async drain(options: DrainOptions = {}): Promise<void> {
      beginDraining();

      const waitForRunning = (): Promise<void> =>
        Promise.all([...running.values()].map((job) => job.settled)).then(() => undefined);
      if (running.size === 0) return;

      const graceMs = options.graceMs ?? DEFAULT_SUPERVISOR_DRAIN_GRACE_MS;
      if (graceMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const graceExpired = new Promise<"expired">((resolve) => {
          timer = setTimeout(() => resolve("expired"), graceMs);
        });
        const result = await Promise.race([
          waitForRunning().then(() => "settled" as const),
          graceExpired,
        ]);
        if (timer) clearTimeout(timer);
        if (result === "settled") return;
      }

      for (const job of running.values()) job.controller.abort();
      await waitForRunning();
    },

    holdAdmissions(): void {
      if (holding) return;
      holding = true;
      clearPressureTimer();
      rejectQueued();
    },

    resume(): void {
      // Only the update hold lifts; a shutdown drain stays closed.
      if (!holding) return;
      holding = false;
      pump();
    },

    isDraining(): boolean {
      return draining;
    },

    admissionsBlocked,

    inFlightCount(): number {
      return running.size;
    },

    queuedJobs(): QueuedJobSnapshot[] {
      // One snapshot for every row, like a pump: rows must not disagree about
      // the host's pressure or the cap.
      const gates: Gates = {
        pressure: pressureReason(),
        disk: diskReason(),
        cap: queued.length > 0 ? capReason() : null,
      };
      return queued.map(({ request, enqueuedAt }) => {
        // A job left in the queue after a pump is blocked; "global" covers the
        // brief window before the pump admits it.
        const waitingOn = blockedOn(request, gates) ?? "global";
        const blockReason = {
          memory: gates.pressure,
          disk: gates.disk,
          "daily-cap": gates.cap,
        }[waitingOn as string];
        return {
          id: request.id,
          source: request.source,
          ...(request.repo !== undefined ? { repo: request.repo } : {}),
          kind: request.kind,
          ...(request.label !== undefined ? { label: request.label } : {}),
          checkoutClass: request.checkoutClass,
          ...(request.exclusiveKey !== undefined ? { exclusiveKey: request.exclusiveKey } : {}),
          enqueuedAt,
          waitingOn,
          ...(blockReason ? { blockReason } : {}),
        };
      });
    },

    queuedCount(): number {
      return queued.length;
    },
  };
}
