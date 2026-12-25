/**
 * Run `devintern auto-merge` for one PR as a CLI subprocess with harness
 * failover, reading its structured result from a dedicated fd (the same
 * protocol `resolve-conflicts` uses).
 */

import { spawn } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { pinnedHarnessChildEnv } from "../agent/selection";
import {
  childOutputMode,
  forwardChildOutput,
  forwardedOutputEnv,
} from "../observability/child-output";
import { harnessLogRunEnv } from "../observability/harness-logs";
import { AUTO_MERGE_OUTCOMES } from "../review/auto-merge";
import type { AutoMergeOutcome, AutoMergePolicy, AutoMergeResult } from "../review/auto-merge";
import type { CiChecksProblem } from "../review/ci-checks";
import { runHarnessChain } from "../agent/run-harness-chain";
import { pinnedRetryAt, reportedPinnedRetryAt } from "../worker/pinned-usage-limit";
import { getWorkerFailover } from "../worker/failover";
import { providerBlockedMessage } from "../worker/harness-block";
import { PROVIDER_BLOCKED_REASON } from "../worker/failover-types";
import { runWithFailover } from "../worker/failover-run";
import {
  reclaimRunFromChild,
  recordRunChildOwner,
  settleJobChildClose,
  taskProcessDeathReason,
} from "../worker/dead-run";
import { jobMemoryLimitReason, jobMemorySpawn } from "../worker/job-cgroup";
import {
  AUTOMATION_ACCESS_EXIT_CODE,
  HARNESS_UNAVAILABLE_EXIT_CODE,
  PROVIDER_BLOCKED_EXIT_CODE,
  readUsageLimitHint,
  isProtocolExitCode,
  USAGE_LIMIT_EXIT_CODE,
  USAGE_LIMIT_FILE_ENV,
} from "../worker/usage-limit-protocol";
import { trackResultPipe } from "./result-pipe";
import { serializePrRun } from "./review-polling";

/** Default wall-clock budget for one auto-merge subprocess (review included). */
export const DEFAULT_AUTO_MERGE_TIMEOUT_MS = 30 * 60 * 1000;

export interface AutoMergeCliOptions {
  policy: AutoMergePolicy;
  expectedHeadSha: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Harness pinned by `[workspace].auto_merge_harness` (skips failover). */
  harnessPin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Override the CLI entrypoint (subprocess tests). */
  entrypoint?: string;
  /** This head's final allowed attempt: a failure is stated on the PR. */
  lastAttempt?: boolean;
  /** Worker run for this check; the child's agent transcript is filed under it. */
  runId?: number;
  /** The CI wait the PR already shows (`--ci-wait-posted`); not re-posted. */
  ciWaitPosted?: string;
}

/** CLI flags carrying the policy to the subprocess. */
export function autoMergeCliArgs(
  policy: AutoMergePolicy,
  expectedHeadSha: string,
  options: { lastAttempt?: boolean; ciWaitPosted?: string } = {},
): string[] {
  return [
    "--expected-head",
    expectedHeadSha,
    ...(options.lastAttempt ? ["--last-attempt"] : []),
    // `=` form: the message is free text.
    ...(options.ciWaitPosted ? [`--ci-wait-posted=${options.ciWaitPosted}`] : []),
    "--method",
    policy.method,
    ...(policy.review ? [] : ["--no-review"]),
    ...(policy.recheckOnPush === false ? ["--no-recheck-on-push"] : []),
    ...(policy.requireChecks ? ["--require-checks"] : []),
    ...(policy.requireApproval ? ["--require-approval"] : []),
    ...(policy.reviewPolicy ? ["--policy", policy.reviewPolicy] : []),
    // `=` form: the text may start with "-" (a bullet list).
    ...(policy.reviewInstructions ? [`--review-instructions=${policy.reviewInstructions}`] : []),
    // Already absolute (resolved against the workspace home by the config).
    ...(policy.rulesFile ? ["--rules-file", policy.rulesFile] : []),
    ...(policy.rules && !policy.rulesFile ? [`--rules=${policy.rules}`] : []),
    ...policy.safePaths.flatMap((glob) => ["--safe-path", glob]),
    ...policy.denyPaths.flatMap((glob) => ["--deny-path", glob]),
    ...(policy.reviewPaths ?? []).flatMap((glob) => ["--review-path", glob]),
    // Unset keeps the CLI default label; empty disables labeling.
    ...(policy.reviewLabel === undefined
      ? []
      : policy.reviewLabel
        ? ["--review-label", policy.reviewLabel]
        : ["--no-review-label"]),
    ...(policy.mergedLabel === undefined
      ? []
      : policy.mergedLabel
        ? ["--merged-label", policy.mergedLabel]
        : ["--no-merged-label"]),
  ];
}

const CI_CHECKS_PROBLEMS: readonly CiChecksProblem[] = [
  "no-checks",
  "no-passing",
  "pending",
  "failing",
];

function isCiChecksProblem(value: unknown): value is CiChecksProblem {
  return (CI_CHECKS_PROBLEMS as readonly unknown[]).includes(value);
}

/** Parse the subprocess result record; `null` when absent or malformed. */
export function parseAutoMergeResultLine(output: string): AutoMergeResult | null {
  let result: AutoMergeResult | null = null;
  for (const line of output.trimEnd().split("\n")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.message === "string" &&
      (AUTO_MERGE_OUTCOMES as readonly unknown[]).includes(record.outcome)
    ) {
      result = {
        outcome: record.outcome as AutoMergeOutcome,
        message: record.message,
        reviewed: record.reviewed === true,
        ...(record.ciWait === true ? { ciWait: true } : {}),
        ...(isCiChecksProblem(record.ciWaitProblem) ? { ciWaitProblem: record.ciWaitProblem } : {}),
        ...(record.ciChecksUnread === true ? { ciChecksUnread: true } : {}),
        ...(record.approvalWait === true ? { approvalWait: true } : {}),
        ...(typeof record.changedLines === "number" ? { changedLines: record.changedLines } : {}),
      };
    }
  }
  return result;
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // Already gone.
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }, 5_000).unref();
}

/** Failure result for an auto-merge child that closed without a result record. */
function autoMergeFailureResult(input: {
  parsed: AutoMergeResult | null;
  memory: { exceeded: boolean; label?: string };
  signal: NodeJS.Signals | null;
  code: number;
  aborted: boolean;
  timedOut: boolean;
  timeoutMs: number;
}): AutoMergeResult | null {
  if (input.parsed) return input.parsed;
  if (input.aborted) return null;
  // The caller maps a protocol exit to a deferral or the next harness.
  if (!input.memory.exceeded && !input.signal && isProtocolExitCode(input.code)) return null;
  const abnormal = input.memory.exceeded || input.signal !== null || input.code !== 0;
  if (!abnormal) return null;
  const message = input.timedOut
    ? `auto-merge timed out after ${input.timeoutMs}ms`
    : input.memory.exceeded
      ? jobMemoryLimitReason(input.memory.label)
      : taskProcessDeathReason({ signal: input.signal, code: input.code });
  return { outcome: "failed", message, reviewed: false };
}

function spawnOnce(
  prUrl: string,
  args: string[],
  opts: AutoMergeCliOptions & { env: Record<string, string | undefined> },
): Promise<{ code: number; result: AutoMergeResult | null }> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ code: 1, result: null });
      return;
    }
    let output = "";
    let settled = false;
    const stdout = childOutputMode();
    const spawnedAt = Date.now();
    const job = jobMemorySpawn(
      process.execPath,
      [opts.entrypoint ?? (process.argv[1] as string), "auto-merge", prUrl, ...args],
      {
        ...opts.env,
        DEVINTERN_RESULT_FD: "3",
        ...forwardedOutputEnv(stdout),
        ...(opts.runId !== undefined ? harnessLogRunEnv(opts.runId) : {}),
      },
    );
    const child = spawn(job.command, job.args, {
      detached: true,
      stdio: ["inherit", stdout, stdout, "pipe"],
      cwd: opts.cwd,
      env: job.env,
    });
    recordRunChildOwner(opts.runId, child.pid, opts.env, spawnedAt);
    forwardChildOutput(child, `auto-merge ${prUrl}`);
    const abort = () => killTree(child.pid);
    opts.signal?.addEventListener("abort", abort, { once: true });
    const timeoutMs = opts.timeoutMs ?? DEFAULT_AUTO_MERGE_TIMEOUT_MS;
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            console.warn(`⏱️  auto-merge for ${prUrl} exceeded ${timeoutMs / 1000}s; killing`);
            killTree(child.pid);
          }, timeoutMs)
        : null;
    child.stdio[3]?.on("data", (chunk: Buffer) => {
      if (output.length < 64 * 1024) output += chunk.toString();
    });
    const drainResult = trackResultPipe(child);
    /** An exited child can no longer time out or be aborted. */
    const disarm = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
    };
    const finish = (
      code: number,
      signal: NodeJS.Signals | null = null,
      aborted = opts.signal?.aborted ?? false,
    ) => {
      if (settled) return;
      settled = true;
      disarm();
      const memory = job.onClose();
      const parsed = parseAutoMergeResultLine(output);
      const result = autoMergeFailureResult({
        parsed,
        memory,
        signal,
        code,
        aborted,
        timedOut,
        timeoutMs,
      });
      if (result?.outcome === "failed" && !parsed && !aborted) {
        settleJobChildClose({
          env: opts.env,
          selector: opts.runId !== undefined ? { runId: opts.runId } : { prUrl },
          spawnedAt,
          memory,
          signal,
          code,
          reason: result.message,
          ...(child.pid !== undefined ? { childPid: child.pid } : {}),
        });
      }
      reclaimRunFromChild(opts.runId, opts.env);
      // oxlint-disable-next-line promise/no-multiple-resolved -- settled guards a single resolution.
      resolve({ code, result });
    };
    child.on("close", (code, signal) => {
      // The deadline and cancel cover the child, not the wait for its result.
      disarm();
      const aborted = opts.signal?.aborted ?? false;
      void drainResult().then(() => finish(code ?? 1, signal, aborted));
    });
    child.on("error", (error) => {
      console.error(`❌ Failed to spawn auto-merge for ${prUrl}: ${error.message}`);
      finish(1);
    });
  });
}

/**
 * Earliest instant a harness in the failover chain is usable again: when no
 * entry is usable (usage limits, start cooldowns, or both) the chain's resume
 * time, otherwise the earliest usage-limit reset. A run with its own chain is
 * judged on that chain.
 */
function failoverRetryAt(now: number, env: AutoMergeCliOptions["env"]): number | undefined {
  const failover = getWorkerFailover();
  const own = env && runHarnessChain(env);
  if (own) return failover?.manager.usableAtMs(own) ?? undefined;
  return failover?.chainUsableAtMs() ?? failover?.earliestChainResetMs(now);
}

function quotaDeferral(retryAt: number | undefined, cause?: string): AutoMergeResult {
  const resumes = retryAt ? `; review resumes after ${new Date(retryAt).toISOString()}` : "";
  return {
    outcome: "deferred",
    message: cause
      ? `${cause}${resumes}`
      : retryAt
        ? `agent usage limit${resumes}`
        : "no agent harness is available right now",
    reviewed: false,
    ...(retryAt ? { retryAt } : {}),
  };
}

/**
 * A harness pinned by `auto_merge_harness` runs outside the failover chain,
 * which would discard the child's reset hint; read it here instead so the
 * watcher waits for the real reset rather than relaunching into the limit.
 */
async function runPinned(
  prUrl: string,
  args: string[],
  opts: AutoMergeCliOptions & { harnessPin: string },
): Promise<AutoMergeResult> {
  const blockedUntil = getWorkerFailover()?.limitedUntil(opts.harnessPin) ?? null;
  if (blockedUntil !== null) return quotaDeferral(blockedUntil);
  const networkBlocked = getWorkerFailover()?.manager.networkBlockedUntil(opts.harnessPin) ?? null;
  if (networkBlocked !== null) return quotaDeferral(networkBlocked, PROVIDER_BLOCKED_REASON);
  const hintDir = mkdtempSync(join(tmpdir(), "devintern-auto-merge-limit-"));
  const hintPath = join(hintDir, "hint.json");
  try {
    const env = {
      ...pinnedHarnessChildEnv(opts.env ?? process.env, opts.harnessPin),
      [USAGE_LIMIT_FILE_ENV]: hintPath,
    };
    const spawned = await spawnOnce(prUrl, args, { ...opts, env });
    if (spawned.code === USAGE_LIMIT_EXIT_CODE) {
      return quotaDeferral(pinnedRetryAt(readUsageLimitHint(hintPath), opts.harnessPin));
    }
    if (spawned.code === PROVIDER_BLOCKED_EXIT_CODE) {
      const failover = getWorkerFailover();
      failover?.reportProviderBlocked(opts.harnessPin);
      return quotaDeferral(
        failover?.manager.networkBlockedUntil(opts.harnessPin) ?? undefined,
        PROVIDER_BLOCKED_REASON,
      );
    }
    const retryAt = reportedPinnedRetryAt(hintPath, opts.harnessPin);
    if (
      spawned.code === AUTOMATION_ACCESS_EXIT_CODE ||
      spawned.code === HARNESS_UNAVAILABLE_EXIT_CODE
    ) {
      return quotaDeferral(retryAt);
    }
    if (spawned.result?.outcome === "deferred" && retryAt !== undefined) {
      return { ...spawned.result, retryAt: Math.max(spawned.result.retryAt ?? 0, retryAt) };
    }
    return (
      spawned.result ?? {
        outcome: "failed",
        message: `auto-merge exited with code ${spawned.code} without a result`,
        reviewed: false,
      }
    );
  } finally {
    rmSync(hintDir, { recursive: true, force: true });
  }
}

/**
 * Evaluate (and possibly merge) one PR via the CLI. Serialized with the
 * other automatic pipelines on the same PR (reviews, conflicts, CI fixes).
 */
export function runAutoMergeViaCli(
  repo: string,
  prNumber: number,
  opts: AutoMergeCliOptions,
): Promise<AutoMergeResult> {
  const prUrl = `https://github.com/${repo}/pull/${prNumber}`;
  const args = autoMergeCliArgs(opts.policy, opts.expectedHeadSha, {
    lastAttempt: opts.lastAttempt,
    ciWaitPosted: opts.ciWaitPosted,
  });
  const { harnessPin } = opts;
  return serializePrRun(repo, prNumber, async () => {
    if (harnessPin) return runPinned(prUrl, args, { ...opts, harnessPin });
    let last: AutoMergeResult | null = null;
    const status = await runWithFailover(async (env) => {
      const spawned = await spawnOnce(prUrl, args, { ...opts, env });
      last = spawned.result;
      return spawned.code;
    }, opts.env ?? process.env);
    // Every harness is limited (or none could start): the chain's windows say
    // when the earliest one returns.
    if (status === "deferred") {
      return quotaDeferral(failoverRetryAt(Date.now(), opts.env), providerBlockedMessage(opts.env));
    }
    return (
      last ?? {
        outcome: "failed",
        message: `auto-merge exited without a result (${status})`,
        reviewed: false,
      }
    );
  });
}
