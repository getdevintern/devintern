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
import type { CronOrIntervalSchedule } from "../automation/config";
import type { RunStore } from "../state/run-recorder";
import type { TaskExecutionResult } from "./task-polling";
import type { WebhookQueue } from "../state/webhook-queue";
import type { AgentPr, WorkerState } from "../state/worker-state";
import type { ConflictResolutionMode } from "../workspace/config";
import type { Acquirer } from "../../worker";
import { TeamPrSweeper } from "./team-pr-sweep";
import type { PolledPrListItem, TeamPrSweepHost } from "./team-pr-sweep";
import { BaseSyncScheduler } from "./base-sync";
import type { ResolveConflicts } from "./base-sync";
import { ConflictWindowController } from "./conflict-window-controller";
import type { ConflictWindowStatus, ConflictWindowTriggerOutcome } from "./conflict-window";
import { PollFailureReporter, recordStages } from "./poll-failure-reporter";
import type { PollStage, TickStages } from "./poll-failure-reporter";
import { ReviewFeedbackCollector } from "./review-feedback-collector";
import type { ReviewFeedbackGitHub } from "./review-feedback-collector";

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
export type { PolledComment, PolledReview } from "./review-feedback-collector";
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

/** GitHub access used by the poller (injected for tests). */
export interface ReviewPollingGitHub extends ReviewFeedbackGitHub {
  fetchPr(repo: string, prNumber: number, etag?: string): Promise<ConditionalResult<PolledPr>>;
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
  /** Finds new review feedback on the agent's own PRs. */
  private feedback: ReviewFeedbackCollector;
  /** Scheduled conflict-resolution window (`conflict_resolution = "scheduled"`). */
  private conflictWindow: ConflictWindowController;
  /** When each repo's feedback was last polled; unseen repos count from startup. */
  private lastFeedbackPollAt = new Map<string, number>();
  private startedAt: number;
  /** Failure warnings and credential-recovery notices, throttled across ticks. */
  private failures: PollFailureReporter;
  /** Team-PR base sync discovery state (`sync_team_prs`). */
  private teamPrs = new TeamPrSweeper(this.name);
  /** Whether this process has backfilled legacy close reasons (once per start). */
  private closeReasonsBackfilled = false;

  constructor(options: ReviewPollingAcquirerOptions) {
    this.options = options;
    this.failures = new PollFailureReporter(this.name, () => this.now());
    // These read the live options object, so reloads that mutate it apply.
    this.conflictWindow = new ConflictWindowController(this.name, options, () =>
      this.baseSync.resetDeferBudget(),
    );
    this.baseSync = new BaseSyncScheduler(this.name, options, this.conflictWindow);
    this.feedback = new ReviewFeedbackCollector(this.name, options);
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

      const fresh = await this.reconcileRegistry(allowedRepos);
      await this.backfillCloseReasonsOnce(allowedRepos);

      const watchedPrs = workerState.listOpenAgentPrs();
      const watchedKeys = new Set(watchedPrs.map((pr) => agentPrKey(pr.repo, pr.prNumber)));
      const teamSyncRepos = this.activeTeamSyncRepos(allowedRepos);
      await this.dropUnwatchedState(watchedPrs, watchedKeys, teamSyncRepos);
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
            pr,
            pollFeedbackFor(pr.repo),
            fresh.get(agentPrKey(pr.repo, pr.prNumber)),
            progress,
          );
        } catch (error) {
          recordStages(stages.succeeded, pr.repo, progress.completed);
          this.failures.report(stages, pr.repo, pr.prNumber, error, progress.current ?? "write");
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

      this.failures.noteRecoveries(stages);
    } finally {
      this.busy = false;
    }
  }

  /**
   * Reconcile the registry with GitHub: one conditional GET per watched PR,
   * so PRs closed or deleted outside the worker leave the watch list (and the
   * dashboard's open count) within this tick even if per-PR polling later
   * errors out.
   *
   * @returns The fetched PR states by `agentPrKey`, for the poll loop to reuse
   */
  private async reconcileRegistry(
    allowedRepos: string[] | undefined,
  ): Promise<Map<string, ConditionalResult<PolledPr>>> {
    const { workerState, github } = this.options;
    const fresh = new Map<string, ConditionalResult<PolledPr>>();
    const reconciliation = await reconcileOpenAgentPrs({
      workerState,
      github,
      watched: workerState.listOpenAgentPrs(),
      allowedRepos,
      etagFor: (repo, prNumber) => this.cachedPrEtag(repo, prNumber),
      fresh,
    });
    for (const closure of reconciliation.closed) {
      console.log(
        `🧹 [${this.name}] ${closure.repo}#${closure.prNumber} is ${closure.reason}; unwatching`,
      );
      this.baseSync.cancelClosedPr(closure.repo, closure.prNumber);
    }
    return fresh;
  }

  /** Validator for a conditional PR GET; only sent while a 304 has a cached PR to reuse. */
  private cachedPrEtag(repo: string, prNumber: number): string | undefined {
    if (!this.prCache.has(agentPrKey(repo, prNumber))) return undefined;
    return this.options.workerState.getCursor(agentPrStateCursorSource(repo, prNumber))?.etag;
  }

  /** Record how legacy closed PRs closed, once per process. */
  private async backfillCloseReasonsOnce(allowedRepos: string[] | undefined): Promise<void> {
    if (this.closeReasonsBackfilled) return;
    this.closeReasonsBackfilled = true;
    const { workerState, github } = this.options;
    const n = await backfillAgentPrCloseReasons({ workerState, github, allowedRepos });
    if (n > 0) console.log(`🧾 [${this.name}] recorded how ${n} closed agent PR(s) closed`);
  }

  /** Drop caches, throttles, and running base syncs of PRs and repos that left the watch. */
  private async dropUnwatchedState(
    watchedPrs: AgentPr[],
    watchedKeys: ReadonlySet<string>,
    teamSyncRepos: string[],
  ): Promise<void> {
    for (const key of this.prCache.keys()) {
      if (!watchedKeys.has(key)) this.prCache.delete(key);
    }
    this.baseSync.cancelUnwatchedOwnPrs(watchedKeys);
    this.teamPrs.prune(teamSyncRepos);
    await this.baseSync.cancelClosedUnsweptTeamPrs(teamSyncRepos);
    this.failures.forgetUnwatchedRepos(
      new Set([...watchedPrs.map((pr) => pr.repo), ...teamSyncRepos]),
    );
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

  /** Poll a single PR; triggers at most one address-review run. */
  private async pollPr(
    pr: AgentPr,
    pollFeedback: boolean,
    prefetched: ConditionalResult<PolledPr> | undefined,
    progress: PollProgress,
  ): Promise<void> {
    const { repo, prNumber } = pr;

    // PR state (ETag-cached): unwatch confirmed closed/merged PRs. When the
    // reconciliation pass already fetched this PR, its result is reused
    // (and already applied), so no second request is spent here.
    progress.current = "pr-state";
    const prResult =
      prefetched ??
      (await this.options.github.fetchPr(repo, prNumber, this.cachedPrEtag(repo, prNumber)));
    if (prResult.gone) {
      // A 404 can mean lost access, so it cannot prove the credential works:
      // the pr-state stage stays incomplete.
      this.failures.warnPrInaccessible(repo, prNumber);
      return;
    }
    if (!prefetched && this.unwatchIfClosed(pr, prResult)) {
      progress.completed.add("pr-state");
      return;
    }

    const prKey = agentPrKey(repo, prNumber);
    if (!prResult.notModified && prResult.data) this.prCache.set(prKey, prResult.data);
    const observedPr = prResult.notModified ? this.prCache.get(prKey) : prResult.data;
    if (this.options.resolveConflicts && observedPr) {
      await this.baseSync.maybeSyncBase(repo, prNumber, observedPr);
    }

    // Reconciliation and base sync may spend additional PR-state requests; only
    // reaching this point proves the whole pr-state stage succeeded.
    progress.completed.add("pr-state");
    progress.current = undefined;
    if (!pollFeedback) return;

    // GitHub can return an unusable PR state (missing/null/unknown) even though
    // the row stays watched (applyAgentPrFetch refuses to close on it). Do not
    // collect feedback in that case: collection marks reviews/comments as
    // processed *before* the address run re-fetches the PR, and that run rejects
    // an unconfirmed PR — so events would be deduped forever without ever being
    // addressed. Skipping leaves both cursors and processed markers untouched,
    // so the feedback is picked up once the state is usable again.
    const lifecycle = observedPr ? classifyAgentPrState(observedPr.state) : "open";
    if (lifecycle !== "open") return;

    if (await this.collectFeedback(pr, progress)) await this.addressFeedback(pr, progress);
  }

  /** Apply a PR fetch to the registry; true when it closed the PR and ended its watch. */
  private unwatchIfClosed(pr: AgentPr, prResult: ConditionalResult<PolledPr>): boolean {
    const { repo, prNumber } = pr;
    const closure = applyAgentPrFetch(this.options.workerState, { repo, prNumber }, prResult);
    if (!closure) return false;
    console.log(`👁️  [${this.name}] ${repo}#${prNumber} is ${closure.reason}; unwatching`);
    this.prCache.delete(agentPrKey(repo, prNumber));
    this.baseSync.cancelClosedPr(repo, prNumber);
    return true;
  }

  /** Whether the PR has new reviews or inline comments to address. */
  private async collectFeedback(pr: AgentPr, progress: PollProgress): Promise<boolean> {
    const { repo, prNumber } = pr;
    const gate = this.feedback.gateFor(repo, prNumber);
    // Both passes must run (each advances its own cursor), so no short-circuit.
    progress.current = "reviews";
    const reviewed = await this.feedback.collectReviews(repo, prNumber, gate);
    progress.completed.add("reviews");
    progress.current = "comments";
    const commented = await this.feedback.collectComments(repo, prNumber, pr.createdAt, gate);
    progress.completed.add("comments");
    progress.current = undefined;
    return reviewed || commented;
  }

  /** Run address-review for the PR and log its outcome. */
  private async addressFeedback(pr: AgentPr, progress: PollProgress): Promise<void> {
    const { repo, prNumber } = pr;
    console.log(`\n📌 [${this.name}] new review feedback on ${repo}#${prNumber}`);
    progress.current = "write";
    let ok: TaskExecutionResult;
    try {
      ok = await this.options.addressPr(repo, prNumber);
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
      return;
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
        this.failures.report(stages, repo, prNumber, error, stage),
      warnPrInaccessible: (repo, prNumber) => this.failures.warnPrInaccessible(repo, prNumber),
      warnListInaccessible: (repo) => this.failures.warnRepoListInaccessible(repo),
    };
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
}
