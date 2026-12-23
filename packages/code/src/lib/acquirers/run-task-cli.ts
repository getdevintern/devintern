/** Run one task through the CLI as a subprocess, for the worker's acquirers. */

import { spawn } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { cliResultToTaskResult, runWithFailover } from "../worker/failover-run";
import {
  settleDeadRun,
  taskProcessDeathReason,
  TASK_PROCESS_DIED_FAILURE,
} from "../worker/dead-run";
import type { UsageLimitWaitOptions } from "../worker/harness-route";
import { jobMemoryLimitReason, jobMemorySpawn } from "../worker/job-cgroup";
import { stopProcessTree } from "../worker/process-group";
import { isProtocolExitCode } from "../worker/usage-limit-protocol";
import { readRunOutcomeHint, RUN_OUTCOME_FILE_ENV } from "../worker/run-outcome-protocol";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";
import { QUEUE_CLAIM_ENV } from "../workspace/queue-failure-reason";
import type { RunRecord } from "../state/run-recorder";

/**
 * Outcome of one task execution. `true` means the run completed; `"deferred"`
 * means it never started (repo busy or every harness usage-limited) and must be
 * evaluated again next tick; `"skipped"` means the retry gate skipped an
 * unchanged incomplete ticket, which is deliberately not a run; `"interrupted"`
 * means a shutdown drain killed the run before it settled, so its outcome is
 * unknown rather than failed.
 */
export type TaskExecutionResult = boolean | "deferred" | "skipped" | "interrupted";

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
    /** Override the CLI entrypoint (tests). */
    entrypoint?: string;
    /** Wait for the harness a usage limit interrupts instead of failing over. */
    usageLimitWait?: UsageLimitWaitOptions;
    /**
     * Called after a clean exit or a skip with the status the child recorded,
     * which can still be `escalated` or `failed`.
     */
    onOutcome?: (outcome: RunOutcomeHint) => void;
    /**
     * Called when the worker itself had to settle this child's still-open run
     * after an abnormal close (memory limit, signal, or a non-zero exit without
     * a recorded outcome).
     */
    onDeadRun?: (run: RunRecord) => void;
  } = {},
): Promise<TaskExecutionResult> {
  // Distinguishes "the drain killed this run" from "the run failed and the
  // drain happened to start around the same time". Only the abort handler (or
  // an already-aborted signal) sets it, so the SIGTERM exit code of a drained
  // child is never mistaken for a genuine pipeline failure.
  let interrupted = false;
  const outcomeDir = opts.onOutcome
    ? mkdtempSync(join(tmpdir(), "devintern-run-outcome-"))
    : undefined;
  const outcomePath = outcomeDir ? join(outcomeDir, "outcome.json") : undefined;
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
        // A failover re-spawn must not inherit the previous attempt's status.
        if (outcomePath) rmSync(outcomePath, { force: true });
        const spawnedAt = Date.now();
        const job = jobMemorySpawn(
          process.execPath,
          [opts.entrypoint ?? process.argv[1], taskKey, ...extraArgs],
          outcomePath ? { ...env, [RUN_OUTCOME_FILE_ENV]: outcomePath } : env,
        );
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
          if (!interrupted && (signal || !isProtocolExitCode(code))) {
            const queueClaim = env[QUEUE_CLAIM_ENV];
            const settled = settleDeadRun({
              env: opts.env ?? env,
              selector: {
                ...(queueClaim ? { queueClaim } : { taskKey }),
                spawnedAt,
                closedAt: Date.now(),
              },
              reason: taskProcessDeathReason({ memory, signal, code }),
              failure: TASK_PROCESS_DIED_FAILURE,
              ...(child.pid !== undefined ? { childPid: child.pid } : {}),
            });
            if (settled) opts.onDeadRun?.(settled);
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
    {
      ...(opts.harnessPin ? { harnessPin: opts.harnessPin } : {}),
      ...(opts.usageLimitWait ? { usageLimitWait: opts.usageLimitWait } : {}),
    },
  );
  const outcome = readRunOutcomeHint(outcomePath);
  if (outcomeDir) rmSync(outcomeDir, { recursive: true, force: true });
  if (interrupted) return "interrupted";
  const taskResult = cliResultToTaskResult(result);
  // A held task exits as a skip and records why.
  if ((taskResult === true || taskResult === "skipped") && outcome) opts.onOutcome?.(outcome);
  return taskResult;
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
