/**
 * Review polling acquirer (worker Mode 1, Tier 1): watch the agent's own PRs.
 *
 * Each tick, for every open PR in the `agent_prs` registry:
 * 1. The reconciler conditionally GETs the PR itself — closed/merged
 *    PRs leave the watch list (and the dashboard's open count); 304s
 *    (rate-limit-free) reuse cached metadata for base-sync checks.
 * 2. Conditional GET on the review list — a new `changes_requested` review
 *    by a human is implicitly addressed to the agent (its own PR), no
 *    @mention required.
 * 3. `since`-windowed GET on inline review comments — new human comments
 *    count as feedback too.
 * 4. When anything actionable is new, run `devintern address-review` for
 *    the PR (once per tick per PR), which fetches unaddressed comments,
 *    runs the agent, pushes, and replies.
 *
 * Base sync eligibility comes from GitHub's own `mergeable_state` ("dirty"
 * or "behind"), not from ancestry checks against the API-reported base
 * SHA — that field can lag the real branch tip for days and would both
 * skip eligible PRs forever and loop ineligible ones.
 *
 * Review/comment ids dedupe via `processed_events`, so webhook redeliveries
 * or window overlap never double-run. ETags and comment cursors persist per
 * PR in `cursors`.
 *
 * Team-PR base sync (opt-in, `sync_team_prs = true` per workspace repo): for
 * each opted-in repo the tick also lists open PRs (ETag-conditional) and runs
 * base sync — never review-feedback addressing — on teammates' open,
 * non-draft, same-repo PRs whose `author_association` marks a team member
 * (see {@link isTeamAuthor}). Those PRs flow through the same
 * `maybeSyncBase` → `refetchForBaseSync` → `executeBaseSync` path in
 * `./base-sync` as the agent's own, so mode, schedule window, quiet period,
 * retry backoff, and defer caps apply unchanged. The agent's own PRs are skipped in the sweep.
 */

import { startFirstTickInBackground } from "./background-tick";
import { captureError } from "@devintern/utils";

import {
  agentPrKey,
  agentPrStateCursorSource,
  applyAgentPrFetch,
  classifyAgentPrState,
  backfillAgentPrCloseReasons,
  isAllowedRepo,
  reconcileOpenAgentPrs,
} from "../review/agent-pr-reconciler";
import type { ConditionalResult, PolledPr } from "../review/agent-pr-reconciler";
import {
  describeGitHubAuthFailure,
  isGitHubAuthError,
  isGitHubTransientError,
} from "../code-host/github/github-errors";
import type { CronOrIntervalSchedule } from "../automation/config";
import type { RunStore } from "../state/run-recorder";
import type { TaskExecutionResult } from "./task-polling";
import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";
import type { ConflictResolutionMode } from "../workspace/config";
import type { Acquirer } from "../../worker";
import { TeamPrSweeper } from "./team-pr-sweep";
import type { PolledPrListItem, TeamPrSweepHost } from "./team-pr-sweep";
import { BaseSyncScheduler } from "./base-sync";
import type { ResolveConflicts } from "./base-sync";
import { ConflictWindowController } from "./conflict-window-controller";
import type { ConflictWindowStatus, ConflictWindowTriggerOutcome } from "./conflict-window";
import { AuthorGate, isBotLogin } from "../review/author-gate";
import { isBotAuthored } from "../review/mention-trigger";

// The PR-state protocol types live with the reconciler, which shares them;
// re-exported so poller consumers keep their existing import paths.
export type { ConditionalResult, PolledPr };
export {
  isTeamAuthor,
  OPEN_PR_LIST_PAGE_SIZE,
  TEAM_AUTHOR_ASSOCIATIONS,
  teamPrListCursorSource,
  teamPrStateCursorSource,
} from "./team-pr-sweep";
export type { PolledPrListItem } from "./team-pr-sweep";
// Resolver/feedback subprocess helpers live in ./review-cli; re-exported so
// existing importers keep their paths.
export {
  DEFAULT_RESOLVE_TIMEOUT_MS,
  runAddressReviewUrlViaCli,
  runAddressReviewViaCli,
  runResolveConflictsUrlViaCli,
  runResolveConflictsViaCli,
  serializePrRun,
} from "./review-cli";
export type { AutomaticResolveResult } from "./review-cli";
export type { ConflictWindowStatus, ConflictWindowTriggerOutcome };
// Base-sync policy lives in ./base-sync; re-exported for existing importers.
export { baseSyncFailure, baseSyncRetryBackoffMs, baseSyncReviveCooldownMs } from "./base-sync";

export interface PolledReview {
  id: number;
  state: string;
  user: { login: string; type: string };
}

export interface PolledComment {
  id: number;
  body?: string | null;
  user: { login: string; type: string };
  created_at: string;
}

/** GitHub access used by the poller (injected for tests). */
export interface ReviewPollingGitHub {
  fetchPr(repo: string, prNumber: number, etag?: string): Promise<ConditionalResult<PolledPr>>;
  fetchReviews(
    repo: string,
    prNumber: number,
    etag?: string,
  ): Promise<ConditionalResult<PolledReview[]>>;
  fetchReviewCommentsSince(
    repo: string,
    prNumber: number,
    sinceIso: string,
  ): Promise<PolledComment[]>;
  /**
   * Whether `login` has write, maintain, or admin permission on the repo.
   * Must throw on API failure (never report an error as a denial or a grant):
   * the poller fails closed and re-evaluates the trigger on the next cycle.
   */
  userHasPushAccess(repo: string, login: string): Promise<boolean>;
  /**
   * List a repo's open PRs (team-PR base sync discovery). Optional: without
   * it, `sync_team_prs` repos fall back to own-PR-only base sync.
   */
  listOpenPullRequests?(
    repo: string,
    etag?: string,
  ): Promise<ConditionalResult<PolledPrListItem[]>>;
  /**
   * Current tip SHA of a branch, or null when it cannot be read. A PR's
   * `base.sha` lags the base branch until the PR itself changes, so this is
   * how an exhausted base sync notices the base moved. Optional: without it,
   * an exhausted base sync waits for a new head or a new PR-reported base.
   */
  fetchBranchHeadSha?(repo: string, branch: string): Promise<string | null>;
}

/**
 * Endpoint group a polling pass can fail on. Recovery is tracked per stage so
 * a successful metadata-only PR fetch cannot clear a reviews/comments throttle
 * that was never re-tested.
 */
type PollStage = "pr-state" | "reviews" | "comments" | "write" | "open-prs";

/** Human label for a stage, used in credential warnings. */
const POLL_STAGE_LABELS: Record<PollStage, string> = {
  "pr-state": "reading PR state",
  reviews: "reading reviews",
  comments: "reading review comments",
  write: "posting a review comment",
  "open-prs": "listing open PRs",
};

interface AuthFailureEntry {
  repo: string;
  stage: PollStage;
  lastWarnAt: number | null;
  active: boolean;
}

/** Stage progress for one PR pass; mutated by {@link ReviewPollingAcquirer.pollPr}. */
interface PollProgress {
  /** Stages whose requests completed during this pass. */
  completed: Set<PollStage>;
  /** Stage whose request is currently in flight. */
  current?: PollStage;
}

export interface ReviewPollingAcquirerOptions {
  intervalSeconds: number;
  /**
   * Whether feedback acquisition should run for `repo` (state/base
   * reconciliation always runs).
   */
  shouldPollFeedback?: (repo: string) => boolean;
  /** Repositories to leave unpolled for now (they need a paid license). */
  isRepoHeld?: (repo: string) => boolean;
  /** Safety sweep cadence while relay is healthy. Defaults to 30 minutes. */
  feedbackFallbackIntervalSeconds?: number;
  workerState: WorkerState;
  queue: WebhookQueue;
  github: ReviewPollingGitHub;
  /** Handle feedback on one PR; returns success (injected for tests). */
  addressPr: (repo: string, prNumber: number) => Promise<TaskExecutionResult>;
  /**
   * Resolve merge conflicts on one of the agent's own PRs (injected for
   * tests). Omit to disable automatic conflict resolution.
   */
  resolveConflicts?: ResolveConflicts;
  /** See {@link BaseSyncScheduler}: PR heads that want their base merged in. */
  baseMergeRequested?: (repo: string, prNumber: number, headSha: string) => boolean;
  /** Stable-head window before execution (default 30 seconds). */
  quietPeriodSeconds?: number;
  /**
   * Most base syncs this poller keeps running at once (default 1). Each sync
   * runs in the background so one long conflict resolution does not hold up
   * the rest of the tick; the fleet passes `[workspace.execution].max_concurrency`
   * and the supervisor applies the per-repo limit. A factory picks up reloads.
   */
  maxConcurrentBaseSyncs?: number | (() => number);
  /** Whether the worker is not starting new jobs; no base sync starts meanwhile. */
  admissionsBlocked?: () => boolean;
  /** Best-effort automatic-attempt run recorder. */
  runStore?: Pick<RunStore, "createRun" | "finishRun">;
  /**
   * Harness a conflict-resolution job is pinned to, when the workspace names
   * one. A getter keeps a live reload of the pin reflected in run records;
   * without a pin the run records the failover entry that will run it.
   */
  harness?: string | ((repo: string) => string | undefined);
  now?: () => number;
  /**
   * Repo slugs (`owner/repo`) this worker manages. Open registry rows for
   * any other repo (e.g. left behind after a rename/transfer) are
   * auto-unwatched at startup and skipped on every tick. Omit to watch the
   * whole registry (previous behavior). May be a factory so live config
   * reloads (repos added to `workspace.toml`) apply on later ticks.
   */
  allowedRepos?: string[] | (() => string[]);
  verbose?: boolean;
  /**
   * Schedule gating automatic conflict resolution (workspace scheduled
   * mode, `[workspace].conflict_resolution = "scheduled"`). When set,
   * conflicting PRs are still detected and queued on every tick, but the
   * agent is invoked only inside the scheduled window. Omit for `auto`
   * mode: resolve as soon as a conflict is detected (default).
   */
  conflictSchedule?: CronOrIntervalSchedule;
  /**
   * Workspace conflict-resolution mode (`[workspace].conflict_resolution`),
   * surfaced in the startup log. `"disabled"` means the caller omits
   * `resolveConflicts`, so base-sync detection never runs and conflicts
   * stay for manual resolution. Defaults to `"scheduled"` when
   * `conflictSchedule` is set, else `"auto"`.
   */
  conflictResolution?: ConflictResolutionMode;
  /**
   * How long a scheduled window stays open for resolution attempts once it
   * arrives (covers quiet-period waits, retry backoff, and a serial pass
   * over several PRs). Defaults to `WORKER_RESOLVE_WINDOW_GRACE_MINUTES`
   * or 60 minutes.
   */
  conflictWindowGraceMs?: number;
  /**
   * GitHub slugs opted into team-PR base sync (`sync_team_prs = true`).
   * Factory form so live config reloads apply on the next tick. Empty or
   * omitted keeps own-PR-only base sync with no extra API requests.
   * Requires `github.listOpenPullRequests` and `resolveConflicts`.
   */
  syncTeamPrsRepos?: string[] | (() => string[]);
}

/** Per-tick stage bookkeeping for credential-failure throttling. */
interface TickStages {
  /** Stages that completed in this tick, per repo (union over its requests). */
  succeeded: Map<string, Set<PollStage>>;
  /** Stages that failed with a credential error in this tick, per repo. */
  failed: Map<string, Set<PollStage>>;
}

/** Add `stages` to `repo`'s entry in a per-tick stage map. */
function recordStages(
  target: Map<string, Set<PollStage>>,
  repo: string,
  stages: Iterable<PollStage>,
): void {
  let entry = target.get(repo);
  if (!entry) {
    entry = new Set();
    target.set(repo, entry);
  }
  for (const stage of stages) entry.add(stage);
}

/** Dedupe source for review/comment ids. */
const SOURCE = "github:reviews";
/**
 * Polls the agent's own PRs for review feedback.
 */
export class ReviewPollingAcquirer implements Acquirer {
  readonly name = "poll:reviews";
  private options: ReviewPollingAcquirerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private prCache = new Map<string, PolledPr>();
  /** Base sync of conflicting or behind PRs (own and, opted in, teammates'). */
  private baseSync: BaseSyncScheduler;
  /** Scheduled conflict-resolution window (`conflict_resolution = "scheduled"`). */
  private conflictWindow: ConflictWindowController;
  /** When each repo's feedback was last polled; unseen repos count from startup. */
  private lastFeedbackPollAt = new Map<string, number>();
  private startedAt: number;
  /**
   * Per-repo/per-stage throttle state for permanent credential failures. Fleet
   * mode resolves a distinct token per repo, so a 403 in one repo must not
   * hide an unrelated 401 in another, and a write failure must not be silenced
   * by a read warning (or cleared by a successful read).
   */
  private authFailures = new Map<string, AuthFailureEntry>();
  /** Per-repo throttle for "404 may mean access lost" warnings. */
  private inaccessibleWarnAt = new Map<string, number>();
  /** Team-PR base sync discovery state (`sync_team_prs`). */
  private teamPrs = new TeamPrSweeper(this.name);
  /** Whether this process has backfilled legacy close reasons (once per start). */
  private closeReasonsBackfilled = false;

  constructor(options: ReviewPollingAcquirerOptions) {
    this.options = options;
    // Both read the live options object, so reloads that mutate it apply.
    this.conflictWindow = new ConflictWindowController(this.name, options, () =>
      this.baseSync.resetDeferBudget(),
    );
    this.baseSync = new BaseSyncScheduler(this.name, options, this.conflictWindow);
    this.startedAt = this.now();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Start polling: immediate first tick, then on the configured interval. */
  async start(): Promise<void> {
    if (this.timer) return;
    // Drop stale registry rows for repos this worker no longer manages
    // (e.g. after a rename/transfer) so they never hit the API again.
    const allowedRepos = this.resolveAllowedRepos();
    if (allowedRepos && allowedRepos.length > 0) {
      for (const pr of this.options.workerState.closeForeignAgentPrs(allowedRepos)) {
        console.log(
          `🧹 [${this.name}] ${pr.repo}#${pr.prNumber} is not part of this project; unwatching`,
        );
      }
    }
    console.log(
      `🔎 Polling reviews on agent PRs every ${this.options.intervalSeconds}s ` +
        `(watching ${this.options.workerState.listOpenAgentPrs().length} open PR(s))`,
    );
    this.conflictWindow.sync();
    this.conflictWindow.logMode();
    if (
      this.resolveTeamSyncRepos(allowedRepos).length > 0 &&
      !this.options.github.listOpenPullRequests
    ) {
      console.warn(
        `⚠️  [${this.name}] sync_team_prs is enabled but the GitHub client cannot list open ` +
          "PRs; only the agent's own PRs are base-synced",
      );
    }
    // Arm the interval first, then run the first tick in the background: the
    // busy guard turns an interval fire during it into a no-op, and a long
    // first tick must not hold later acquirers (see background-tick.ts).
    this.timer = setInterval(() => void this.tick(), this.options.intervalSeconds * 1000);
    startFirstTickInBackground(this.name, () => this.tick());
  }

  /**
   * Stop polling. An in-flight tick finishes its current PR, and base syncs
   * already running finish in the background (see {@link waitForBaseSyncs}).
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Resolves once every base sync running in the background has settled. */
  async waitForBaseSyncs(): Promise<void> {
    await this.baseSync.waitForBaseSyncs();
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

  /** Apply conflict-resolution mode and schedule changes from workspace reloads. */
  updateConflictResolution(
    conflictResolution: ConflictResolutionMode,
    conflictSchedule?: CronOrIntervalSchedule,
  ): void {
    this.options.conflictResolution = conflictResolution;
    this.options.conflictSchedule = conflictSchedule;
    this.conflictWindow.reset();
    this.baseSync.resetDeferBudget();
    this.conflictWindow.sync();
    this.conflictWindow.logMode();
  }

  private resolveAllowedRepos(): string[] | undefined {
    const raw = this.options.allowedRepos;
    return typeof raw === "function" ? raw() : raw;
  }

  /** Opted-in team-PR sync slugs, restricted to the repos this worker manages. */
  private resolveTeamSyncRepos(allowedRepos: string[] | undefined): string[] {
    const raw = this.options.syncTeamPrsRepos;
    const repos = (typeof raw === "function" ? raw() : raw) ?? [];
    if (!allowedRepos || allowedRepos.length === 0) return repos;
    const allowed = new Set(allowedRepos.map((repo) => repo.toLowerCase()));
    return repos.filter((repo) => allowed.has(repo.toLowerCase()));
  }

  /**
   * Repos the team-PR sweep runs on this tick: empty unless discovery and
   * conflict resolution are both available and the mode is not `disabled`
   * (disabled mode spends no discovery requests).
   */
  private activeTeamSyncRepos(allowedRepos: string[] | undefined): string[] {
    if (
      !this.options.resolveConflicts ||
      !this.options.github.listOpenPullRequests ||
      this.options.conflictResolution === "disabled"
    ) {
      return [];
    }
    return this.resolveTeamSyncRepos(allowedRepos);
  }

  /** One polling cycle over all watched PRs. Skipped while busy. */
  async tick(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;

    try {
      this.baseSync.beginTick();
      this.conflictWindow.sync();
      const { workerState } = this.options;
      const allowedRepos = this.resolveAllowedRepos();
      const pollFeedbackFor = this.feedbackDecisions();

      // Reconcile the registry with GitHub first: one conditional GET per
      // watched PR whose result is shared with the poll loop below, so PRs
      // closed or deleted outside the worker leave the watch list (and the
      // dashboard's open count) within this tick even if per-PR polling
      // later errors out.
      const fresh = new Map<string, ConditionalResult<PolledPr>>();
      const reconciliation = await reconcileOpenAgentPrs({
        workerState,
        github: this.options.github,
        watched: workerState.listOpenAgentPrs(),
        allowedRepos,
        etagFor: (repo, prNumber) =>
          this.prCache.has(agentPrKey(repo, prNumber))
            ? workerState.getCursor(agentPrStateCursorSource(repo, prNumber))?.etag
            : undefined,
        fresh,
      });
      for (const closure of reconciliation.closed) {
        console.log(
          `🧹 [${this.name}] ${closure.repo}#${closure.prNumber} is ${closure.reason}; unwatching`,
        );
        this.baseSync.cancelClosedPr(closure.repo, closure.prNumber);
      }
      if (!this.closeReasonsBackfilled) {
        this.closeReasonsBackfilled = true;
        const github = this.options.github;
        const n = await backfillAgentPrCloseReasons({ workerState, github, allowedRepos });
        if (n > 0) console.log(`🧾 [${this.name}] recorded how ${n} closed agent PR(s) closed`);
      }

      const watchedPrs = workerState.listOpenAgentPrs();
      const watchedKeys = new Set(watchedPrs.map((pr) => agentPrKey(pr.repo, pr.prNumber)));
      for (const key of this.prCache.keys()) {
        if (!watchedKeys.has(key)) this.clearPrCache(key);
      }
      this.baseSync.cancelUnwatchedOwnPrs(watchedKeys);
      const teamSyncRepos = this.activeTeamSyncRepos(allowedRepos);
      this.teamPrs.prune(teamSyncRepos);
      await this.baseSync.cancelClosedUnsweptTeamPrs(teamSyncRepos);
      const watchedRepos = new Set([...watchedPrs.map((pr) => pr.repo), ...teamSyncRepos]);
      for (const [key, entry] of this.authFailures) {
        if (!watchedRepos.has(entry.repo)) this.authFailures.delete(key);
      }
      for (const repo of this.inaccessibleWarnAt.keys()) {
        if (!watchedRepos.has(repo)) this.inaccessibleWarnAt.delete(repo);
      }
      const stages: TickStages = { succeeded: new Map(), failed: new Map() };
      for (const pr of watchedPrs) {
        // Defensive: rows registered mid-run for a foreign repo (or when
        // startup pruning could not run) are skipped, never acted on.
        if (!isAllowedRepo(allowedRepos, pr.repo)) {
          continue;
        }
        if (this.options.isRepoHeld?.(pr.repo)) continue;
        const progress: PollProgress = { completed: new Set() };
        try {
          await this.pollPr(
            pr.repo,
            pr.prNumber,
            pr.createdAt,
            pollFeedbackFor(pr.repo),
            fresh.get(agentPrKey(pr.repo, pr.prNumber)),
            progress,
          );
        } catch (error) {
          recordStages(stages.succeeded, pr.repo, progress.completed);
          this.handlePollFailure(stages, pr.repo, pr.prNumber, error, progress.current ?? "write");
          continue;
        }
        recordStages(stages.succeeded, pr.repo, progress.completed);
      }

      // Team-PR base sync (opt-in per repo); no-op with no repo opted in.
      if (teamSyncRepos.length > 0) {
        const host = this.teamPrSweepHost(stages);
        for (const repo of teamSyncRepos) {
          if (!this.options.isRepoHeld?.(repo)) await this.teamPrs.sweep(repo, watchedKeys, host);
        }
      }

      // Only a tick where the same stage succeeded proves that stage's
      // credential works again. A metadata-only PR fetch must not clear a
      // reviews/comments throttle it never exercised, and one PR's failure
      // must not mask another's success in the same repo.
      for (const [repo, succeeded] of stages.succeeded) {
        const failed = stages.failed.get(repo);
        for (const stage of succeeded) {
          if (failed?.has(stage)) continue;
          this.noteAuthRecovery(repo, stage);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  /**
   * Whether to poll feedback per repo in one tick. Decided once per repo, so
   * all of its PRs share a safety sweep.
   */
  private feedbackDecisions(): (repo: string) => boolean {
    const fallbackMs = (this.options.feedbackFallbackIntervalSeconds ?? 30 * 60) * 1000;
    const now = this.now();
    const decisions = new Map<string, boolean>();
    return (repo) => {
      let poll = decisions.get(repo);
      if (poll === undefined) {
        poll =
          (this.options.shouldPollFeedback?.(repo) ?? true) ||
          now - (this.lastFeedbackPollAt.get(repo) ?? this.startedAt) >= fallbackMs;
        if (poll) this.lastFeedbackPollAt.set(repo, now);
        decisions.set(repo, poll);
      }
      return poll;
    };
  }

  /**
   * Shared failure policy for one polling request: credential errors warn
   * (throttled per repo/stage) without captureError, transient GitHub errors
   * only warn, anything else is captured and warned.
   */
  private handlePollFailure(
    stages: TickStages,
    repo: string,
    prNumber: number | undefined,
    error: unknown,
    stage: PollStage,
  ): void {
    if (isGitHubAuthError(error)) {
      // Credential failures (401/rejected, 403/under-scoped) are
      // configuration problems that fail identically on every PR every
      // tick. Warn the operator at most once per repo per stage per hour
      // and intentionally skip captureError so a permanently rejected
      // credential does not flood error tracking with duplicates.
      recordStages(stages.failed, repo, [stage]);
      this.warnAuthFailure(repo, prNumber, error as Error, stage);
      return;
    }
    // A 408/429/5xx survived the client's retries: GitHub is momentarily
    // unavailable and the next tick retries it. Keep the warning visible,
    // but do not report expected upstream noise as a fresh issue.
    if (!isGitHubTransientError(error)) {
      captureError(error, {
        acquirer: this.name,
        repo,
        prNumber,
        stage: stage === "open-prs" ? "list-open-prs" : "poll-pr",
      });
    }
    const target = prNumber === undefined ? repo : `${repo}#${prNumber}`;
    console.warn(
      `⚠️  [${this.name}] ${stage === "open-prs" ? "listing open PRs on" : "polling"} ` +
        `${target} failed: ${(error as Error).message}`,
    );
  }

  /** One credential warning per repo per stage per rolling hour. */
  private static AUTH_WARN_INTERVAL_MS = 60 * 60 * 1000;

  private static authKey(repo: string, stage: PollStage): string {
    return `${repo.toLowerCase()}\u0000${stage}`;
  }

  private warnAuthFailure(
    repo: string,
    prNumber: number | undefined,
    error: Error,
    stage: PollStage,
  ): void {
    const key = ReviewPollingAcquirer.authKey(repo, stage);
    const entry = this.authFailures.get(key) ?? {
      repo,
      stage,
      lastWarnAt: null,
      active: false,
    };
    entry.active = true;
    const now = this.now();
    if (
      entry.lastWarnAt !== null &&
      now - entry.lastWarnAt < ReviewPollingAcquirer.AUTH_WARN_INTERVAL_MS
    ) {
      this.authFailures.set(key, entry);
      return;
    }
    entry.lastWarnAt = now;
    this.authFailures.set(key, entry);
    console.warn(
      `⚠️  [${this.name}] GitHub rejected the credential while ${POLL_STAGE_LABELS[stage]} ` +
        `on ${prNumber === undefined ? repo : `${repo}#${prNumber}`}: ` +
        `${error.message} ${describeGitHubAuthFailure(error, stage === "write" ? "comment" : "reviews")}`,
    );
  }

  /** Announce one stage's recovery and rearm that stage's throttle. */
  private noteAuthRecovery(repo: string, stage: PollStage): void {
    const key = ReviewPollingAcquirer.authKey(repo, stage);
    const entry = this.authFailures.get(key);
    if (!entry?.active) return;
    this.authFailures.delete(key);
    console.log(
      `✅ [${this.name}] GitHub credential accepted again for ${repo}; ` +
        `${POLL_STAGE_LABELS[stage]} recovered`,
    );
  }

  private warnPrInaccessible(repo: string, prNumber: number): void {
    const now = this.now();
    const lastWarnAt = this.inaccessibleWarnAt.get(repo);
    if (
      lastWarnAt !== undefined &&
      now - lastWarnAt < ReviewPollingAcquirer.AUTH_WARN_INTERVAL_MS
    ) {
      return;
    }
    this.inaccessibleWarnAt.set(repo, now);
    console.warn(
      `⚠️  [${this.name}] GitHub returned 404 for ${repo}#${prNumber}. ` +
        "The PR may still be open but inaccessible to this worker's GitHub credential; " +
        "keeping it watched. Check GITHUB_TOKEN access to this repository.",
    );
  }

  /** Poll a single PR; triggers at most one address-review run. */
  private async pollPr(
    repo: string,
    prNumber: number,
    watchedSinceMs: number,
    pollFeedback: boolean,
    prefetched: ConditionalResult<PolledPr> | undefined,
    progress: PollProgress,
  ): Promise<"ok" | "inaccessible"> {
    const { workerState, github, addressPr, resolveConflicts } = this.options;

    // 1. PR state (ETag-cached): unwatch confirmed closed/merged PRs. When the
    //    reconciliation pass already fetched this PR, its result is reused
    //    (and already applied), so no second request is spent here.
    progress.current = "pr-state";
    const prSource = agentPrStateCursorSource(repo, prNumber);
    const prKey = agentPrKey(repo, prNumber);
    const prResult =
      prefetched ??
      (await github.fetchPr(
        repo,
        prNumber,
        this.prCache.has(prKey) ? workerState.getCursor(prSource)?.etag : undefined,
      ));
    if (prResult.gone) {
      this.warnPrInaccessible(repo, prNumber);
      // A 404 can mean lost access, so it cannot prove the credential works.
      return "inaccessible";
    }
    if (!prefetched) {
      const closure = applyAgentPrFetch(workerState, { repo, prNumber }, prResult);
      if (closure) {
        console.log(`👁️  [${this.name}] ${repo}#${prNumber} is ${closure.reason}; unwatching`);
        this.clearPrCache(prKey);
        this.baseSync.cancelClosedPr(repo, prNumber);
        progress.completed.add("pr-state");
        return "ok";
      }
    }

    if (!prResult.notModified) {
      if (prResult.data) this.prCache.set(prKey, prResult.data);

      if (resolveConflicts && prResult.data) {
        await this.baseSync.maybeSyncBase(repo, prNumber, prResult.data);
      }
    } else if (resolveConflicts) {
      const cachedPr = this.prCache.get(prKey);
      if (cachedPr) await this.baseSync.maybeSyncBase(repo, prNumber, cachedPr);
    }

    // Reconciliation and base sync may spend additional PR-state requests; only
    // reaching this point proves the whole pr-state stage succeeded.
    progress.completed.add("pr-state");
    progress.current = undefined;
    if (!pollFeedback) return "ok";

    // GitHub can return an unusable PR state (missing/null/unknown) even though
    // the row stays watched (applyAgentPrFetch refuses to close on it). Do not
    // collect feedback in that case: collection marks reviews/comments as
    // processed *before* the address run re-fetches the PR, and that run rejects
    // an unconfirmed PR — so events would be deduped forever without ever being
    // addressed. Skipping leaves both cursors and processed markers untouched,
    // so the feedback is picked up once the state is usable again.
    const observedPr = prResult.notModified ? this.prCache.get(prKey) : prResult.data;
    const lifecycle = observedPr ? classifyAgentPrState(observedPr.state) : "open";
    if (lifecycle !== "open") return "ok";

    // 2. Reviews (ETag-cached): new human changes_requested reviews.
    // 3. Inline review comments since the last seen timestamp.
    // Both passes must run (each advances its own cursor), so no short-circuit.
    // One permission lookup per distinct author per PR per cycle.
    const gate = new AuthorGate(
      (login) => github.userHasPushAccess(repo, login),
      `${repo}#${prNumber}`,
    );
    progress.current = "reviews";
    const reviewed = await this.collectActionableReviews(repo, prNumber, gate);
    progress.completed.add("reviews");
    progress.current = "comments";
    const commented = await this.collectActionableComments(repo, prNumber, watchedSinceMs, gate);
    progress.completed.add("comments");
    progress.current = undefined;
    if (!reviewed && !commented) {
      return "ok";
    }

    console.log(`\n📌 [${this.name}] new review feedback on ${repo}#${prNumber}`);
    progress.current = "write";
    let ok: TaskExecutionResult;
    try {
      ok = await addressPr(repo, prNumber);
      progress.completed.add("write");
    } catch (error) {
      // addressPr runs the feedback agent and its git/repo operations, not a
      // GitHub API fetch. Even when the message mentions the network (e.g.
      // "ssh: connect ... Network is unreachable"), a failed feedback run is
      // actionable, so always report it instead of letting the tick's
      // GitHub-transient filter hide it.
      captureError(error, {
        acquirer: this.name,
        repo,
        prNumber,
        stage: "address-pr",
      });
      console.warn(
        `⚠️  [${this.name}] addressing ${repo}#${prNumber} failed: ${(error as Error).message}`,
      );
      return "ok";
    } finally {
      progress.current = undefined;
    }
    if (ok === "deferred") {
      console.log(
        `⏳ [${this.name}] ${repo}#${prNumber} deferred; will retry when a harness is available`,
      );
    } else if (ok === "skipped") {
      console.log(`⏭️  [${this.name}] ${repo}#${prNumber} skipped; nothing to address`);
    } else if (ok === "interrupted") {
      console.log(`⏸️  [${this.name}] ${repo}#${prNumber} interrupted by worker shutdown`);
    } else {
      console.log(
        ok
          ? `✅ [${this.name}] ${repo}#${prNumber} feedback addressed`
          : `⚠️  [${this.name}] ${repo}#${prNumber} feedback run did not complete cleanly`,
      );
    }
    return "ok";
  }

  /**
   * Gate one trigger author. Outsiders are logged and ignored (no comment or
   * reaction); a failed lookup leaves the trigger unprocessed so the next
   * cycle evaluates it again.
   *
   * @returns `"authorized"`, `"denied"` (mark processed), or `"unknown"` (retry)
   */
  private async gateTrigger(
    gate: AuthorGate,
    repo: string,
    prNumber: number,
    login: string,
    what: string,
  ): Promise<"authorized" | "denied" | "unknown"> {
    const verdict = await gate.verdict(login);
    if (verdict === "denied") {
      console.log(
        `⛔ [${this.name}] ignoring ${what} on ${repo}#${prNumber} by @${login}: ` +
          "no write access to the repository",
      );
    } else if (verdict === "unknown") {
      console.warn(
        `⚠️  [${this.name}] ${what} on ${repo}#${prNumber} by @${login} not evaluated: ` +
          "permission lookup failed; will retry next cycle",
      );
    }
    return verdict;
  }

  /** Mark unprocessed `changes_requested` reviews by authorized humans as actionable. */
  private async collectActionableReviews(
    repo: string,
    prNumber: number,
    gate: AuthorGate,
  ): Promise<boolean> {
    const { workerState, queue, github } = this.options;
    const reviewsSource = `github:reviews:${repo}#${prNumber}`;
    const reviewsCursor = workerState.getCursor(reviewsSource);
    const reviewsResult = await github.fetchReviews(repo, prNumber, reviewsCursor?.etag);
    let actionable = false;
    if (!reviewsResult.notModified && reviewsResult.data) {
      let lookupFailed = false;
      for (const review of reviewsResult.data) {
        if (
          review.state.toLowerCase() !== "changes_requested" ||
          review.user.type === "Bot" ||
          isBotLogin(review.user.login)
        ) {
          continue;
        }
        const externalId = `review:${repo}#${prNumber}:${review.id}`;
        if (queue.hasProcessed(SOURCE, externalId)) {
          continue;
        }
        const verdict = await this.gateTrigger(
          gate,
          repo,
          prNumber,
          review.user.login,
          "changes-requested review",
        );
        if (verdict === "unknown") {
          lookupFailed = true;
          continue;
        }
        queue.markProcessed(SOURCE, externalId);
        if (verdict === "authorized") actionable = true;
      }
      // Keep the old ETag after a failed lookup: the next poll must return the
      // review list again instead of a 304 that would hide the trigger.
      if (reviewsResult.etag && !lookupFailed) {
        workerState.setCursor(reviewsSource, "reviews", reviewsResult.etag);
      }
    }
    return actionable;
  }

  /** Mark unprocessed non-bot inline comments as actionable and advance the cursor. */
  private async collectActionableComments(
    repo: string,
    prNumber: number,
    watchedSinceMs: number,
    gate: AuthorGate,
  ): Promise<boolean> {
    const { workerState, queue, github } = this.options;
    const commentsSource = `github:prcomments:${repo}#${prNumber}`;
    const commentsCursor = workerState.getCursor(commentsSource);
    const sinceIso = commentsCursor?.cursorValue ?? new Date(watchedSinceMs).toISOString();
    const comments = await github.fetchReviewCommentsSince(repo, prNumber, sinceIso);
    let maxCreatedAt = sinceIso;
    let actionable = false;
    let lookupFailed = false;
    for (const comment of comments) {
      if (comment.created_at > maxCreatedAt) {
        maxCreatedAt = comment.created_at;
      }
      // Covers the worker's own replies, which a user token posts as a person.
      if (isBotAuthored(comment)) {
        continue;
      }
      const externalId = `comment:${repo}#${prNumber}:${comment.id}`;
      if (queue.hasProcessed(SOURCE, externalId)) {
        continue;
      }
      const verdict = await this.gateTrigger(
        gate,
        repo,
        prNumber,
        comment.user.login,
        "inline review comment",
      );
      if (verdict === "unknown") {
        lookupFailed = true;
        continue;
      }
      queue.markProcessed(SOURCE, externalId);
      if (verdict === "authorized") actionable = true;
    }
    // Do not move the cursor past a comment whose author could not be checked.
    if (maxCreatedAt !== sinceIso && !lookupFailed) {
      workerState.setCursor(commentsSource, maxCreatedAt);
    }
    return actionable;
  }

  /** Poller services for one team-PR sweep pass (shares this tick's stages). */
  private teamPrSweepHost(stages: TickStages): TeamPrSweepHost {
    const { github, workerState } = this.options;
    return {
      workerState,
      listOpenPullRequests: (repo, etag) =>
        github.listOpenPullRequests
          ? github.listOpenPullRequests(repo, etag)
          : Promise.resolve({ data: [], notModified: false }),
      fetchPr: (repo, prNumber, etag) => github.fetchPr(repo, prNumber, etag),
      syncBase: (repo, prNumber, pr) =>
        this.baseSync.maybeSyncBase(repo, prNumber, pr, { external: true }),
      cancelBaseSync: (repo, prNumber) => this.baseSync.cancelClosedPr(repo, prNumber),
      cancelUnlistedBaseSyncs: (repo, openKeys) =>
        this.baseSync.cancelUnlistedTeamPrs(repo, openKeys),
      resolveBaseSync: (repo, prNumber) =>
        this.options.queue.resolveBaseSyncExhausted(repo, prNumber),
      onSuccess: (repo, stage) => recordStages(stages.succeeded, repo, [stage]),
      onFailure: (repo, prNumber, error, stage) =>
        this.handlePollFailure(stages, repo, prNumber, error, stage),
      warnPrInaccessible: (repo, prNumber) => this.warnPrInaccessible(repo, prNumber),
      warnListInaccessible: (repo) => this.warnRepoListInaccessible(repo),
    };
  }

  private warnRepoListInaccessible(repo: string): void {
    const now = this.now();
    const lastWarnAt = this.inaccessibleWarnAt.get(repo);
    if (
      lastWarnAt !== undefined &&
      now - lastWarnAt < ReviewPollingAcquirer.AUTH_WARN_INTERVAL_MS
    ) {
      return;
    }
    this.inaccessibleWarnAt.set(repo, now);
    console.warn(
      `⚠️  [${this.name}] GitHub returned 404 listing open PRs on ${repo}; team-PR base sync ` +
        "is paused for it. Check GITHUB_TOKEN access to this repository.",
    );
  }

  /**
   * Scheduled mode only: the configured window and its durable state, or
   * `null` when conflicts resolve immediately (`auto`) or never (`disabled`).
   */
  conflictWindowStatus(): ConflictWindowStatus | null {
    return this.conflictWindow.status();
  }

  /**
   * Dashboard "Run now" for scheduled conflict resolution: open the window
   * immediately (for the usual grace period) instead of waiting for the next
   * occurrence, then start a tick so queued conflicts resolve right away. The
   * next scheduled occurrence is unchanged. Per-PR safeguards still apply
   * (mergeability re-check, quiet period, retry backoff, repo locks).
   */
  openConflictWindowNow(): ConflictWindowTriggerOutcome {
    const outcome = this.conflictWindow.openNow();
    // An in-flight tick finishes its pass; the open window covers the next one.
    if (outcome.ok && this.timer) void this.tick();
    return outcome;
  }

  private clearPrCache(key: string): void {
    this.prCache.delete(key);
  }
}
