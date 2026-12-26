/**
 * Auto-merge watcher acquirer (worker Mode 1, Tier 1): merge the agent's own
 * PRs once they are green and pass the workspace's auto-merge policy.
 *
 * Each tick, for every open PR in the `agent_prs` registry, a cheap in-process
 * precheck (one ETag-cached PR GET) looks for PRs that are open, not drafts,
 * not forks, reported mergeable with passing checks (`clean`/`has_hooks`),
 * and whose head has been stable for the quiet period. Only those spawn
 * `devintern auto-merge <pr-url> --expected-head <sha>`, which runs the real
 * gates (reviews, path policy, optional agent review) and merges.
 *
 * Decisions are per head SHA and policy: a merge or a rejection is recorded
 * in `processed_events`, so the agent review runs at most once per head and
 * a rejected PR is only re-evaluated after new commits or a policy change
 * (for example widening the safe paths or enabling the review). `waiting`
 * outcomes back off without consuming attempts; failures retry up to a cap.
 *
 * A decision the agent review produced is also recorded per PR and policy.
 * Unless `recheckOnPush` (`[workspace].auto_merge_recheck_on_push`, default
 * off) is on, later commits (updates, conflict resolutions) are then not
 * reviewed again; only a policy change re-checks the PR. Decisions that cost
 * no agent run (deny paths, size limits, review disabled) are per head only,
 * so a later commit is checked again for free. Exhausting the failure cap is
 * not a decision either: it gives up on that head only.
 *
 * Each evaluation is recorded as a run while it executes, so the dashboard
 * shows it live. Evaluations that end in "not ready yet" (waiting, skipped)
 * are discarded afterwards; decisions stay in the run list. A wait on the
 * head commit's CI checks (no passing check, pending, failing) is kept as
 * `escalated` the first time each reason is seen for a head, because the
 * PR is labeled for a human and the dashboard should say why; repeats of
 * the same wait are discarded so a repo without CI does not fill the list,
 * and are not re-posted to the PR (the comment and label are already there).
 *
 * Agent usage limits never drop a PR: the evaluation is `deferred` with the
 * quota's reset time, kept in the run list as **Deferred**, and the PR is
 * not touched again until then, so no check is relaunched into the limit.
 * The PR is reviewed on the first pass after the quota returns.
 *
 * Team PRs (opt-in, `auto_merge_team_prs = true` per workspace repo): for
 * each opted-in repo the watcher also lists open PRs (ETag-conditional) and
 * evaluates open, non-draft, same-repo PRs whose author is on the repo's
 * team (`author_association` OWNER/MEMBER/COLLABORATOR/MAINTAIN, the same
 * gate team-PR base sync uses), re-checked on the fresh per-PR payload. They
 * go through exactly the same gates and policy as the agent's own PRs.
 */

import { AdmissionHoldNotice } from "./admission-hold-notice";
import { startFirstTickInBackground } from "./background-tick";
import {
  deferredUntil,
  evaluableState,
  failureBackoffMs,
  headConditions,
  recordCiWait,
  recordNonCiHold,
  retryBackoff,
  trackHead,
  waitingBackoffMs,
  waitStillHolds,
} from "./auto-merge-tracking";
import type { AutoMergePolledPr, HeadConditions, PrTracking } from "./auto-merge-tracking";
import { AutoMergeRunRecorder } from "./auto-merge-run-recorder";
import type { AutoMergeRunRecording } from "./auto-merge-run-recorder";
import { TeamPrDiscovery } from "./auto-merge-team-prs";
import type { TeamPrSource } from "./auto-merge-team-prs";
import { isTeamAuthor } from "./team-pr-sweep";
import type { Acquirer } from "../../worker";
import type { AutoMergeResult } from "../review/auto-merge";
import type { ConditionalResult } from "../review/agent-pr-reconciler";
import { classifyAgentPrState } from "../review/agent-pr-reconciler";
import { describeGitHubAuthFailure, isGitHubAuthError } from "../code-host/github/github-errors";
import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";

export type { AutoMergePolledPr } from "./auto-merge-tracking";

export interface AutoMergeWatcherOptions extends AutoMergeRunRecording, TeamPrSource {
  intervalSeconds: number;
  workerState: WorkerState;
  queue: WebhookQueue;
  /** Live `[workspace].auto_merge` switch. */
  enabled: () => boolean;
  fetchPr(
    repo: string,
    prNumber: number,
    etag?: string,
  ): Promise<ConditionalResult<AutoMergePolledPr>>;
  /**
   * Run the full gates and merge (the `devintern auto-merge` subprocess).
   * `lastAttempt` marks the head's final allowed attempt, so a failure is
   * stated on the PR instead of ending silently.
   */
  mergePr(
    repo: string,
    prNumber: number,
    expectedHeadSha: string,
    options: {
      lastAttempt: boolean;
      /** Called once the check is admitted and starts (after any wait for a slot). */
      onStart?: () => void;
      /** The run row opened for this check; its review transcript is attributed to it. */
      runId?: number;
      /** The CI wait this head's PR already shows; the same wait is not re-posted. */
      ciWaitPosted?: string;
      /**
       * A teammate's PR: it merges only once the base branch's required
       * reviews are met, even if the credential could bypass them.
       */
      team?: boolean;
    },
  ): Promise<AutoMergeResult>;
  /**
   * Fingerprint of the effective policy for a repo. Part of the decision
   * key, so a policy change re-evaluates PRs decided under the old one.
   */
  policyFingerprint?: (repo: string) => string;
  /**
   * Live `[workspace].auto_merge_recheck_on_push` switch. When it returns
   * false, a PR the agent review already decided is not checked again after
   * new commits. Unset re-checks every head (the workspace default is false).
   */
  recheckOnPush?: () => boolean;
  /**
   * Whether `baseRef` is a branch some tracked task's PR is stacked on (the
   * stacked-PR maintainer's links), beyond the agent PR branches the registry
   * already knows. A PR targeting one is never merged.
   */
  isStackedBase?: (repo: string, baseRef: string) => boolean;
  /** Seconds a head SHA must stay unchanged before evaluation (default 300). */
  quietSeconds?: number;
  /** Whether the worker is rejecting new jobs; no PR is checked meanwhile. */
  admissionsBlocked?: () => boolean;
  /** Repositories to leave unchecked for now (they need a paid license). */
  isRepoHeld?: (repo: string) => boolean;
  /** Failed evaluations per head SHA before giving up (default 3). */
  maxAttempts?: number;
  now?: () => number;
  verbose?: boolean;
}

/** Dedupe source for per-head auto-merge decisions. */
export const AUTO_MERGE_SOURCE = "github:auto-merge";

export const DEFAULT_AUTO_MERGE_QUIET_SECONDS = 300;
export const DEFAULT_AUTO_MERGE_MAX_ATTEMPTS = 3;

/** Run step while the check waits for the repository's slot. */
export const AUTO_MERGE_WAITING_STEP = "waiting-for-slot";
/** Run step once the check is admitted and evaluating the PR. */
export const AUTO_MERGE_CHECK_STEP = "auto-merge";

/**
 * Why a teammate's PR must not be auto-merged because of its base, or `null`.
 *
 * Teammates often target release branches or each other's feature branches;
 * only a PR into the repository's default branch is merged. Fails closed when
 * the payload lacks the base or default branch.
 */
function teamBaseReason(pr: AutoMergePolledPr): string | null {
  const baseRef = pr.base?.ref;
  const defaultBranch = pr.base?.repo?.default_branch;
  if (typeof baseRef === "string" && baseRef !== "" && baseRef === defaultBranch) return null;
  return (
    `teammates' PRs are auto-merged only into the default branch; its base is ` +
    `${baseRef || "unknown"}${defaultBranch ? `, not ${defaultBranch}` : ""}`
  );
}

/**
 * Not a draft, not a fork, and (for a teammate's PR) still team-authored on
 * the fresh payload: the open-PR list entry can be stale.
 */
function eligiblePr(repo: string, pr: AutoMergePolledPr, team: boolean): boolean {
  if (pr.draft) return false;
  if (team && !isTeamAuthor(pr.author_association)) return false;
  const headRepo = pr.head?.repo?.full_name;
  return !headRepo || headRepo.toLowerCase() === repo.toLowerCase();
}

/** Durable key of one auto-merge decision. */
export function autoMergeDecisionKey(
  repo: string,
  prNumber: number,
  headSha: string,
  policyFingerprint?: string,
): string {
  const base = `${repo.toLowerCase()}#${prNumber}@${headSha}`;
  return policyFingerprint ? `${base}:${policyFingerprint}` : base;
}

/**
 * Durable key of a PR-level decision made by the agent review: with
 * `auto_merge_recheck_on_push = false`, later heads of the PR are skipped.
 */
export function autoMergePrDecisionKey(
  repo: string,
  prNumber: number,
  policyFingerprint?: string,
): string {
  const base = `${repo.toLowerCase()}#${prNumber}:reviewed`;
  return policyFingerprint ? `${base}:${policyFingerprint}` : base;
}

/** Dashboard view of the watcher. */
export interface AutoMergeWatcherStatus {
  intervalSeconds: number;
  /** Next scheduled pass (ms epoch); absent before the timer started. */
  nextTickAt?: number;
  /** A pass is running right now. */
  running: boolean;
}

/** Durable keys a decision is recorded under: this head, and the PR as a whole. */
type DecisionKeys = [head: string, pr: string];

/** One PR the watcher considers this pass. */
interface WatchedPr {
  repo: string;
  prNumber: number;
  /** A teammate's PR (`auto_merge_team_prs`), not one the agent opened. */
  team: boolean;
}

/** Result of a dashboard "Run now". */
export type AutoMergeRunNowOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Watches the agent's open PRs and merges the safe ones.
 */
export class AutoMergeWatcherAcquirer implements Acquirer {
  readonly name = "poll:auto-merge";
  private options: AutoMergeWatcherOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private tracking = new Map<string, PrTracking>();
  private authWarnedAt = new Map<string, number>();
  private nextTickAt: number | undefined;
  /** "Run now" arrived during a pass: run another one right after it. */
  private rerunRequested = false;
  /** The current/next pass ignores the quiet period and retry backoff. */
  private forceNextPass = false;
  /** Stacked-base skips already logged, per `repo#pr@head:base`. */
  private readonly stackSkipsLogged = new Set<string>();
  private readonly teamPrs: TeamPrDiscovery;
  private readonly runs: AutoMergeRunRecorder;
  private readonly admissionHold: AdmissionHoldNotice;

  constructor(options: AutoMergeWatcherOptions) {
    this.options = options;
    this.teamPrs = new TeamPrDiscovery(this.name, options, (repo, error) =>
      this.warnAuthFailure(repo, error),
    );
    this.runs = new AutoMergeRunRecorder(options);
    this.admissionHold = new AdmissionHoldNotice(options.admissionsBlocked, {
      held:
        `⏸️  [${this.name}] auto-merge checks held: the worker is not starting new work ` +
        "(waiting to restart or shutting down); open PRs are checked afterwards",
    });
  }

  async start(): Promise<void> {
    if (this.options.enabled()) {
      console.log(
        `🔀 Auto-merge enabled; poll interval ${this.options.intervalSeconds}s ` +
          `(watching ${this.options.workerState.listOpenAgentPrs().length} open PR(s))`,
      );
    }
    // Arm the interval first, then run the first pass in the background: the
    // busy guard turns an interval fire during it into a no-op, and a long
    // first pass must not hold later acquirers (see background-tick.ts).
    this.startTimer();
    startFirstTickInBackground(this.name, () => this.tick());
  }

  private startTimer(): void {
    const ms = this.options.intervalSeconds * 1000;
    this.nextTickAt = this.now() + ms;
    this.timer = setInterval(() => {
      this.nextTickAt = this.now() + ms;
      void this.tick();
    }, ms);
  }

  /** Dashboard status; null while auto-merge is disabled. */
  status(): AutoMergeWatcherStatus | null {
    if (!this.options.enabled()) return null;
    return {
      intervalSeconds: this.options.intervalSeconds,
      ...(this.nextTickAt !== undefined ? { nextTickAt: this.nextTickAt } : {}),
      running: this.busy,
    };
  }

  /**
   * Dashboard "Run now": check every watched PR immediately, skipping the
   * quiet period and retry backoff. GitHub's readiness checks and per-head
   * decisions still apply, so a decided PR is not re-evaluated. Requested
   * while the worker admits no new jobs, it applies to the first pass after.
   */
  runNow(): AutoMergeRunNowOutcome {
    if (!this.options.enabled()) {
      return { ok: false, reason: "auto-merge is disabled ([workspace].auto_merge = false)" };
    }
    this.forceNextPass = true;
    if (this.busy) {
      this.rerunRequested = true;
    } else {
      void this.tick();
    }
    return { ok: true };
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Apply a live workspace poll-interval change. */
  updateInterval(seconds: number): void {
    this.options.intervalSeconds = seconds;
    if (!this.timer) return;
    clearInterval(this.timer);
    this.startTimer();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * One pass over all watched PRs; skipped while a pass is running or the
   * worker admits no new jobs (a pending "Run now" is kept for the next pass).
   */
  async tick(): Promise<void> {
    if (this.busy || !this.options.enabled() || this.admissionHold.holds()) return;
    this.busy = true;
    const force = this.forceNextPass;
    this.forceNextPass = false;
    try {
      const watched: WatchedPr[] = this.options.workerState
        .listOpenAgentPrs()
        .map((pr) => ({ repo: pr.repo, prNumber: pr.prNumber, team: false }));
      const ownKeys = new Set(watched.map((pr) => `${pr.repo.toLowerCase()}#${pr.prNumber}`));
      const teamPrs = await this.teamPrs.discover(ownKeys);
      watched.push(...teamPrs.map((pr) => ({ ...pr, team: true })));
      const keys = new Set(watched.map((pr) => `${pr.repo.toLowerCase()}#${pr.prNumber}`));
      for (const key of this.tracking.keys()) {
        if (!keys.has(key)) this.tracking.delete(key);
      }
      for (const pr of watched) {
        // A live disable takes effect between PRs, not only between ticks.
        if (!this.options.enabled()) break;
        if (this.admissionHold.holds()) {
          // The hold began mid-pass: the unchecked PRs keep their "Run now".
          this.forceNextPass ||= force;
          break;
        }
        if (this.options.isRepoHeld?.(pr.repo)) continue;
        try {
          await this.pollPr(pr, force);
        } catch (error) {
          if (isGitHubAuthError(error)) {
            this.warnAuthFailure(pr.repo, error as Error);
            continue;
          }
          console.warn(
            `⚠️  [${this.name}] ${pr.repo}#${pr.prNumber} failed: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.busy = false;
    }
    if (this.rerunRequested) {
      this.rerunRequested = false;
      await this.tick();
    }
  }

  private warnAuthFailure(repo: string, error: Error): void {
    const key = repo.toLowerCase();
    const now = this.now();
    const last = this.authWarnedAt.get(key);
    if (last !== undefined && now - last < 60 * 60_000) return;
    this.authWarnedAt.set(key, now);
    console.warn(
      `⚠️  [${this.name}] GitHub rejected the credential for ${repo}: ${error.message} ` +
        describeGitHubAuthFailure(error, "reviews"),
    );
  }

  private async pollPr(target: WatchedPr, force: boolean): Promise<void> {
    const { repo, prNumber, team } = target;
    const key = `${repo.toLowerCase()}#${prNumber}`;
    const now = this.now();
    const previous = this.tracking.get(key);
    const backoff = retryBackoff(previous, force, now);
    if (backoff === "hold") return;

    const fetched = await this.options.fetchPr(repo, prNumber, previous?.etag);
    if (fetched.gone) return;
    const pr = fetched.notModified ? previous?.cached : fetched.data;
    if (!pr?.head?.sha) return;
    if (classifyAgentPrState(pr.state) !== "open") return;

    const state = trackHead(previous, pr.head.sha, pr, fetched, now);
    this.tracking.set(key, state);
    const conditions = headConditions(pr, this.options.policyFingerprint?.(repo));
    if (waitStillHolds(backoff, previous, state, conditions)) return;

    if (!eligiblePr(repo, pr, team)) return;
    if (this.skipStacked(repo, prNumber, pr, team)) return;
    if (!evaluableState(state, conditions.mergeableState, force, now)) return;
    if (!force && now - state.headSeenAt < this.quietMs()) return;
    const decisionKeys = this.undecidedKeys(
      repo,
      prNumber,
      state.headSha,
      conditions.policyFingerprint,
    );
    if (!decisionKeys) return;

    await this.evaluate(target, state, decisionKeys, conditions);
  }

  /** How long a head must stay unchanged before it is evaluated. */
  private quietMs(): number {
    return (this.options.quietSeconds ?? DEFAULT_AUTO_MERGE_QUIET_SECONDS) * 1000;
  }

  private maxAttempts(): number {
    return this.options.maxAttempts ?? DEFAULT_AUTO_MERGE_MAX_ATTEMPTS;
  }

  /**
   * Decision keys (per head, per PR) for a head that still needs a check, or
   * `null` when this head, or (without `recheckOnPush`) this PR's agent
   * review, was already decided under the current policy.
   */
  private undecidedKeys(
    repo: string,
    prNumber: number,
    headSha: string,
    policyFingerprint: string | undefined,
  ): DecisionKeys | null {
    const headKey = autoMergeDecisionKey(repo, prNumber, headSha, policyFingerprint);
    const prKey = autoMergePrDecisionKey(repo, prNumber, policyFingerprint);
    const { queue } = this.options;
    if (queue.hasProcessed(AUTO_MERGE_SOURCE, headKey)) return null;
    const recheckOnPush = this.options.recheckOnPush?.() ?? true;
    if (!recheckOnPush && queue.hasProcessed(AUTO_MERGE_SOURCE, prKey)) return null;
    return [headKey, prKey];
  }

  /** Whether a stacked (or, for a team PR, non-default-base) PR must be skipped; logs the reason once per head and base. */
  private skipStacked(
    repo: string,
    prNumber: number,
    pr: AutoMergePolledPr,
    team: boolean,
  ): boolean {
    const reason = team ? teamBaseReason(pr) : this.stackedBaseReason(repo, pr);
    if (!reason) return false;
    const skipKey = `${repo.toLowerCase()}#${prNumber}@${pr.head?.sha ?? ""}:${pr.base?.ref ?? ""}`;
    if (!this.stackSkipsLogged.has(skipKey)) {
      this.stackSkipsLogged.add(skipKey);
      console.log(`ℹ️  [${this.name}] ${repo}#${prNumber} skipped: ${reason}`);
    }
    return true;
  }

  /**
   * Why a PR must not be auto-merged because it is stacked, or `null`.
   *
   * Merging a PR whose base is another agent PR's branch lands it in that
   * branch, not the default branch. Such a PR is considered only once it
   * targets the default branch (the stacked-PR maintainer retargets it after
   * its base merges).
   */
  private stackedBaseReason(repo: string, pr: AutoMergePolledPr): string | null {
    const baseRef = pr.base?.ref;
    if (typeof baseRef !== "string" || baseRef === "") return null;
    const defaultBranch = pr.base?.repo?.default_branch;
    if (typeof defaultBranch === "string" && defaultBranch === baseRef) return null;
    const agentBranch = this.options.workerState.isAgentPrBranch(repo, baseRef);
    if (!agentBranch && !this.options.isStackedBase?.(repo, baseRef)) return null;
    return (
      `its base ${baseRef} is ${agentBranch ? "another agent PR's branch" : "a stacked base"}, ` +
      "not the default branch; it is considered once its base merges and it is retargeted"
    );
  }

  /** Run the full check on a due head, then record what it decided. */
  private async evaluate(
    target: WatchedPr,
    state: PrTracking,
    decisionKeys: DecisionKeys,
    conditions: HeadConditions,
  ): Promise<void> {
    const runId = this.runs.begin(target.repo, target.prNumber);
    // The run row exists before the check is admitted: until the supervisor
    // grants the repo's slot it is waiting, not evaluating.
    this.runs.step(runId, AUTO_MERGE_WAITING_STEP);
    const result = await this.runCheck(target, state, runId);
    const repeatedCiWait = recordCiWait(state, result);
    this.applyOutcome(target, state, decisionKeys, conditions, result);
    if (result.outcome !== "waiting" || this.options.verbose) {
      console.log(
        `${outcomeIcon(result.outcome)} [${this.name}] ${target.repo}#${target.prNumber} ` +
          `${result.outcome}: ${result.message}`,
      );
    }
    this.runs.end(runId, result, repeatedCiWait);
  }

  /** Run the gates (and merge) for one head; a thrown error becomes an outcome. */
  private async runCheck(
    { repo, prNumber, team }: WatchedPr,
    state: PrTracking,
    runId: number | null,
  ): Promise<AutoMergeResult> {
    try {
      return await this.options.mergePr(repo, prNumber, state.headSha, {
        lastAttempt: state.failures + 1 >= this.maxAttempts(),
        onStart: () => this.runs.step(runId, AUTO_MERGE_CHECK_STEP),
        ...(runId !== null ? { runId } : {}),
        ...(state.ciWaitRecorded !== undefined ? { ciWaitPosted: state.ciWaitRecorded } : {}),
        ...(team ? { team: true } : {}),
      });
    } catch (error) {
      // A full disk says nothing about the PR: retry it later instead of
      // spending its attempts.
      const outOfSpace = (error as NodeJS.ErrnoException).code === "ENOSPC";
      return {
        outcome: outOfSpace ? "deferred" : "failed",
        message: (error as Error).message,
        reviewed: false,
      };
    }
  }

  /** Record a decision durably, or schedule when this head is due again. */
  private applyOutcome(
    { repo, prNumber, team }: WatchedPr,
    state: PrTracking,
    [headKey, prKey]: DecisionKeys,
    conditions: HeadConditions,
    result: AutoMergeResult,
  ): void {
    const finishedAt = this.now();
    recordNonCiHold(state, result, conditions.mergeableState, finishedAt);
    // The PR key is recorded only when the agent review ran (that is what
    // skipping later heads saves), and whatever `recheckOnPush` is, so
    // turning it off later also skips PRs reviewed while it was on.
    const markDecided = () => {
      this.options.queue.markProcessed(AUTO_MERGE_SOURCE, headKey);
      if (result.reviewed) this.options.queue.markProcessed(AUTO_MERGE_SOURCE, prKey);
    };

    if (result.outcome !== "waiting") {
      state.staticCiWaitState = undefined;
      state.approvalWaits = undefined;
    }
    switch (result.outcome) {
      case "merged":
        // Record the agent's own merge now instead of waiting for the next
        // state poll, so the dashboard's merged list reflects it immediately.
        if (!team) {
          this.options.workerState.markAgentPrClosed(repo, prNumber, "merged", {
            mergedAt: finishedAt,
            changedLines: result.changedLines,
          });
        }
        markDecided();
        break;
      case "would-merge":
      case "rejected":
      case "skipped":
        markDecided();
        break;
      case "waiting":
        state.nextAttemptAt = finishedAt + waitingBackoffMs(state, result, conditions);
        break;
      case "deferred":
        // Not an attempt: evaluate this head again after the quota's reset.
        state.nextAttemptAt = deferredUntil(result, finishedAt);
        break;
      case "failed":
        state.failures += 1;
        if (state.failures >= this.maxAttempts()) {
          console.warn(
            `⛔ [${this.name}] ${repo}#${prNumber} auto-merge failed ${state.failures} time(s); ` +
              "giving up until new commits land",
          );
          // A failure is not a decision: only this head is given up on, so a
          // later commit can still get one real review.
          this.options.queue.markProcessed(AUTO_MERGE_SOURCE, headKey);
        } else {
          state.nextAttemptAt = finishedAt + failureBackoffMs(state.failures);
        }
        break;
    }
  }
}

/** Log icon of an evaluation's outcome. */
function outcomeIcon(outcome: AutoMergeResult["outcome"]): string {
  switch (outcome) {
    case "merged":
      return "🔀";
    case "rejected":
      return "🛑";
    case "failed":
      return "⚠️ ";
    default:
      return "ℹ️ ";
  }
}
