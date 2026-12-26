/**
 * Shared "hold → wait for idle → hand over" machinery for worker restarts.
 *
 * Two callers use it:
 * - the idle self-update (`workspace/worker-auto-update.ts`), after it has
 *   installed a newer global CLI;
 * - `devintern worker restart --when-idle`, when an operator asks the running
 *   worker to pick up the binary currently on disk.
 *
 * Both hold admissions (no new work starts; queued work is deferred and
 * re-offered later), never abort running jobs, and then either exit non-zero so
 * a service manager restarts the worker or spawn a detached successor that
 * acknowledges readiness. `finalExitCode` is what the shutdown handler calls.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TaskSupervisor } from "./supervisor";
import { WORKER_READY_FILE_ENV_VAR } from "./handover";

/** How often the idle wait re-reads the supervisor while jobs run. */
const DEFAULT_IDLE_WAIT_INTERVAL_MS = 1_000;

/**
 * Maximum time for the replacement to start its acquirers and acknowledge
 * readiness. A mere process spawn does not prove that it can serve work.
 */
const SUCCESSOR_READY_TIMEOUT_MS = 30_000;

/**
 * Env var tagging a worker that a previous worker spawned as its own
 * successor (see `spawnWorkerSuccessor`). Once the parent exits, macOS
 * reparents the detached child to launchd (pid 1), which is indistinguishable
 * from a launchd job by ppid alone — so a tagged worker must never take the
 * manager-restart path (exit non-zero expecting a relaunch that will never
 * come) and instead always spawns its own successor.
 */
const WORKER_HANDOVER_ENV_VAR = "DEVINTERN_HANDOVER";

/**
 * Whether this process was started by a service manager, so exiting non-zero
 * makes it come back (systemd user unit or launchd agent). systemd exports
 * `INVOCATION_ID`/`SYSTEMD_EXEC_PID` to every unit process; generated
 * definitions set `DEVINTERN_SERVICE=1` (launchd exports no identifying
 * variables). As a fallback on macOS, a job parented directly by launchd
 * (pid 1) is also treated as manager-supervised — except for handover
 * successors (`DEVINTERN_HANDOVER=1`, set by `spawnWorkerSuccessor`): their
 * pid-1 parent may just be launchd reparenting an orphan, so the ppid
 * heuristic is skipped for them and they self-spawn instead. The explicit
 * markers above stay authoritative for tagged processes too.
 */
export function runningUnderServiceManager(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  ppid: number = process.ppid,
): boolean {
  if (env.DEVINTERN_SERVICE === "1") return true;
  if (env.INVOCATION_ID) return true;
  if (env.SYSTEMD_EXEC_PID) return true;
  if (env[WORKER_HANDOVER_ENV_VAR] === "1") return false;
  if (platform === "darwin" && ppid === 1) return true;
  return false;
}

/**
 * Whether `pid` belongs to a live process, probed with signal 0. A missing
 * pid (the spawn already failed) reads as dead; EPERM still means the
 * process exists (owned by another user), so only ESRCH reads as dead.
 */
function isProcessAlive(
  pid: number | undefined,
  signalFn: typeof process.kill = process.kill,
): boolean {
  if (!pid) return false;
  try {
    signalFn(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Spawn a replacement worker process on the (already updated) global install,
 * detached so it outlives this process and survives terminal hangups. The
 * successor is tagged `DEVINTERN_HANDOVER=1` so its own update/restart cycle
 * cannot mistake macOS's reparent-to-launchd (pid 1) for service-manager
 * supervision and exit non-zero for a restart that will never come. Resolves
 * true only after the replacement has started its acquirers and acknowledged
 * readiness. Early exits, spawn errors, and startup timeouts fail the handover
 * instead of letting the parent exit successfully.
 */
export function spawnWorkerSuccessor(options?: {
  argv?: string[];
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  /** Override the startup readiness timeout (tests). */
  verifyTimeoutMs?: number;
  /** Override the liveness probe used after readiness (tests). */
  signalFn?: typeof process.kill;
  /** Log tag without brackets; `restart` by default, `update` for the updater. */
  logLabel?: string;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}): Promise<boolean> {
  const log = options?.log ?? console.log;
  const warn = options?.warn ?? console.warn;
  const tag = `[${options?.logLabel ?? "restart"}]`;
  const execPath = options?.execPath ?? process.execPath;
  const args = (options?.argv ?? process.argv).slice(1);
  const spawnFn = options?.spawnFn ?? spawn;
  const signalFn = options?.signalFn ?? process.kill;
  let readyDir: string;
  try {
    readyDir = mkdtempSync(join(tmpdir(), "devintern-handover-"));
  } catch (error) {
    warn(`⚠️  ${tag} could not prepare worker handover: ${(error as Error).message}`);
    return Promise.resolve(false);
  }
  const readyFile = join(readyDir, "ready");
  const env = {
    ...(options?.env ?? process.env),
    [WORKER_HANDOVER_ENV_VAR]: "1",
    [WORKER_READY_FILE_ENV_VAR]: readyFile,
  };
  try {
    const child = spawnFn(execPath, args, {
      detached: true,
      stdio: "inherit",
      env,
    });
    child.unref();
    log(`🔁 ${tag} handing over to the restarted worker (pid ${child.pid ?? "?"})`);
    // The successor writes the marker only after the lock, acquirers, and
    // shutdown handlers are ready. Keep the timer referenced while waiting:
    // the detached child itself does not keep the parent alive.
    // oxlint-disable-next-line promise/avoid-new -- deliberate event-to-promise bridge for readiness.
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const poll = setInterval(() => {
        try {
          if (readFileSync(readyFile, "utf8") !== String(child.pid)) return;
        } catch {
          return;
        }
        if (isProcessAlive(child.pid, signalFn)) settle(true);
        else {
          warn(`⚠️  ${tag} replacement worker exited before it became ready.`);
          settle(false);
        }
      }, 50);
      const timeout = setTimeout(() => {
        warn(
          `⚠️  ${tag} replacement worker did not become ready within ${options?.verifyTimeoutMs ?? SUCCESSOR_READY_TIMEOUT_MS}ms.`,
        );
        try {
          child.kill?.("SIGTERM");
        } catch {
          // The child may have exited concurrently.
        }
        settle(false);
      }, options?.verifyTimeoutMs ?? SUCCESSOR_READY_TIMEOUT_MS);
      const settle = (ready: boolean): void => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        // oxlint-disable-next-line promise/no-multiple-resolved -- settled guards every completion path.
        clearTimeout(timeout);
        rmSync(readyDir, { recursive: true, force: true });
        // oxlint-disable-next-line promise/no-multiple-resolved -- settled guards every completion path.
        resolve(ready);
      };
      child.once("error", (error) => {
        warn(`⚠️  ${tag} replacement worker failed to start: ${(error as Error).message}`);
        settle(false);
      });
      child.once("exit", () => {
        warn(`⚠️  ${tag} replacement worker exited before it became ready.`);
        settle(false);
      });
    });
  } catch (error) {
    rmSync(readyDir, { recursive: true, force: true });
    warn(`⚠️  ${tag} could not start the restarted worker: ${(error as Error).message}`);
    return Promise.resolve(false);
  }
}

/** Point-in-time view of the jobs a restart is waiting on. */
export interface IdleProgress {
  running: number;
  queued: number;
  waitedMs: number;
}

export type IdleWaitResult = "idle" | "timeout" | "aborted" | "cancelled";

export interface IdleWaitOptions {
  /** How long to wait for running jobs before giving up. */
  timeoutMs: number;
  /** Poll cadence while jobs run (tests inject their own clock/sleep). */
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called at the start, on every change, and once just before returning. */
  onProgress?: (progress: IdleProgress) => void;
  /** A shutdown drain already started: stop waiting and leave admissions closed. */
  isShuttingDown?: () => boolean;
  /** The accepted request was cancelled: stop waiting and release admissions. */
  isCancelled?: () => boolean;
}

export interface WorkerRestartHandoffOptions {
  supervisor: TaskSupervisor;
  /** Begin the worker's graceful shutdown. Called at most once. */
  requestShutdown: () => void;
  /** argv used for the successor spawn (tests). */
  argv?: string[];
  /** Env used for service-manager detection and the successor (tests). */
  env?: NodeJS.ProcessEnv;
  /** Override service-manager detection (tests). */
  underServiceManager?: () => boolean;
  /** Override successor spawn (tests). */
  spawnSuccessor?: () => boolean | Promise<boolean>;
  /** Log tag without brackets; `restart` by default, `update` for the updater. */
  logLabel?: string;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface WorkerRestartHandoff {
  /** Reject new admissions without touching running jobs. */
  holdAdmissions(): void;
  /** Lift the admission hold (a shutdown drain stays closed). */
  releaseAdmissions(): void;
  /**
   * Poll until no jobs are running. Does not release the hold; callers decide
   * whether an idle or timed-out result hands over or resumes admissions.
   */
  waitForIdle(options: IdleWaitOptions): Promise<IdleWaitResult>;
  /**
   * Hold admissions and wait for running jobs to reach zero. Releases the hold
   * again on timeout/abort, so the worker is never left paused.
   */
  holdAndWaitForIdle(options: IdleWaitOptions): Promise<IdleWaitResult>;
  /**
   * Keep admissions held, mark a restart pending, and start the shutdown.
   * A `logLabel` tags this handover (`update` vs `restart`) for shared loggers.
   */
  requestRestart(logLabel?: string): boolean;
  isRestartPending(): boolean;
  /**
   * Exit code for the shutdown handler: non-zero asks a service manager to
   * restart the worker; without one the successor spawn covers it and the
   * worker exits 0. The spawn result is awaited so a failed handover falls
   * back to the manager path via the non-zero status. Undefined when no
   * restart is pending.
   */
  finalExitCode(): Promise<number | undefined>;
}

/** Build the shared hold/wait/hand-over controller. See the module doc. */
export function createWorkerRestartHandoff(
  options: WorkerRestartHandoffOptions,
): WorkerRestartHandoff {
  const log = options.log ?? ((message: string) => console.log(message));
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const env = options.env ?? process.env;
  const supervisor = options.supervisor;
  let logLabel = options.logLabel ?? "restart";
  let restartPending = false;

  const waitForIdle = async (wait: IdleWaitOptions): Promise<IdleWaitResult> => {
    const now = wait.now ?? Date.now;
    const intervalMs = wait.intervalMs ?? DEFAULT_IDLE_WAIT_INTERVAL_MS;
    const sleep = wait.sleep ?? ((ms: number) => Bun.sleep(ms));
    const startedAt = now();
    let lastRunning = -1;
    let lastQueued = -1;
    let lastEmitAt = -Infinity;

    const emit = (force: boolean): void => {
      const running = supervisor.inFlightCount();
      const queued = supervisor.queuedCount();
      const at = now();
      if (!force && running === lastRunning && queued === lastQueued) return;
      lastRunning = running;
      lastQueued = queued;
      lastEmitAt = at;
      wait.onProgress?.({ running, queued, waitedMs: at - startedAt });
    };

    emit(true);
    for (;;) {
      if (wait.isShuttingDown?.()) {
        emit(true);
        return "aborted";
      }
      if (wait.isCancelled?.()) {
        emit(true);
        return "cancelled";
      }
      if (supervisor.inFlightCount() === 0) {
        emit(true);
        return "idle";
      }
      const waitedMs = now() - startedAt;
      if (waitedMs >= wait.timeoutMs) {
        emit(true);
        return "timeout";
      }
      // The final progress tick before the deadline keeps the CLI's countdown
      // from looking stale while the worker writes no changes.
      if (now() - lastEmitAt >= intervalMs) emit(false);
      await sleep(Math.max(1, Math.min(intervalMs, wait.timeoutMs - waitedMs)));
    }
  };

  return {
    holdAdmissions(): void {
      supervisor.holdAdmissions();
    },

    releaseAdmissions(): void {
      supervisor.resume();
    },

    waitForIdle,

    async holdAndWaitForIdle(wait: IdleWaitOptions): Promise<IdleWaitResult> {
      supervisor.holdAdmissions();
      const result = await waitForIdle(wait);
      if (result !== "idle") supervisor.resume();
      return result;
    },

    requestRestart(nextLogLabel?: string): boolean {
      if (restartPending) return false;
      if (nextLogLabel) logLabel = nextLogLabel;
      restartPending = true;
      options.requestShutdown();
      return true;
    },

    isRestartPending(): boolean {
      return restartPending;
    },

    async finalExitCode(): Promise<number | undefined> {
      if (!restartPending) return undefined;
      if (options.underServiceManager?.() ?? runningUnderServiceManager(env)) {
        log(
          `[${logLabel}] exiting with a restart-requested status so the service manager ` +
            "brings the worker back on the current binary.",
        );
        return 1;
      }
      const spawned = await (options.spawnSuccessor ?? spawnWorkerSuccessor)({
        log,
        warn,
        logLabel,
      });
      return spawned ? 0 : 1;
    },
  };
}
