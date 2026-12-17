/**
 * CI failure watcher acquirer (worker Mode 1, Tier 1): watch provider CI
 * checks on the agent's own PRs and auto-fix
 * failures, closing the loop from "agent opened PR" to "PR green".
 *
 * Each tick, for every open PR in the `agent_prs` registry:
 * 1. Conditional GET on the PR itself — closed/merged PRs leave the watch
 *    list; fork PRs are skipped gracefully (Actions rarely runs there).
 * 2. ETag-cached conditional GETs on the head SHA's Actions runs and combined
 *    commit status. Only terminal `failure` conclusions are actionable —
 *    the agent's own pushes constantly re-run CI as `in_progress`.
 *    Pending, failing, and not-yet-reported CI stays on the workspace cadence;
 *    unchanged terminal-green PRs progressively back off to 5, 15, then 30
 *    minutes. Any observed PR or CI change restores the fast cadence.
 * 3. When a new failure appears, fetch the failing jobs' logs, truncate them
 *    to the error-relevant tail, and run
 *    `devintern address-review --ci-feedback <file>` as a CLI
 *    subprocess — reusing the whole review pipeline (worktree prep,
 *    sandboxed agent spawn, commit/push with hook retries).
 *
 * Guardrails:
 * - Successfully handled failures dedupe per `headSha + checkRunId` via
 *   `processed_events`, while failed/no-op agent invocations remain eligible
 *   for retry across worker restarts.
 * - Consecutive failed autofix attempts per PR are capped (`CI_FIX_MAX_
 *   ATTEMPTS`, default 3). On exhaustion the watcher posts an escalation
 *   comment and stops retrying until the head moves again (a human push) —
 *   or CI passes, which resets the budget outright.
 */

import { startFirstTickInBackground } from "./background-tick";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawn } from "child_process";

import type { WebhookQueue } from "../state/webhook-queue";
import type {
  AgentPrCloseReason,
  AgentPrMergeDetails,
  CiFixState,
  WorkerState,
} from "../state/worker-state";
import { RowParseError } from "../state/row-parse";
import type { Acquirer } from "../../worker";
import type { CiFailureFeedback } from "../review/formatter";
import { classifyAgentPrState, resolveAgentPrMerge } from "../review/agent-pr-reconciler";
import { serializePrRun } from "./review-polling";
import {
  childOutputMode,
  forwardChildOutput,
  forwardedOutputEnv,
} from "../observability/child-output";
import { runWithFailover } from "../worker/failover-run";
import { settleJobChildClose } from "../worker/dead-run";
import { jobMemoryLimitReason, jobMemorySpawn } from "../worker/job-cgroup";
import { parseMaxAttemptsFromEnv } from "./ci-fix-attempts";
import { PR_HEAD_MOVED_EXIT_CODE } from "../worker/usage-limit-protocol";
import { describeGitHubAuthFailure, isGitHubAuthError } from "../code-host/github/github-errors";

import type {
  CiProvider,
  CiAggregateState,
  CiFailure as PendingFailure,
} from "../code-host/ci-provider";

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

export interface CiFailureWatcherAcquirerOptions {
  intervalSeconds: number;
  workerState: WorkerState;
  queue: WebhookQueue;
  provider: CiProvider;
  /**
   * Fix CI failures on one PR given a feedback JSON path (injected for
   * tests). Resolves success when the fix was committed and pushed.
   */
  fixPr: (
    repo: string,
    prNumber: number,
    feedbackPath: string,
    expectedHeadSha: string,
  ) => Promise<CiFixResult>;
  /**
   * Settle the `in_progress` CI-fix run after a failed `fixPr`. The child that
   * owns the run may have been killed before it could close it; failing it
   * here keeps the restart reaper from counting the same attempt twice.
   */
  settleCiFixRun?: (repo: string, prNumber: number) => void;
  /** Max consecutive failed autofix attempts per PR (default 3). */
  maxAttempts?: number;
  /** Live workspace switch; false suppresses all GitHub polling and fixes. */
  enabled?: () => boolean;
  /** Clock override for deterministic scheduling tests. */
  now?: () => number;
  verbose?: boolean;
  /** Optional provider-specific watch list; defaults to registered GitHub PRs. */
  watchedChanges?: () => Array<{ repo: string; prNumber: number }>;
  /** Optional provider-specific close operation. */
  markClosed?: (
    repo: string,
    prNumber: number,
    reason?: AgentPrCloseReason,
    merge?: AgentPrMergeDetails,
  ) => void;
  /** Durable key namespace; defaults to `github`. */
  namespace?: string;
  /** Human-readable provider label used for missing-log diagnostics. */
  ciProviderLabel?: string;
  /** Provider-native display reference, for example `group/project!17`. */
  describeChange?: (repo: string, prNumber: number) => string;
  /** Provider-native project path stored in CI feedback. */
  feedbackRepository?: (repo: string) => string;
  /** Recovery sentence appended to the exhausted-attempt comment. */
  escalationRecoveryText?: string;
}

/** Dedupe source for CI failures (keyed by head SHA + workflow run/status id). */
const SOURCE = "github:ci";

/** Reason recorded on a CI-fix run whose child never closed it. */
export const CI_FIX_INCOMPLETE_REASON = "CI fix attempt did not complete";

/** Default consecutive-attempt cap per PR (`CI_FIX_MAX_ATTEMPTS` override). */
export const DEFAULT_CI_FIX_MAX_ATTEMPTS = 3;

/** Poll delays for PRs whose terminal-green CI remains unchanged. */
export const CI_GREEN_BACKOFF_SECONDS = [5 * 60, 15 * 60, 30 * 60] as const;

/** Log excerpt limits: raw CI logs can be megabytes. */
const LOG_MAX_LINES = 200;
const LOG_CONTEXT_LINES = 5;
const LOG_MAX_CHARS = 16_000;

/** ANSI escape sequences (colors/cursor control) polluting CI logs. */
const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][0-9;]*[A-Za-z]/g;

/**
 * Strip ANSI codes and reduce raw CI logs to the failure-relevant tail.
 *
 * Error lines are located across the WHOLE log (an error at the top of a
 * multi-thousand-line build log is still the root cause) and kept with
 * surrounding context, together with an always-included tail window. The
 * result is capped at {@value LOG_MAX_CHARS} chars so the agent's context
 * cannot be blown by a multi-megabyte build log.
 *
 * @param raw - Raw job-log text (may be empty/null)
 * @param options - Line/char limits (overridable for tests)
 * @returns Truncated excerpt, or `null` when there is nothing to show
 */
export function truncateCiLogs(
  raw: string | null | undefined,
  options: {
    maxLines?: number;
    contextLines?: number;
    maxChars?: number;
  } = {},
): string | null {
  if (!raw || !raw.trim()) {
    return null;
  }

  const maxLines = options.maxLines ?? LOG_MAX_LINES;
  const contextLines = options.contextLines ?? LOG_CONTEXT_LINES;
  const maxChars = options.maxChars ?? LOG_MAX_CHARS;

  const clean = raw.replace(ANSI_PATTERN, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");

  const errorPattern =
    /(##\[error\])|(\berror\b)|(\bfail(ed|ure|ing)?\b)|(exception)|(assertion)|(✗)|(✘)|(exit code [1-9])/i;
  const keep = new Set<number>();
  const tailStart = Math.max(0, lines.length - Math.min(maxLines, 60));
  for (let i = tailStart; i < lines.length; i++) {
    keep.add(i);
  }
  for (let i = 0; i < lines.length; i++) {
    if (!errorPattern.test(lines[i])) {
      continue;
    }
    for (
      let j = Math.max(0, i - contextLines);
      j <= Math.min(lines.length - 1, i + contextLines);
      j++
    ) {
      keep.add(j);
    }
  }

  const keptIndices = [...keep].sort((a, b) => a - b);
  const parts: string[] = [];
  let previous = -2;
  for (const index of keptIndices) {
    if (index !== previous + 1 && parts.length > 0) {
      parts.push("...");
    }
    parts.push(lines[index]);
    previous = index;
  }
  let excerpt = parts.join("\n");

  if (excerpt.length > maxChars) {
    excerpt = `...\n${excerpt.slice(-maxChars)}`;
  }
  return excerpt.trim() ? excerpt : null;
}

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

interface CachedCiSnapshot {
  sha: string;
  state: CiAggregateState;
  failures: PendingFailure[];
}

type PollOutcome = "active" | "unchanged-green" | "removed";

interface CiAuthFailureEntry {
  repo: string;
  lastWarnAt: number | null;
  active: boolean;
}

/** What one PR poll actually exercised, so recovery is only claimed where tested. */
interface CiPollProgress {
  /**
   * True once every configured CI stream was fetched for this PR. PR-state
   * reads alone (fork PRs, a missing head SHA) are metadata-only and cannot
   * prove the CI endpoints recovered.
   */
  ciQueried: boolean;
}

interface GreenPollSchedule {
  /** Index of the delay to use after the next unchanged-green observation. */
  nextBackoffIndex: number;
  nextPollAt: number;
}

function parseSnapshot(value?: string): CachedCiSnapshot | null {
  if (!value?.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(value) as CachedCiSnapshot;
    return parsed && typeof parsed.sha === "string" && Array.isArray(parsed.failures)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Watches CI on the agent's own PRs and triggers autofix runs.
 */
export class CiFailureWatcherAcquirer implements Acquirer {
  readonly name = "poll:ci-failures";
  private options: CiFailureWatcherAcquirerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private greenPollSchedules = new Map<string, GreenPollSchedule>();
  /** Per-repo throttle state for permanent CI-read credential failures. */
  private authFailures = new Map<string, CiAuthFailureEntry>();
  /** Repos whose CI read failed authentication during the current tick. */
  private tickAuthFailedRepos = new Set<string>();

  constructor(options: CiFailureWatcherAcquirerOptions) {
    this.options = {
      ...options,
      maxAttempts: options.maxAttempts ?? parseMaxAttemptsFromEnv(DEFAULT_CI_FIX_MAX_ATTEMPTS),
    };
  }

  /** Start watching: immediate first tick, then on the configured interval. */
  async start(): Promise<void> {
    const enabled = this.options.enabled?.() ?? true;
    console.log(
      `${enabled ? "🤖" : "⏸️ "} CI failure fixes ${enabled ? "enabled" : "disabled"}; ` +
        `poll interval ${this.options.intervalSeconds}s ` +
        `(watching ${
          this.options.watchedChanges?.().length ??
          this.options.workerState.listOpenAgentPrs().length
        } open change request(s))`,
    );
    // Arm the interval first, then run the first tick in the background: the
    // busy guard turns an interval fire during it into a no-op, and a long
    // first tick must not hold later acquirers (see background-tick.ts).
    this.timer = setInterval(() => void this.tick(), this.options.intervalSeconds * 1000);
    startFirstTickInBackground(this.name, () => this.tick());
  }

  /** Stop watching (an in-flight tick finishes its current PR). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Apply a live workspace poll-interval change. */
  updateInterval(seconds: number): void {
    this.options.intervalSeconds = seconds;
    // Reconcile every watched PR promptly after a live cadence change.
    this.greenPollSchedules.clear();
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
  }

  /** One polling cycle over all watched PRs. Skipped while busy. */
  async tick(): Promise<void> {
    if (this.busy) {
      return;
    }
    if (!(this.options.enabled?.() ?? true)) {
      // Re-enabling should always perform a prompt reconciliation.
      this.greenPollSchedules.clear();
      return;
    }
    this.busy = true;

    try {
      this.tickAuthFailedRepos.clear();
      const watchedPrs =
        this.options.watchedChanges?.() ?? this.options.workerState.listOpenAgentPrs();
      const watchedKeys = new Set(watchedPrs.map((pr) => this.prKey(pr.repo, pr.prNumber)));
      const watchedRepos = new Set(watchedPrs.map((pr) => pr.repo));
      for (const key of this.greenPollSchedules.keys()) {
        if (!watchedKeys.has(key)) this.greenPollSchedules.delete(key);
      }
      for (const [key, entry] of this.authFailures) {
        if (!watchedRepos.has(entry.repo)) this.authFailures.delete(key);
      }

      const ciSucceededRepos = new Set<string>();
      for (const pr of watchedPrs) {
        const key = this.prKey(pr.repo, pr.prNumber);
        const schedule = this.greenPollSchedules.get(key);
        if (schedule && schedule.nextPollAt > this.now()) {
          continue;
        }

        const progress: CiPollProgress = { ciQueried: false };
        try {
          const outcome = await this.pollPr(pr.repo, pr.prNumber, progress);
          if (progress.ciQueried) ciSucceededRepos.add(pr.repo);
          if (outcome === "unchanged-green") {
            this.scheduleGreenPoll(key, schedule?.nextBackoffIndex ?? 0);
          } else {
            // Pending, failing, newly changed, and newly observed CI stays on
            // the configured fast cadence. Closed PRs are removed separately.
            this.greenPollSchedules.delete(key);
          }
        } catch (error) {
          this.greenPollSchedules.delete(key);
          if (isGitHubAuthError(error)) {
            // A rejected or under-scoped credential fails identically on every
            // request, so re-reporting it per PR per tick floods the log.
            this.warnAuthFailure(pr.repo, pr.prNumber, error as Error);
            continue;
          }
          console.warn(
            `⚠️  [${this.name}] polling ${pr.repo}#${pr.prNumber} failed: ${(error as Error).message}`,
          );
        }
      }
      // Only a tick where every CI stream was fetched proves polling works
      // again; a metadata-only success (fork PR, missing head SHA) must not
      // clear a CI throttle it never re-tested.
      for (const repo of ciSucceededRepos) {
        if (!this.tickAuthFailedRepos.has(repo)) {
          this.noteAuthRecovery(repo);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  /** One credential warning per repo per rolling hour. */
  private static AUTH_WARN_INTERVAL_MS = 60 * 60 * 1000;

  private static authKey(repo: string): string {
    return repo.toLowerCase();
  }

  private warnAuthFailure(repo: string, prNumber: number, error: Error): void {
    const key = CiFailureWatcherAcquirer.authKey(repo);
    this.tickAuthFailedRepos.add(repo);
    const entry = this.authFailures.get(key) ?? {
      repo,
      lastWarnAt: null,
      active: false,
    };
    entry.active = true;
    const now = this.now();
    if (
      entry.lastWarnAt !== null &&
      now - entry.lastWarnAt < CiFailureWatcherAcquirer.AUTH_WARN_INTERVAL_MS
    ) {
      this.authFailures.set(key, entry);
      return;
    }
    entry.lastWarnAt = now;
    this.authFailures.set(key, entry);
    console.warn(
      `⚠️  [${this.name}] GitHub rejected the credential while polling ${repo}#${prNumber}: ` +
        `${error.message} ${describeGitHubAuthFailure(error, "ci")} ` +
        "See docs/code/pr-follow-up.md#ci-failures-on-the-agents-prs.",
    );
  }

  /** Announce CI polling recovery and rearm its throttle. */
  private noteAuthRecovery(repo: string): void {
    const key = CiFailureWatcherAcquirer.authKey(repo);
    const entry = this.authFailures.get(key);
    if (!entry?.active) return;
    this.authFailures.delete(key);
    console.log(
      `✅ [${this.name}] GitHub credential accepted again for ${repo}; CI polling recovered`,
    );
  }

  /** Promptly reconcile one watched change after an authenticated provider hint. */
  async reconcile(repo: string, prNumber: number): Promise<void> {
    if (this.busy || !(this.options.enabled?.() ?? true)) return;
    const watched = this.options.watchedChanges?.() ?? this.options.workerState.listOpenAgentPrs();
    if (!watched.some((change) => change.repo === repo && change.prNumber === prNumber)) return;
    this.busy = true;
    const key = this.prKey(repo, prNumber);
    try {
      const outcome = await this.pollPr(repo, prNumber, { ciQueried: false });
      if (outcome === "unchanged-green") {
        this.scheduleGreenPoll(key, 0);
      } else {
        this.greenPollSchedules.delete(key);
      }
    } finally {
      this.busy = false;
    }
  }

  /** ETag-cached CI stream fetch; aggregate the observation for this head SHA. */
  private async collectCiObservations(
    repo: string,
    prNumber: number,
    headSha: string,
    prResult: Awaited<ReturnType<CiProvider["fetchChange"]>>,
  ): Promise<{ pending: PendingFailure[]; ciChanged: boolean; fullyGreen: boolean }> {
    const { workerState } = this.options;
    const pending: PendingFailure[] = [];
    const states: CiAggregateState[] = [];
    let ciChanged = !prResult.notModified;
    for (const stream of this.options.provider.streams) {
      const source = `${this.namespace}:${stream.key}:${repo}#${prNumber}`;
      const cursor = workerState.getCursor(source);
      const cached = parseSnapshot(cursor?.cursorValue);
      const result = await stream.fetch(
        repo,
        prNumber,
        headSha,
        cached?.sha === headSha ? cursor?.etag : undefined,
      );
      ciChanged ||= !result.notModified;
      const observation = result.notModified
        ? cached?.sha === headSha
          ? cached
          : null
        : result.data;
      states.push(observation?.state ?? "unknown");
      pending.push(...(observation?.failures ?? []));
      if (!result.notModified && result.data) {
        workerState.setCursor(
          source,
          JSON.stringify({ sha: headSha, ...result.data }),
          result.etag,
        );
      }
    }
    const fullyGreen =
      pending.length === 0 &&
      states.every((state) => state === "success" || state === "empty") &&
      states.some((state) => state === "success");
    if (fullyGreen) {
      this.resetRetryBudget(repo, prNumber, "CI passed");
      this.settleDeferredFixes(repo, prNumber);
    }
    return { pending, ciChanged, fullyGreen };
  }

  /**
   * Enforce the retry cap and, when budget remains, gather logs and run one fix
   * attempt. Evaluated on every observation so exhaustion escalates even when
   * the failing run was already handled but produced no new CI run.
   */
  private async handleFreshCiFailures(params: {
    repo: string;
    prNumber: number;
    headSha: string;
    fresh: PendingFailure[];
    pending: PendingFailure[];
  }): Promise<PollOutcome> {
    const { workerState, verbose } = this.options;
    const { repo, prNumber, headSha, fresh, pending } = params;
    const state = workerState.getCiFixState(repo, prNumber);
    if (
      state.escalatedSha &&
      state.escalatedSha !== headSha &&
      state.consecutiveFailures >= this.maxAttempts
    ) {
      // Head moved past the escalation point: someone (presumably a human)
      // pushed. Grant a fresh budget.
      console.log(
        `♻️  [${this.name}] ${this.describe(repo, prNumber)}: head moved past escalation point; retrying CI fixes`,
      );
      state.consecutiveFailures = 0;
      state.escalatedSha = undefined;
      workerState.setCiFixState(repo, prNumber, state);
    }

    if (state.consecutiveFailures >= this.maxAttempts) {
      if (!state.escalatedSha && fresh.length > 0) {
        state.escalatedSha = headSha;
        workerState.setCiFixState(repo, prNumber, state);
        await this.escalateToHuman(repo, prNumber, pending);
      } else if (verbose) {
        console.log(
          `   [${this.name}] ${this.describe(repo, prNumber)}: retry budget exhausted; waiting for human`,
        );
      }
      return "active";
    }

    if (fresh.length === 0) {
      return "active";
    }

    console.log(
      `\n🤖 [${this.name}] CI failure(s) on ${this.describe(repo, prNumber)} @ ${headSha.slice(0, 7)}: ` +
        fresh.map((f) => f.name).join(", "),
    );

    const logs = await this.collectLogs(repo, headSha);
    const feedback: CiFailureFeedback = {
      repository: this.options.feedbackRepository?.(repo) ?? repo,
      prNumber,
      branch: undefined,
      failures: fresh.map((f) => ({
        name: f.name,
        conclusion: f.conclusion,
        detailsUrl: f.detailsUrl,
      })),
      logs,
    };

    const feedbackDir = mkdtempSync(join(tmpdir(), "devintern-ci-fix-"));
    const feedbackPath = join(feedbackDir, "ci-feedback.json");
    writeFileSync(feedbackPath, JSON.stringify(feedback));

    try {
      let result: CiFixResult = false;
      try {
        result = await this.options.fixPr(repo, prNumber, feedbackPath, headSha);
      } catch (error) {
        console.warn(`⚠️  [${this.name}] CI fix invocation failed: ${(error as Error).message}`);
      }
      if (result === "deferred") {
        console.log(
          `⏳ [${this.name}] ${repo}#${prNumber} CI fix deferred before execution; retry budget preserved`,
        );
        return "active";
      }
      if (result === "superseded") {
        // Nothing ran for the current head, so keep the budget and leave the
        // failures unprocessed: the next poll evaluates the new head (failure
        // ids are keyed by head SHA, so new-head failures are fresh anyway).
        console.log(
          `⏭️  [${this.name}] ${this.describe(repo, prNumber)}: head moved since the CI failure on ` +
            `${headSha.slice(0, 7)}; skipping the stale repair`,
        );
        return "active";
      }
      const ok = result;
      state.consecutiveFailures += 1;
      if (ok) {
        for (const failure of fresh) {
          this.options.queue.markProcessed(this.source, failure.externalId);
        }
      } else {
        // The child may have been killed before closing its run. Settle it now
        // so a later restart reap does not count this attempt again.
        try {
          this.options.settleCiFixRun?.(repo, prNumber);
        } catch (error) {
          console.warn(
            `⚠️  [${this.name}] could not settle the failed CI fix run for ${repo}#${prNumber}: ` +
              `${(error as Error).message}`,
          );
        }
      }
      if (!ok && state.consecutiveFailures >= this.maxAttempts && !state.escalatedSha) {
        state.escalatedSha = headSha;
        await this.escalateToHuman(repo, prNumber, pending);
      }
      workerState.setCiFixState(repo, prNumber, state);
      console.log(
        ok
          ? `✅ [${this.name}] ${this.describe(repo, prNumber)} CI fix pushed (attempt ` +
              `${state.consecutiveFailures}/${this.maxAttempts})`
          : `⚠️  [${this.name}] ${this.describe(repo, prNumber)} CI fix attempt did not complete`,
      );
    } finally {
      rmSync(feedbackDir, { recursive: true, force: true });
    }
    return "active";
  }

  /** Poll a single PR; triggers at most one fix attempt per poll. */
  private async pollPr(
    repo: string,
    prNumber: number,
    progress: CiPollProgress,
  ): Promise<PollOutcome> {
    const { workerState, provider, verbose } = this.options;

    // 1. PR state (ETag-cached): unwatch closed/merged PRs, track head SHA.
    const prSource = `${this.namespace}:cipr:${repo}#${prNumber}`;
    const prCursor = workerState.getCursor(prSource);
    const prResult = await provider.fetchChange(repo, prNumber, prCursor?.etag);
    if (prResult.gone) {
      // GitHub also returns 404 when this credential lost repository access.
      // Only a confirmed closed state may remove a PR from the registry.
      return "active";
    }
    let lifecycle: ReturnType<typeof classifyAgentPrState> = "open";
    if (!prResult.notModified) {
      if (prResult.data) {
        lifecycle = classifyAgentPrState(prResult.data.state);
        // Only a confirmed terminal state may remove a PR from the registry:
        // an unusable payload (missing/null/unknown state) must keep polling.
        if (lifecycle === "closed" || lifecycle === "merged") {
          const close = resolveAgentPrMerge(lifecycle, prResult.data);
          console.log(
            `👁️  [${this.name}] ${this.describe(repo, prNumber)} is ` +
              `${close.reason === "merged" ? "merged" : lifecycle}; unwatching`,
          );
          this.markClosed(repo, prNumber, close.reason, close.merge);
          return "removed";
        }
      }
      // Persist the ETag only for a usable payload: an unusable state must be
      // re-fetched unconditionally next tick instead of being replayed as a
      // 304 that carries no state to confirm.
      if (prResult.etag && lifecycle !== null) {
        workerState.setCursor(prSource, prResult.data?.headSha ?? "", prResult.etag);
      }
    }

    const headSha = prResult.notModified ? prCursor?.cursorValue : prResult.data?.headSha;
    if (!headSha) {
      return "active";
    }

    // Fork PRs: Actions usually does not run in the base repository for the
    // fork head. Skip quietly instead of burning requests or commenting.
    const headRepo = prResult.data?.headRepository;
    if (headRepo && headRepo.toLowerCase() !== repo.toLowerCase()) {
      if (verbose) {
        console.log(
          `   [${this.name}] ${this.describe(repo, prNumber)} is a fork PR (${headRepo}); skipping`,
        );
      }
      return "active";
    }

    const { pending, ciChanged, fullyGreen } = await this.collectCiObservations(
      repo,
      prNumber,
      headSha,
      prResult,
    );
    // Every configured stream was fetched: CI polling genuinely exercised the
    // endpoints a credential failure would have hit.
    progress.ciQueried = true;

    // 4. Split failures into fresh vs already-handled. Mark only after a
    // successful invocation so crashes/no-op runs remain retryable.
    const fresh = pending.filter(
      (failure) => !this.options.queue.hasProcessed(this.source, failure.externalId),
    );
    if (pending.length === 0) {
      return fullyGreen && !ciChanged ? "unchanged-green" : "active";
    }

    // An unconfirmed PR state (missing/null/unknown) must not spend the fix
    // retry budget or escalate: the fix run re-fetches the PR and rejects it,
    // so every attempt would fail and eventually record an escalation for a
    // head that was never actually tried. Keep observing and defer the failure
    // until the state is usable again; no failure is marked processed here.
    if (lifecycle !== "open") {
      if (verbose) {
        console.log(
          `   [${this.name}] ${this.describe(repo, prNumber)} state is unconfirmed; ` +
            "deferring CI fix until the next poll",
        );
      }
      return "active";
    }

    return this.handleFreshCiFailures({ repo, prNumber, headSha, fresh, pending });
  }

  /**
   * Green CI supersedes a CI fix deferred by a usage limit: nothing is left
   * for it to fix, so settle it instead of leaving it "waiting to retry".
   */
  private settleDeferredFixes(repo: string, prNumber: number): void {
    try {
      const settled = this.options.workerState.settleDeferredCiFixRuns(repo, prNumber);
      if (settled.length > 0) {
        console.log(
          `   [${this.name}] ${this.describe(repo, prNumber)} CI is green; settled ` +
            `${settled.length} deferred CI fix run(s)`,
        );
      }
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not settle deferred CI fixes for ` +
          `${this.describe(repo, prNumber)}: ${(error as Error).message}`,
      );
    }
  }

  /** Schedule the next observation for CI that is still terminal green. */
  private scheduleGreenPoll(key: string, backoffIndex: number): void {
    const boundedIndex = Math.min(backoffIndex, CI_GREEN_BACKOFF_SECONDS.length - 1);
    const delaySeconds = Math.max(
      this.options.intervalSeconds,
      CI_GREEN_BACKOFF_SECONDS[boundedIndex],
    );
    this.greenPollSchedules.set(key, {
      nextBackoffIndex: Math.min(boundedIndex + 1, CI_GREEN_BACKOFF_SECONDS.length - 1),
      nextPollAt: this.now() + delaySeconds * 1000,
    });
    if (this.options.verbose) {
      console.log(`   [${this.name}] ${key} remains green; next poll in ${delaySeconds}s`);
    }
  }

  private prKey(repo: string, prNumber: number): string {
    return `${repo.toLowerCase()}#${prNumber}`;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Collect an error-focused excerpt from failing provider job logs. */
  private async collectLogs(repo: string, headSha: string): Promise<string | null> {
    const { provider, verbose } = this.options;

    let rawLogs: string | null = null;
    try {
      rawLogs = await provider.fetchFailingJobLogs(repo, headSha);
    } catch (error) {
      if (verbose) {
        console.warn(`   ⚠️  [${this.name}] job log fetch failed: ${(error as Error).message}`);
      }
    }

    const excerpt = truncateCiLogs(rawLogs);
    if (excerpt) {
      return excerpt;
    }

    console.warn(
      `⚠️  [${this.name}] ${this.options.feedbackRepository?.(repo) ?? repo}: could not fetch ${this.options.ciProviderLabel ?? "Actions"} logs; proceeding without them`,
    );
    return null;
  }

  /** Zero the attempt counter because CI went green. */
  private resetRetryBudget(repo: string, prNumber: number, reason: string): void {
    let state: CiFixState;
    try {
      state = this.options.workerState.getCiFixState(repo, prNumber);
    } catch (error) {
      if (!(error instanceof RowParseError)) throw error;
      // A fully green result is an explicit reset point, even if the previous
      // retry count was corrupt. Failed CI must never take this path.
      console.warn(
        `⚠️  [${this.name}] ${this.describe(repo, prNumber)}: repairing malformed CI retry state after CI passed: ${error.message}`,
      );
      this.options.workerState.setCiFixState(repo, prNumber, { consecutiveFailures: 0 });
      return;
    }
    if (state.consecutiveFailures > 0 || state.escalatedSha) {
      console.log(
        `💚 [${this.name}] ${this.describe(repo, prNumber)}: ${reason}; resetting CI fix counter`,
      );
      this.options.workerState.setCiFixState(repo, prNumber, {
        consecutiveFailures: 0,
        escalatedSha: undefined,
      });
    }
  }

  /** Post the give-up comment and freeze further attempts until head moves. */
  private async escalateToHuman(
    repo: string,
    prNumber: number,
    failures: PendingFailure[],
  ): Promise<void> {
    const names = failures.map((f) => `- ${f.name}`).join("\n");
    const body =
      "⚠️ I could not fix the following CI failure(s) automatically after " +
      `${this.maxAttempts} attempt(s):\n\n${names}\n\n` +
      "I have stopped retrying to avoid churn. " +
      (this.options.escalationRecoveryText ??
        "Push a new commit (or mention me) and I will take another look.");
    try {
      await this.options.provider.postComment(repo, prNumber, body);
      console.log(
        `📣 [${this.name}] ${this.describe(repo, prNumber)}: posted escalation comment after ` +
          `${this.maxAttempts} failed attempt(s)`,
      );
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not post escalation comment on ${this.describe(repo, prNumber)}: ` +
          `${(error as Error).message}`,
      );
    }
  }

  private get maxAttempts(): number {
    return this.options.maxAttempts ?? DEFAULT_CI_FIX_MAX_ATTEMPTS;
  }

  private get namespace(): string {
    return this.options.namespace ?? "github";
  }

  private get source(): string {
    return this.namespace === "github" ? SOURCE : `${this.namespace}:ci`;
  }

  private markClosed(
    repo: string,
    prNumber: number,
    reason?: AgentPrCloseReason,
    merge?: AgentPrMergeDetails,
  ): void {
    if (this.options.markClosed) this.options.markClosed(repo, prNumber, reason, merge);
    else this.options.workerState.markAgentPrClosed(repo, prNumber, reason, merge);
  }

  private describe(repo: string, prNumber: number): string {
    return this.options.describeChange?.(repo, prNumber) ?? `${repo}#${prNumber}`;
  }
}
