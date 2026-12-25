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
 * - A repair that made no change and explained why is not repeated for the same
 *   CI result. The failed Actions jobs are re-run once per head commit
 *   instead; a failed re-run is a new result and may be repaired. Without a
 *   re-run (no permission, no Actions run) the PR goes to a person at once.
 * - Consecutive failed autofix attempts per PR are capped (`CI_FIX_MAX_
 *   ATTEMPTS`, default 3). On exhaustion the watcher posts an escalation
 *   comment and stops retrying until the head moves again (a human push) —
 *   or CI passes, which resets the budget outright.
 */

import { AdmissionHoldNotice } from "./admission-hold-notice";
import { startFirstTickInBackground } from "./background-tick";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { WebhookQueue } from "../state/webhook-queue";
import type { CiFixState } from "../state/ci-fix-state";
import type { AgentPrCloseReason, AgentPrMergeDetails, WorkerState } from "../state/worker-state";
import type { Acquirer } from "../../worker";
import { classifyAgentPrState, resolveAgentPrMerge } from "../review/agent-pr-reconciler";
import { parseMaxAttemptsFromEnv } from "./ci-fix-attempts";
import { isGitHubAuthError } from "../code-host/github/github-errors";
import { CiAuthFailureThrottle } from "./ci-auth-failure-throttle";
import { GreenPollBackoff } from "./ci-green-backoff";
import { CiRerun, failedOnRerun } from "./ci-rerun";
import { CiRetryBudget } from "./ci-retry-budget";
import { buildCiFeedback } from "./ci-feedback";
import type { CiFixResult } from "./ci-fix-cli";
import { postCiEscalation } from "./ci-escalation";
import { parseSnapshot } from "./ci-snapshot";

import type {
  CiProvider,
  CiAggregateState,
  CiFailure as PendingFailure,
} from "../code-host/ci-provider";

export { truncateCiLogs } from "./ci-log-excerpt";
export { CI_GREEN_BACKOFF_SECONDS } from "./ci-green-backoff";
export { runCiFixViaCli } from "./ci-fix-cli";
export type { CiFixResult } from "./ci-fix-cli";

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
  /**
   * The cleaned explanation of the latest repair that made no change on this
   * head, for the exhausted-attempt comment.
   */
  readNoChangeExplanation?: (repo: string, prNumber: number, headSha: string) => string | undefined;
  /**
   * Ids of the CI results on this head for which a repair made no change and
   * explained why. They never start another repair.
   */
  readExplainedFailureIds?: (repo: string, prNumber: number, headSha: string) => Set<string>;
  /** Max consecutive failed autofix attempts per PR (default 3). */
  maxAttempts?: number;
  /** Live workspace switch; false suppresses all GitHub polling and fixes. */
  enabled?: () => boolean;
  /** Whether the worker is rejecting new jobs; CI is observed but no repair starts. */
  admissionsBlocked?: () => boolean;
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

type PollOutcome = "active" | "unchanged-green" | "removed";

/** One ETag-cached change fetch from the CI provider. */
type ChangeFetch = Awaited<ReturnType<CiProvider["fetchChange"]>>;

/** The PR state one poll evaluates CI against. */
interface PrObservation {
  prResult: ChangeFetch;
  /** Head SHA to evaluate; undefined when neither the fetch nor the cursor has one. */
  headSha: string | undefined;
  lifecycle: ReturnType<typeof classifyAgentPrState>;
}

/** CI failures observed on one PR head, split into not-yet-handled and all. */
interface FreshCiFailures {
  repo: string;
  prNumber: number;
  headSha: string;
  fresh: PendingFailure[];
  pending: PendingFailure[];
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

/**
 * Watches CI on the agent's own PRs and triggers autofix runs.
 */
export class CiFailureWatcherAcquirer implements Acquirer {
  readonly name = "poll:ci-failures";
  private options: CiFailureWatcherAcquirerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private greenBackoff = new GreenPollBackoff(() => this.now());
  private authFailures = new CiAuthFailureThrottle(this.name, () => this.now());
  private budget: CiRetryBudget;
  private rerun: CiRerun;
  private readonly admissionHold: AdmissionHoldNotice;

  constructor(options: CiFailureWatcherAcquirerOptions) {
    this.options = {
      ...options,
      maxAttempts: options.maxAttempts ?? parseMaxAttemptsFromEnv(DEFAULT_CI_FIX_MAX_ATTEMPTS),
    };
    this.budget = new CiRetryBudget(this.name, options.workerState, (repo, prNumber) =>
      this.describe(repo, prNumber),
    );
    this.rerun = new CiRerun(this.name, options.provider);
    this.admissionHold = new AdmissionHoldNotice(options.admissionsBlocked, {
      held:
        `⏸️  [${this.name}] CI fixes held: the worker is not starting new work ` +
        "(waiting to restart or shutting down); failing PRs are repaired afterwards",
    });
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
    this.greenBackoff.clear();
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
      this.greenBackoff.clear();
      return;
    }
    this.busy = true;

    try {
      // Notice a lifted hold even when nothing fails, so the next one is logged.
      this.admissionHold.blocked();
      this.authFailures.beginTick();
      const watchedPrs =
        this.options.watchedChanges?.() ?? this.options.workerState.listOpenAgentPrs();
      this.forgetUnwatched(watchedPrs);

      const ciSucceededRepos = new Set<string>();
      for (const pr of watchedPrs) {
        await this.pollDuePr(pr.repo, pr.prNumber, ciSucceededRepos);
      }
      this.authFailures.endTick(ciSucceededRepos);
    } finally {
      this.busy = false;
    }
  }

  /** Drop backoff schedules and credential throttles for changes no longer watched. */
  private forgetUnwatched(watchedPrs: Array<{ repo: string; prNumber: number }>): void {
    const watchedKeys = new Set(watchedPrs.map((pr) => this.prKey(pr.repo, pr.prNumber)));
    this.greenBackoff.retain(watchedKeys);
    this.authFailures.forgetUnwatched(new Set(watchedPrs.map((pr) => pr.repo)));
  }

  /**
   * Poll one watched PR unless its green backoff is still running, then update
   * its cadence. Records the repo in `ciSucceededRepos` when every CI stream
   * was fetched.
   */
  private async pollDuePr(
    repo: string,
    prNumber: number,
    ciSucceededRepos: Set<string>,
  ): Promise<void> {
    const key = this.prKey(repo, prNumber);
    const backoffIndex = this.greenBackoff.dueBackoffIndex(key);
    if (backoffIndex === null) {
      return;
    }

    const progress: CiPollProgress = { ciQueried: false };
    try {
      const outcome = await this.pollPr(repo, prNumber, progress);
      if (progress.ciQueried) ciSucceededRepos.add(repo);
      if (outcome === "unchanged-green") {
        this.scheduleGreenPoll(key, backoffIndex);
      } else {
        // Pending, failing, newly changed, and newly observed CI stays on
        // the configured fast cadence. Closed PRs are removed separately.
        this.greenBackoff.reset(key);
      }
    } catch (error) {
      this.greenBackoff.reset(key);
      if (isGitHubAuthError(error)) {
        // A rejected or under-scoped credential fails identically on every
        // request, so re-reporting it per PR per tick floods the log.
        this.authFailures.warn(repo, prNumber, error as Error);
        return;
      }
      console.warn(
        `⚠️  [${this.name}] polling ${repo}#${prNumber} failed: ${(error as Error).message}`,
      );
    }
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
        this.greenBackoff.reset(key);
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
    prResult: ChangeFetch,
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
      this.budget.resetOnGreen(repo, prNumber);
      this.settleDeferredFixes(repo, prNumber);
    }
    return { pending, ciChanged, fullyGreen };
  }

  /**
   * Enforce the retry cap and, when budget remains, gather logs and run one fix
   * attempt. Evaluated on every observation so exhaustion escalates even when
   * the failing run was already handled but produced no new CI run.
   */
  private async handleFreshCiFailures(params: FreshCiFailures): Promise<PollOutcome> {
    const { workerState, verbose } = this.options;
    const { repo, prNumber, headSha, fresh } = params;
    const state = workerState.getCiFixState(repo, prNumber);
    this.budget.renewIfHeadMoved(repo, prNumber, headSha, state);

    if (state.escalatedSha) {
      if (verbose) {
        console.log(
          `   [${this.name}] ${this.describe(repo, prNumber)}: handed to a person; waiting for a new commit`,
        );
      }
      return "active";
    }
    if (fresh.length === 0) {
      // A restart cut the re-run request off, so nobody knows whether it
      // reached the provider. It must not be repeated; hand the PR over.
      if (state.rerunSha && !state.rerunAccepted) {
        await this.escalateToHuman(params, state);
      }
      return "active";
    }

    // Normally marked handled right after the repair; still fresh only when
    // the worker died in between.
    const explained = this.explainedFailures(params);
    if (explained.length > 0) {
      await this.settleNoChange(params, state, explained);
      return "active";
    }

    if (state.consecutiveFailures >= this.maxAttempts) {
      await this.escalateToHuman(params, state);
      return "active";
    }

    // Held failures stay unprocessed, so the first poll after the hold repairs them.
    if (this.admissionHold.holds()) {
      return "active";
    }

    console.log(
      `\n🤖 [${this.name}] CI failure(s) on ${this.describe(repo, prNumber)} @ ${headSha.slice(0, 7)}: ` +
        fresh.map((f) => f.name).join(", "),
    );

    const feedback = await buildCiFeedback(
      {
        label: this.name,
        provider: this.options.provider,
        logsLabel: this.options.ciProviderLabel ?? "Actions",
        verbose,
      },
      {
        repo,
        repository: this.options.feedbackRepository?.(repo) ?? repo,
        prNumber,
        headSha,
        failures: fresh,
        state,
      },
    );
    const feedbackDir = mkdtempSync(join(tmpdir(), "devintern-ci-fix-"));
    const feedbackPath = join(feedbackDir, "ci-feedback.json");
    writeFileSync(feedbackPath, JSON.stringify(feedback));

    try {
      const result = await this.invokeFix(repo, prNumber, feedbackPath, headSha);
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
      await this.recordFixAttempt(params, state, result);
    } finally {
      rmSync(feedbackDir, { recursive: true, force: true });
    }
    return "active";
  }

  /** Run the injected repair; a thrown invocation counts as an incomplete attempt. */
  private async invokeFix(
    repo: string,
    prNumber: number,
    feedbackPath: string,
    headSha: string,
  ): Promise<CiFixResult> {
    try {
      return await this.options.fixPr(repo, prNumber, feedbackPath, headSha);
    } catch (error) {
      console.warn(`⚠️  [${this.name}] CI fix invocation failed: ${(error as Error).message}`);
      return false;
    }
  }

  /**
   * Count a repair that ran against the retry budget: mark its failures handled
   * when it pushed, otherwise settle its run and either follow up on its
   * no-change explanation or escalate once the budget is spent.
   */
  private async recordFixAttempt(
    params: FreshCiFailures,
    state: CiFixState,
    ok: boolean,
  ): Promise<void> {
    const { repo, prNumber, fresh } = params;
    if (!ok) {
      this.settleFailedFixRun(repo, prNumber);
      const explained = this.explainedFailures(params);
      if (explained.length > 0) {
        await this.settleNoChange(params, state, explained);
        return;
      }
    }
    state.consecutiveFailures += 1;
    if (ok) {
      this.markHandled(fresh);
      // The push replaces this head, and must not renew the budget.
      state.rerunSha = undefined;
      state.rerunAccepted = undefined;
    }
    this.options.workerState.setCiFixState(repo, prNumber, state);
    if (!ok && state.consecutiveFailures >= this.maxAttempts) {
      await this.escalateToHuman(params, state);
    }
    console.log(
      ok
        ? `✅ [${this.name}] ${this.describe(repo, prNumber)} CI fix pushed (attempt ` +
            `${state.consecutiveFailures}/${this.maxAttempts})`
        : `⚠️  [${this.name}] ${this.describe(repo, prNumber)} CI fix attempt did not complete`,
    );
  }

  /** Fresh failures a repair already explained without changing anything. */
  private explainedFailures({ repo, prNumber, headSha, fresh }: FreshCiFailures): PendingFailure[] {
    try {
      const ids = this.options.readExplainedFailureIds?.(repo, prNumber, headSha);
      return ids ? fresh.filter((failure) => ids.has(failure.externalId)) : [];
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not read CI fix explanations for ` +
          `${this.describe(repo, prNumber)}: ${(error as Error).message}`,
      );
      return [];
    }
  }

  /** Never start another repair for these CI results. */
  private markHandled(failures: PendingFailure[]): void {
    for (const failure of failures) {
      this.options.queue.markProcessed(this.source, failure.externalId);
    }
  }

  /**
   * The agent concluded that no code change is right: never ask again about
   * the same CI result. Re-run the failed jobs once per head commit, or hand
   * the PR to a person when that is not possible or was already done.
   */
  private async settleNoChange(
    params: FreshCiFailures,
    state: CiFixState,
    explained: PendingFailure[],
  ): Promise<void> {
    const { repo, prNumber, headSha } = params;
    const { workerState } = this.options;
    state.consecutiveFailures += 1;
    if (this.rerun.isPossible(explained, headSha, state)) {
      // Claimed before the request, so a restart cannot send it twice.
      state.rerunSha = headSha;
      state.rerunAccepted = false;
      workerState.setCiFixState(repo, prNumber, state);
      this.markHandled(explained);
      if (await this.rerun.request(repo, this.describe(repo, prNumber), explained)) {
        state.rerunAccepted = true;
        workerState.setCiFixState(repo, prNumber, state);
        return;
      }
    }
    await this.escalateToHuman(params, state);
    this.markHandled(explained);
  }

  /**
   * The child may have been killed before closing its run. Settle it now so a
   * later restart reap does not count this attempt again.
   */
  private settleFailedFixRun(repo: string, prNumber: number): void {
    try {
      this.options.settleCiFixRun?.(repo, prNumber);
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not settle the failed CI fix run for ${repo}#${prNumber}: ` +
          `${(error as Error).message}`,
      );
    }
  }

  /** Poll a single PR; triggers at most one fix attempt per poll. */
  private async pollPr(
    repo: string,
    prNumber: number,
    progress: CiPollProgress,
  ): Promise<PollOutcome> {
    const { verbose } = this.options;

    // 1. PR state (ETag-cached): unwatch closed/merged PRs, track head SHA.
    const observed = await this.observePr(repo, prNumber);
    if (typeof observed === "string") {
      return observed;
    }
    const { prResult, headSha, lifecycle } = observed;
    if (!headSha) {
      return "active";
    }

    // Fork PRs: Actions usually does not run in the base repository for the
    // fork head. Skip quietly instead of burning requests or commenting.
    if (this.isForkPr(repo, prNumber, prResult.data?.headRepository)) {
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
   * Fetch the PR's state (ETag-cached) and resolve the head SHA to evaluate.
   * Returns the poll outcome directly when the PR is unreachable ("active") or
   * confirmed closed/merged ("removed", after unwatching it).
   */
  private async observePr(repo: string, prNumber: number): Promise<PollOutcome | PrObservation> {
    const { workerState, provider } = this.options;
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
    return { prResult, headSha, lifecycle };
  }

  /** True (logged when verbose) when the PR's head lives in another repository. */
  private isForkPr(repo: string, prNumber: number, headRepo: string | undefined | null): boolean {
    if (!headRepo || headRepo.toLowerCase() === repo.toLowerCase()) {
      return false;
    }
    if (this.options.verbose) {
      console.log(
        `   [${this.name}] ${this.describe(repo, prNumber)} is a fork PR (${headRepo}); skipping`,
      );
    }
    return true;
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

  /** Back off the next poll of CI that is still terminal green. */
  private scheduleGreenPoll(key: string, backoffIndex: number): void {
    const delaySeconds = this.greenBackoff.scheduleGreen(
      key,
      backoffIndex,
      this.options.intervalSeconds,
    );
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

  /** Post the give-up comment and freeze further attempts until the head moves. */
  private async escalateToHuman(params: FreshCiFailures, state: CiFixState): Promise<void> {
    const { repo, prNumber, headSha, pending } = params;
    state.escalatedSha = headSha;
    this.options.workerState.setCiFixState(repo, prNumber, state);
    await postCiEscalation({
      source: this.name,
      change: this.describe(repo, prNumber),
      failureNames: pending.map((f) => f.name),
      attempts: Math.min(state.consecutiveFailures, this.maxAttempts),
      failedOnRerun: pending.some((f) => failedOnRerun(f, headSha, state)),
      recoveryText: this.options.escalationRecoveryText,
      readExplanation: () => this.options.readNoChangeExplanation?.(repo, prNumber, headSha),
      postComment: (body) => this.options.provider.postComment(repo, prNumber, body),
    });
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
