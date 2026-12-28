/**
 * devintern worker
 *
 * Single long-running workspace daemon on the customer's machine. Event
 * acquirers feed work into the shared queue without exposing a public port.
 *
 * - Mode 1 (polling): per-tracker change detectors feed the queue. No public
 *   endpoint, no DevIntern infrastructure. (Acquirers register here as they
 *   land; the detect-then-evaluate loop ships separately.)
 * Code, credentials, and agent execution never leave this machine.
 */

import { flushErrorTracking } from "@devintern/utils";
import { claimSignalHandling } from "./lib/cli/shutdown-state";
import type { LockManager } from "./lib/lock-manager";
import { writeWorkerLifecycle } from "./lib/worker/lifecycle";
import {
  ACCESS_RETRY_DELAY_MS,
  exitWorkerStartupPermanently,
  markWorkerStarted,
} from "./lib/worker/startup";
import type { AccessCheckResult } from "./lib/worker/startup";
import { acknowledgeWorkerHandover } from "./lib/worker/handover";
import { initSentryOnce } from "./lib/observability/sentry-init";
import { startWorkerCapture } from "./lib/observability/worker-capture";
import type { WorkerCaptureHandle } from "./lib/observability/worker-capture";

export interface WorkerOptions {
  /** Single-instance lock; production callers pass `createWorkspaceLock()`
   *  (`<workspace>/.worker.lock`). */
  lock: LockManager;
  /** What this worker serves, for the startup banner (defaults to cwd). */
  label?: string;
  /** Directory for the dashboard's `worker.stdout.log` / `worker.stderr.log`
   *  capture files and the lifecycle record (`.worker.lifecycle.json`, the
   *  started / stopped transitions `worker status` reads): the workspace
   *  home. Omit to skip both. */
  logDir?: string;
  /** Called once after every configured event source starts successfully. */
  onStarted?: (acquirerNames: string[]) => Promise<void> | void;
  /** Runs after workspace validation and lock acquisition, before any source can acquire work. */
  beforeAcquirersStart?: () => Promise<void> | void;
  /** Periodically revalidate automation access; invalid access pauses all sources. */
  accessCheck?: () => Promise<AccessCheckResult>;
  /** Told every access check result; must not throw. */
  onAccessResult?: (result: AccessCheckResult) => void;
  /** Automation access recheck cadence (defaults to one hour). */
  accessCheckIntervalMs?: number;
  /**
   * Starts mode-specific shutdown work before acquirers stop. The returned
   * promise is awaited after they stop, allowing admission drains and
   * acquirer cleanup to unblock each other.
   */
  beginShutdown?: () => Promise<void> | void;
  /**
   * Mode-specific cleanup awaited after acquirers stop and before the worker
   * lock is released. A future execution supervisor uses this to settle jobs,
   * destroy sandboxes, and close its durable stores.
   */
  onShutdown?: () => Promise<void> | void;
  /** Maximum time allowed for `onShutdown` before the worker exits. */
  shutdownTimeoutMs?: number;
  /**
   * Invoked once after cleanup completed (lock released, capture stopped,
   * error tracking flushed), immediately before the process exits. A returned
   * number overrides the exit code — the idle self-update path uses this to
   * exit non-zero so a service manager restarts the worker on the freshly
   * installed version.
   */
  finalExitCode?: () => number | Promise<number | undefined> | undefined;
}

/** Default bound for mode-specific graceful shutdown work. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
/**
 * Bound for the whole graceful shutdown (acquirers, hooks, flush). Kept below
 * the generated systemd unit's `TimeoutStopSec=` so the worker exits on its
 * own terms instead of being SIGKILLed.
 */
export const DEFAULT_SHUTDOWN_DEADLINE_MS = 90_000;
export const DEFAULT_ACCESS_CHECK_INTERVAL_MS = 60 * 60 * 1000;
export { ACCESS_RETRY_DELAY_MS };

/**
 * An event acquirer turns "something changed at the source" into queued work.
 * One per configured source; started/stopped by the daemon.
 */
export interface Acquirer {
  name: string;
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  /** Suspend acquisition without stopping active work, when stop() shuts it down. */
  pause?(): Promise<void> | void;
  resume?(): Promise<void> | void;
}

export interface WorkerAccessMonitor {
  checkNow(): Promise<void>;
  stop(): void;
}

/**
 * Pause acquisition when automation access expires and resume it after access is restored.
 * An in-flight acquirer tick is allowed to finish. Acquirers with destructive
 * stop behavior provide pause/resume so active work remains alive. A pause on
 * a retryable denial is rechecked once after {@link ACCESS_RETRY_DELAY_MS},
 * ahead of the regular interval.
 */
export function startWorkerAccessMonitor(options: {
  acquirers: Acquirer[];
  check: () => Promise<AccessCheckResult>;
  onResult?: (result: AccessCheckResult) => void;
  intervalMs?: number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}): WorkerAccessMonitor {
  let checking = false;
  let paused = false;
  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleEarlyRecheck = (): void => {
    if (stopped) return;
    retryTimer = (options.setTimeout ?? setTimeout)(() => void checkNow(), ACCESS_RETRY_DELAY_MS);
    retryTimer.unref?.();
  };

  const checkNow = async (): Promise<void> => {
    if (checking || stopped) return;
    checking = true;
    try {
      const result = await options.check();
      options.onResult?.(result);
      if (!result.valid && !paused) {
        paused = true;
        console.warn(`⚠️  Automation access paused: ${result.message}`);
        for (const acquirer of options.acquirers) {
          if (acquirer.pause) await acquirer.pause();
          else await acquirer.stop();
        }
        console.warn("   In-flight work may finish; no new work will be acquired.");
        if (result.retryable) scheduleEarlyRecheck();
      } else if (result.valid && paused) {
        for (const acquirer of options.acquirers) {
          if (acquirer.resume) await acquirer.resume();
          else await acquirer.start();
        }
        paused = false;
        console.log("✅ Automation access restored; worker acquisition resumed.");
      }
    } catch (error) {
      console.warn(`⚠️  Automation access recheck failed: ${(error as Error).message}`);
    } finally {
      checking = false;
    }
  };

  const schedule = options.setInterval ?? setInterval;
  const cancel = options.clearInterval ?? clearInterval;
  const timer = schedule(
    () => void checkNow(),
    options.intervalMs ?? DEFAULT_ACCESS_CHECK_INTERVAL_MS,
  );
  timer.unref?.();

  return {
    checkNow,
    stop() {
      stopped = true;
      cancel(timer);
      (options.clearTimeout ?? clearTimeout)(retryTimer);
    },
  };
}

export interface WorkerShutdownDependencies {
  acquirers: Array<Pick<Acquirer, "name" | "stop">>;
  lock: Pick<LockManager, "release">;
  capture?: Pick<WorkerCaptureHandle, "stop"> | null;
  beginShutdown?: () => Promise<void> | void;
  onShutdown?: () => Promise<void> | void;
  shutdownTimeoutMs?: number;
  finalExitCode?: () => number | Promise<number | undefined> | undefined;
  flush?: () => Promise<void>;
  exit?: (code: number) => void;
  /** Called with the final exit code right before a graceful exit. */
  recordStopped?: (code: number) => void;
  /** Bound for the whole shutdown; past it the worker exits 1. */
  deadlineMs?: number;
}

/** Await one hook, rejecting when its graceful-shutdown allowance expires. */
async function runShutdownHook(hook: () => Promise<void> | void, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(hook),
      // oxlint-disable-next-line promise/avoid-new -- setTimeout has no promise API.
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`shutdown hook timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Build the worker's idempotent signal handler.
 *
 * The first signal performs graceful cleanup. A second signal requests an
 * immediate non-zero exit so an uncooperative acquirer or child process can
 * never trap the daemon indefinitely. Dependencies are injectable so shutdown
 * ordering can be verified without sending signals to the test process.
 */
export function createWorkerShutdownHandler(
  dependencies: WorkerShutdownDependencies,
): (signal: string) => Promise<void> {
  let shuttingDown = false;
  let forceExitRequested = false;
  const exit = dependencies.exit ?? ((code: number) => process.exit(code));
  const flush = dependencies.flush ?? flushErrorTracking;

  return async (signal: string): Promise<void> => {
    if (shuttingDown) {
      if (!forceExitRequested) {
        forceExitRequested = true;
        console.warn(`\n⚠️  Received ${signal} during shutdown; forcing exit.`);
        exit(1);
      }
      return;
    }
    shuttingDown = true;
    console.log(`\n🛑 Received ${signal}, shutting down worker...`);
    const deadlineMs = dependencies.deadlineMs ?? DEFAULT_SHUTDOWN_DEADLINE_MS;
    const deadline = setTimeout(() => {
      if (forceExitRequested) return;
      forceExitRequested = true;
      console.warn(`⚠️  Graceful shutdown did not finish within ${deadlineMs / 1000}s; exiting.`);
      exit(1);
    }, deadlineMs);

    // Start admission shutdown before stopping acquirers. Do not await it
    // yet: an admitted automation holds its supervisor slot until its
    // acquirer terminates the child and releases the run context.
    let beginningShutdown: Promise<void> | null = null;
    if (dependencies.beginShutdown) {
      try {
        beginningShutdown = Promise.resolve(dependencies.beginShutdown());
      } catch (error) {
        beginningShutdown = Promise.reject(error);
      }
      // Attach a handler immediately so a synchronous failure cannot become
      // unhandled while an acquirer is still stopping. The original promise
      // remains rejected and is reported by the bounded hook below.
      void beginningShutdown.catch(() => undefined);
    }

    for (const acquirer of dependencies.acquirers) {
      try {
        await acquirer.stop();
      } catch (error) {
        console.warn(`⚠️  Failed to stop acquirer ${acquirer.name}: ${(error as Error).message}`);
      }
    }

    if (beginningShutdown || dependencies.onShutdown) {
      const timeoutMs = dependencies.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
      try {
        await runShutdownHook(async () => {
          await beginningShutdown;
          await dependencies.onShutdown?.();
        }, timeoutMs);
      } catch (error) {
        console.warn(`⚠️  Shutdown hook failed: ${(error as Error).message}`);
      }
    }

    // Release singleton ownership only after mode-specific resources settle.
    try {
      dependencies.lock.release();
    } catch (error) {
      console.warn(`⚠️  Failed to release worker lock: ${(error as Error).message}`);
    }
    try {
      dependencies.capture?.stop();
    } catch (error) {
      console.warn(`⚠️  Failed to stop worker log capture: ${(error as Error).message}`);
    }
    // Acquirers may have captured handled failures (poll/dispatch errors);
    // give pending events a bounded chance to send before exiting.
    try {
      await flush();
    } catch (error) {
      console.warn(`⚠️  Failed to flush error tracking: ${(error as Error).message}`);
    }
    console.log("👋 Worker stopped");
    if (!forceExitRequested) {
      let code = 0;
      if (dependencies.finalExitCode) {
        try {
          const override = await dependencies.finalExitCode();
          if (typeof override === "number") {
            code = override;
          }
        } catch (error) {
          console.warn(`⚠️  Final exit hook failed: ${(error as Error).message}`);
        }
      }
      clearTimeout(deadline);
      try {
        dependencies.recordStopped?.(code);
      } catch {
        // Status falls back to the lock alone.
      }
      exit(code);
    } else {
      clearTimeout(deadline);
    }
  };
}

/**
 * Start the worker daemon: single-instance lock, registered event acquirers,
 * and graceful shutdown on SIGINT/SIGTERM.
 *
 * @param options - Daemon options such as workspace lock and display label
 * @param acquirers - Polling acquirers to run (Mode 1); empty until detectors register
 */
export async function startWorker(
  options: WorkerOptions,
  acquirers: Acquirer[] = [],
): Promise<void> {
  // Entry-point safety net: the `devintern worker` CLI shell already
  // initialized tracking, but startWorker must not depend on that — a no-op
  // if initialized, a no-op with SENTRY_DISABLED=1 either way.
  initSentryOnce();

  // Self-capture first so the startup banner lands in the log files the
  // dashboard tails; a capture failure never blocks the daemon.
  let capture: WorkerCaptureHandle | null = null;
  if (options.logDir) {
    try {
      capture = startWorkerCapture(options.logDir);
    } catch {
      capture = null;
    }
  }

  console.log("👷 Starting devintern worker");
  console.log(`   Workspace: ${options.label ?? process.cwd()}`);
  console.log(
    `   Polling sources (Mode 1): ${
      acquirers.length > 0 ? acquirers.map((a) => a.name).join(", ") : "none configured"
    }`,
  );

  // Single-instance guard, separate from the CLI task lock so an idle daemon
  // does not block manual `devintern TASK-123` runs. The executor still takes
  // the task lock per run (one in-flight task per repo).
  const { lock, logDir: lifecycleDir } = options;
  const lockResult = lock.acquire();
  if (!lockResult.success) {
    console.error(`❌ ${lockResult.message.replace("devintern", "devintern worker")}`);
    process.exit(1);
  }

  if (acquirers.length === 0) {
    console.error("❌ No event sources enabled.");
    console.error(
      "   Set [defaults].task_query in workspace.toml, or add [[automations]] / [[estimations]].",
    );
    console.error("   Direct webhooks are a separate command:  devintern webhook serve");
    lock.release();
    // A restart cannot fix this; under a service manager, stop retrying.
    exitWorkerStartupPermanently();
  }

  try {
    await options.beforeAcquirersStart?.();
  } catch (error) {
    lock.release();
    capture?.stop();
    throw error;
  }

  const startedAcquirers: Acquirer[] = [];
  try {
    for (const acquirer of acquirers) {
      await acquirer.start();
      startedAcquirers.push(acquirer);
    }
    await options.onStarted?.(acquirers.map((acquirer) => acquirer.name));
    if (lifecycleDir) markWorkerStarted(lifecycleDir);
  } catch (error) {
    for (const acquirer of startedAcquirers) await acquirer.stop();
    lock.release();
    capture?.stop();
    throw error;
  }

  const accessMonitor = options.accessCheck
    ? startWorkerAccessMonitor({
        acquirers,
        check: options.accessCheck,
        onResult: options.onAccessResult,
        intervalMs: options.accessCheckIntervalMs,
      })
    : null;

  const shutdown = createWorkerShutdownHandler({
    acquirers,
    lock,
    capture,
    beginShutdown: options.beginShutdown,
    onShutdown: async () => {
      accessMonitor?.stop();
      await options.onShutdown?.();
    },
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    finalExitCode: options.finalExitCode,
    recordStopped: lifecycleDir
      ? (code) => writeWorkerLifecycle(lifecycleDir, { state: "stopped", exitCode: code })
      : undefined,
  });

  // This handler owns SIGINT/SIGTERM from here on: the CLI entry point's
  // task-run handler would otherwise exit 143 before the drain finishes.
  claimSignalHandling();
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  acknowledgeWorkerHandover();
}
