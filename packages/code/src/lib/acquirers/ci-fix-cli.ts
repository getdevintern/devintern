/**
 * CI repair subprocess: run `devintern address-review --ci-feedback` for one
 * PR through the worker's shared harness failover, and map the child's exit
 * to the watcher's repair outcome.
 */

import { spawn } from "child_process";

import { serializePrRun } from "./review-polling";
import {
  childOutputMode,
  forwardChildOutput,
  forwardedOutputEnv,
} from "../observability/child-output";
import { runWithFailover } from "../worker/failover-run";
import { settleJobChildClose } from "../worker/dead-run";
import { jobMemoryLimitReason, jobMemorySpawn } from "../worker/job-cgroup";
import { PR_HEAD_MOVED_EXIT_CODE } from "../worker/usage-limit-protocol";

/**
 * Outcome of requesting one CI repair from the workspace executor.
 *
 * - `true` / `false`: the repair ran and pushed / did not complete (counts
 *   against the PR's retry budget).
 * - `"deferred"`: never started (usage limit, busy worktree, slot not
 *   granted); retried later without using an attempt.
 * - `"superseded"`: never started because the PR/MR head moved since the
 *   failure was seen, or the change is no longer open. No attempt is used and
 *   the next poll evaluates the new head.
 */
export type CiFixResult = boolean | "deferred" | "superseded";

/**
 * Run `devintern address-review <pr-url> --ci-feedback <file>` as a CLI
 * subprocess, reusing the manual flow (worktree, sandboxed agent, commit,
 * push). The feedback JSON carries failing-check metadata and the truncated
 * log excerpt.
 *
 * @param repo - `owner/repo` slug
 * @param prNumber - Pull request number
 * @param feedbackPath - Path to the CI feedback JSON file
 * @param opts - Working directory and environment for the subprocess;
 *               the workspace worker runs from the repo's base worktree
 *               with its composed per-repo environment
 */
export function runCiFixViaCli(
  repo: string,
  prNumber: number,
  feedbackPath: string,
  opts: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    webUrl?: string;
    serializationKey?: string;
    expectedHeadSha?: string;
    signal?: AbortSignal;
  } = {},
): Promise<CiFixResult> {
  const prUrl = opts.webUrl ?? `https://github.com/${repo}/pull/${prNumber}`;
  return serializePrRun<CiFixResult>(opts.serializationKey ?? repo, prNumber, async () => {
    // CI repair is an agent job like any other, so it must run through the
    // shared failover: the worker's active harness is pinned into the child,
    // a usage limit fails over to the next chain entry, and an exhausted
    // chain defers instead of burning the PR's retry budget on a harness that
    // is still limited.
    // Exit code of the last child; `runWithFailover` reports a stale head
    // (PR_HEAD_MOVED_EXIT_CODE) as a plain "failed".
    let lastCode: number | undefined;
    const status = await runWithFailover(
      (env) =>
        new Promise<number>((resolve) => {
          let settled = false;
          let killTimer: ReturnType<typeof setTimeout> | undefined;
          let abort: (() => void) | undefined;
          const finish = (code: number) => {
            if (settled) return;
            settled = true;
            lastCode = code;
            if (abort) opts.signal?.removeEventListener("abort", abort);
            if (killTimer) clearTimeout(killTimer);
            // oxlint-disable-next-line promise/no-multiple-resolved -- settled guards a single resolution.
            resolve(code);
          };
          if (opts.signal?.aborted) {
            finish(1);
            return;
          }
          const detached = process.platform !== "win32";
          const output = childOutputMode();
          const spawnedAt = Date.now();
          const job = jobMemorySpawn(
            process.execPath,
            [
              process.argv[1],
              "address-review",
              prUrl,
              "--ci-feedback",
              feedbackPath,
              ...(opts.expectedHeadSha ? ["--expected-head", opts.expectedHeadSha] : []),
            ],
            { ...env, ...forwardedOutputEnv(output) },
          );
          const child = spawn(job.command, job.args, {
            stdio: ["inherit", output, output],
            cwd: opts.cwd,
            env: job.env,
            detached,
          });
          forwardChildOutput(child, `ci-fix ${prUrl}`);
          abort = () => {
            if (child.pid === undefined) return;
            try {
              if (detached) process.kill(-child.pid, "SIGTERM");
              else child.kill("SIGTERM");
            } catch {
              // The child may already have exited.
            }
            killTimer = setTimeout(() => {
              try {
                if (detached) process.kill(-child.pid!, "SIGKILL");
                else child.kill("SIGKILL");
              } catch {
                // The child may already have exited.
              }
            }, 5_000);
            killTimer.unref?.();
          };
          opts.signal?.addEventListener("abort", abort, { once: true });
          child.on("close", (code, signal) => {
            const memory = job.onClose();
            if (memory.exceeded && !opts.signal?.aborted) {
              console.warn(`⚠️  ci-fix for ${prUrl}: ${jobMemoryLimitReason(memory.label)}`);
            }
            if (!opts.signal?.aborted) {
              settleJobChildClose({
                env,
                selector: { repo, prNumber },
                spawnedAt,
                memory,
                signal,
                code,
                ...(child.pid !== undefined ? { childPid: child.pid } : {}),
              });
            }
            finish(code ?? 1);
          });
          child.on("error", (error) => {
            job.onClose();
            console.error(`❌ Failed to spawn ci-fix for ${prUrl}: ${error.message}`);
            finish(1);
          });
        }),
      opts.env ?? process.env,
    );
    // `runWithFailover` already maps a worktree held by another PR job (exit 4)
    // to `deferred`, so the watcher keeps its retry budget in that case too.
    if (status === "deferred") return "deferred";
    // The child refused stale feedback before running the agent: the head
    // moved (for example a conflict resolution pushed while this job waited).
    if (status === "failed" && lastCode === PR_HEAD_MOVED_EXIT_CODE) return "superseded";
    return status === "ok";
  });
}
