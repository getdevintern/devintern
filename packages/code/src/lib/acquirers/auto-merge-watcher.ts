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

import { startFirstTickInBackground } from "./background-tick";
import { isTeamAuthor, OPEN_PR_LIST_PAGE_SIZE } from "./team-pr-sweep";
import type { PolledPrListItem } from "./team-pr-sweep";
import type { Acquirer } from "../../worker";
import { ciWaitKey } from "../review/auto-merge";
import type { AutoMergeResult } from "../review/auto-merge";
import type { ConditionalResult, PolledPr } from "../review/agent-pr-reconciler";
import { classifyAgentPrState } from "../review/agent-pr-reconciler";
import { describeGitHubAuthFailure, isGitHubAuthError } from "../code-host/github/github-errors";
import type { RunStore } from "../state/run-recorder";
import { failureFromError } from "../state/run-outcome";
import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";

/** PR fields the precheck reads. */
export interface AutoMergePolledPr extends PolledPr {
  draft?: boolean;
  /** ISO timestamp GitHub bumps on any PR activity, including a submitted review. Untrusted. */
  updated_at?: unknown;
}

export interface AutoMergeWatcherOptions {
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
  runStore?: Pick<RunStore, "createRun" | "finishRun" | "discardRun"> &
    Partial<Pick<RunStore, "startStep">>;
  /** Harness recorded on runs; undefined when no agent review can run. */
  harness?: (repo: string) => string | undefined;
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
  /**
   * GitHub slugs opted into auto-merging teammates' PRs
   * (`auto_merge_team_prs = true`). Read every tick so reloads apply.
   * Requires {@link AutoMergeWatcherOptions.listOpenPullRequests}.
   */
  teamPrRepos?: () => string[];
  /** List a repo's open PRs (team-PR discovery). */
  listOpenPullRequests?(
    repo: string,
    etag?: string,
  ): Promise<ConditionalResult<PolledPrListItem[]>>;
  /** Seconds a head SHA must stay unchanged before evaluation (default 300). */
  quietSeconds?: number;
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

/** Re-check delay after a `waiting` outcome (changes requested, head moved). */
const WAITING_BACKOFF_MS = 10 * 60_000;
/**
 * Longest re-check delay for a head that waits on checks that are not
 * running (`no-checks`, `no-passing`, `failing`): the delay doubles from
 * {@link WAITING_BACKOFF_MS} on each repeat, since such a head rarely
 * changes without a push (which starts a fresh head) or a re-run (which
 * changes `mergeable_state` once it passes).
 */
const STATIC_CI_WAIT_MAX_BACKOFF_MS = 60 * 60_000;
/** Minimum re-check delay after a `deferred` outcome (agent usage limit, full disk). */
const DEFERRED_BACKOFF_MS = 5 * 60_000;
/** Failure retry delay: 5 min, then 10, so a misread quota error does not exhaust attempts in minutes. */
const FAILURE_BACKOFF_BASE_MS = 5 * 60_000;
const FAILURE_BACKOFF_MAX_MS = 30 * 60_000;

/**
 * `mergeable_state` values meaning "mergeable and checks passing". GitHub
 * also reports `clean` when the head has no checks at all, so the CI part of
 * the Ready gate re-reads the checks.
 */
const READY_STATES = new Set(["clean", "has_hooks"]);

/**
 * `mergeable_state` values GitHub uses when commit checks may hold the PR.
 * They are evaluated so a failing or pending check gets its status comment
 * and label; when the checks don't explain the hold (a blocked PR waiting on
 * an approving review), the head is not evaluated again until the state
 * changes, so it does not spawn an evaluation every backoff.
 */
const CI_HELD_STATES = new Set(["unstable", "blocked"]);

interface PrTracking {
  headSha: string;
  /** When this head SHA was first observed (quiet-period anchor). */
  headSeenAt: number;
  failures: number;
  nextAttemptAt: number;
  /**
   * `ciWaitKey` of the last CI wait for this head: already on the PR
   * (status comment, and label unless pending) and in the run list, so a
   * repeat is neither re-posted nor recorded again.
   */
  ciWaitRecorded?: string;
  /** Consecutive `no-checks`/`no-passing`/`failing` waits on this head (backoff growth). */
  staticCiWaits?: number;
  /**
   * `mergeable_state` of the last static CI wait: during its (long)
   * backoff the PR is still fetched (a conditional GET) and evaluated early
   * when the head or this state changes, e.g. a check starts.
   */
  staticCiWaitState?: string;
  /**
   * Auto-merge policy fingerprint of the last static CI wait: a policy
   * change (e.g. `auto_merge_require_checks`) ends its backoff early.
   */
  staticCiWaitPolicy?: string;
  /**
   * Consecutive reviewer waits on this head (changes requested, approval
   * missing): backs off like a static CI wait, ended early when
   * {@link approvalWaitKey} changes (a review bumps the PR's `updated_at`).
   */
  approvalWaits?: number;
  approvalWaitKey?: string;
  /**
   * `unstable`/`blocked` state this head was evaluated in without a CI
   * reason for the hold; skipped until the state changes or the finding
   * is {@link NON_CI_HOLD_RECHECK_MS} old (a late check can turn it into
   * a CI hold).
   */
  nonCiHold?: string;
  /** When {@link PrTracking.nonCiHold} was found (ms epoch). */
  nonCiHoldAt?: number;
  /** Consecutive non-CI hold findings on this head (recheck window growth). */
  nonCiHolds?: number;
  etag?: string;
  cached?: AutoMergePolledPr;
}

/**
 * How long a non-CI hold finding stands before the PR is evaluated again in
 * the same state: a required check created late (or failing later) keeps
 * GitHub's state `blocked`/`unstable` but makes it a CI hold.
 */
const NON_CI_HOLD_RECHECK_MS = 30 * 60_000;
/**
 * Longest recheck window for a repeated non-CI hold: the window doubles from
 * {@link NON_CI_HOLD_RECHECK_MS} on each repeat finding, since an approval
 * (the usual cause) changes the state and is caught on the next poll.
 */
const NON_CI_HOLD_MAX_RECHECK_MS = 2 * 60 * 60_000;

/** Recheck window of the current non-CI hold finding. */
function nonCiHoldRecheckMs(state: PrTracking): number {
  return Math.min(
    NON_CI_HOLD_RECHECK_MS * 2 ** Math.max((state.nonCiHolds ?? 1) - 1, 0),
    NON_CI_HOLD_MAX_RECHECK_MS,
  );
}

/**
 * Whether a PR in `mergeableState` is evaluated: ready, or held by GitHub
 * and not already found held for a non-CI reason in this state. A state
 * change, or the finding aging past {@link NON_CI_HOLD_RECHECK_MS}, clears it.
 */
function evaluableState(
  state: PrTracking,
  mergeableState: string,
  force: boolean,
  now: number,
): boolean {
  if (READY_STATES.has(mergeableState)) {
    state.nonCiHold = undefined;
    return true;
  }
  if (!CI_HELD_STATES.has(mergeableState)) return false;
  if (
    state.nonCiHold !== undefined &&
    (state.nonCiHold !== mergeableState ||
      now - (state.nonCiHoldAt ?? 0) >= nonCiHoldRecheckMs(state))
  ) {
    state.nonCiHold = undefined;
  }
  return force || state.nonCiHold === undefined;
}

/**
 * Retry backoff for a PR before it is fetched: `hold` skips it, a
 * `static-ci-wait` still fetches it (a conditional GET) so a new head or
 * state ends the long backoff early.
 */
function retryBackoff(
  previous: PrTracking | undefined,
  force: boolean,
  now: number,
): "none" | "hold" | "static-ci-wait" | "approval-wait" {
  if (force || !previous || previous.nextAttemptAt <= now) return "none";
  if (previous.approvalWaits) return "approval-wait";
  return previous.staticCiWaitState === undefined ? "hold" : "static-ci-wait";
}

/** PR activity and policy a reviewer wait was found under (see {@link PrTracking.approvalWaits}). */
function approvalWaitKey(pr: AutoMergePolledPr, policyFingerprint: string | undefined): string {
  return JSON.stringify([pr.updated_at ?? null, policyFingerprint ?? null]);
}

/** Whether a PR in a static CI wait's backoff still has that wait's head, state, and policy. */
function staticCiWaitUnchanged(
  state: PrTracking,
  previous: PrTracking | undefined,
  pr: AutoMergePolledPr,
  policyFingerprint: string | undefined,
): boolean {
  return (
    state === previous &&
    state.staticCiWaitState === (pr.mergeable_state ?? "") &&
    state.staticCiWaitPolicy === policyFingerprint
  );
}

/**
 * Re-check delay after a `waiting` outcome; tracks static CI waits
 * (`no-checks`, `no-passing`, `failing`) on the head, whose delay doubles up to
 * {@link STATIC_CI_WAIT_MAX_BACKOFF_MS}, and reviewer waits, which back off the same way.
 */
function waitingBackoffMs(
  state: PrTracking,
  result: AutoMergeResult,
  mergeableState: string,
  policyFingerprint: string | undefined,
  waitKey: string,
): number {
  state.approvalWaits = result.approvalWait ? (state.approvalWaits ?? 0) + 1 : undefined;
  state.approvalWaitKey = result.approvalWait ? waitKey : undefined;
  const staticCiWait =
    result.ciWaitProblem === "no-checks" ||
    result.ciWaitProblem === "no-passing" ||
    result.ciWaitProblem === "failing";
  state.staticCiWaits = staticCiWait ? (state.staticCiWaits ?? 0) + 1 : 0;
  state.staticCiWaitState = staticCiWait ? mergeableState : undefined;
  state.staticCiWaitPolicy = staticCiWait ? policyFingerprint : undefined;
  const repeats = state.approvalWaits ?? (staticCiWait ? state.staticCiWaits : 0);
  if (!repeats) return WAITING_BACKOFF_MS;
  return Math.min(WAITING_BACKOFF_MS * 2 ** (repeats - 1), STATIC_CI_WAIT_MAX_BACKOFF_MS);
}

/**
 * GitHub holds the PR for something other than its checks: wait for the
 * state to change (or the finding to age) instead of re-evaluating every
 * backoff. Unread checks are not a finding: the next backoff retries.
 */
function recordNonCiHold(
  state: PrTracking,
  result: AutoMergeResult,
  mergeableState: string,
  finishedAt: number,
): void {
  const held =
    CI_HELD_STATES.has(mergeableState) &&
    result.outcome === "waiting" &&
    !result.ciWait &&
    !result.ciChecksUnread;
  state.nonCiHold = held ? mergeableState : undefined;
  state.nonCiHoldAt = held ? finishedAt : undefined;
  state.nonCiHolds = held ? (state.nonCiHolds ?? 0) + 1 : 0;
}

/**
 * Not a draft, not a fork, and (for a teammate's PR) still team-authored on
 * the fresh payload: the open-PR list entry can be stale.
 */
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

/** One PR the watcher considers this pass. */
interface WatchedPr {
  repo: string;
  prNumber: number;
  /** A teammate's PR (`auto_merge_team_prs`), not one the agent opened. */
  team: boolean;
}

/** Last open-PR list of a team-PR repo (304 reuse). */
interface TeamPrList {
  etag?: string;
  items: PolledPrListItem[];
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
  /** Open-PR lists per team-PR repo (lowercased slug). */
  private readonly teamPrLists = new Map<string, TeamPrList>();
  /** Team-PR repos whose list sits at the page-size cap (warned once). */
  private readonly teamPrCapWarned = new Set<string>();
  /** Team-PR repos whose open-PR list returned 404 (warned once until it reads again). */
  private readonly teamPrGoneWarned = new Set<string>();
  /** Last logged team-PR scope, so enable/disable changes log once. */
  private teamPrScope = "";

  constructor(options: AutoMergeWatcherOptions) {
    this.options = options;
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
   * decisions still apply, so a decided PR is not re-evaluated.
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

  /** One pass over all watched PRs; skipped while a pass is running. */
  async tick(): Promise<void> {
    if (this.busy || !this.options.enabled()) return;
    this.busy = true;
    const force = this.forceNextPass;
    this.forceNextPass = false;
    try {
      const watched: WatchedPr[] = this.options.workerState
        .listOpenAgentPrs()
        .map((pr) => ({ repo: pr.repo, prNumber: pr.prNumber, team: false }));
      const ownKeys = new Set(watched.map((pr) => `${pr.repo.toLowerCase()}#${pr.prNumber}`));
      watched.push(...(await this.discoverTeamPrs(ownKeys)));
      const keys = new Set(watched.map((pr) => `${pr.repo.toLowerCase()}#${pr.prNumber}`));
      for (const key of this.tracking.keys()) {
        if (!keys.has(key)) this.tracking.delete(key);
      }
      for (const pr of watched) {
        // A live disable takes effect between PRs, not only between ticks.
        if (!this.options.enabled()) break;
        try {
          await this.pollPr(pr.repo, pr.prNumber, force, pr.team);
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

  /** Team-PR repos active this pass; logs scope changes and prunes stale lists. */
  private teamPrReposThisPass(): string[] {
    const bySlug = new Map<string, string>();
    if (this.options.listOpenPullRequests && this.options.teamPrRepos) {
      for (const repo of this.options.teamPrRepos()) {
        if (!bySlug.has(repo.toLowerCase())) bySlug.set(repo.toLowerCase(), repo);
      }
    }
    const active = new Set(bySlug.keys());
    const label = [...active].sort().join(", ");
    if (label !== this.teamPrScope) {
      console.log(
        label
          ? `🌐 [${this.name}] auto-merge of team PRs enabled on: ${label}`
          : `🌐 [${this.name}] auto-merge of team PRs disabled`,
      );
      this.teamPrScope = label;
    }
    for (const repo of this.teamPrLists.keys())
      if (!active.has(repo)) this.teamPrLists.delete(repo);
    for (const warned of [this.teamPrCapWarned, this.teamPrGoneWarned]) {
      for (const repo of warned) if (!active.has(repo)) warned.delete(repo);
    }
    return [...bySlug.values()];
  }

  /**
   * Teammates' open PRs in opted-in repos (`auto_merge_team_prs`): same-repo,
   * non-draft, team-authored, and not already one of the agent's own PRs.
   * A repo whose list cannot be read contributes nothing this pass.
   */
  private async discoverTeamPrs(ownKeys: ReadonlySet<string>): Promise<WatchedPr[]> {
    const list = this.options.listOpenPullRequests;
    const repos = this.teamPrReposThisPass();
    if (!list || repos.length === 0) return [];
    const found: WatchedPr[] = [];
    for (const repo of repos) {
      const repoKey = repo.toLowerCase();
      const cached = this.teamPrLists.get(repoKey);
      let items: PolledPrListItem[];
      try {
        const result = await list(repo, cached?.etag);
        if (result.gone) {
          this.teamPrLists.delete(repoKey);
          if (this.teamPrGoneWarned.has(repoKey)) continue;
          this.teamPrGoneWarned.add(repoKey);
          console.warn(
            `⚠️  [${this.name}] GitHub returned 404 listing open PRs on ${repo}; skipping ` +
              "team PRs there until access returns",
          );
          continue;
        }
        this.teamPrGoneWarned.delete(repoKey);
        if (result.notModified) {
          if (!cached) continue;
          items = cached.items;
        } else {
          if (!result.data) continue;
          items = result.data;
          this.teamPrLists.set(repoKey, { ...(result.etag ? { etag: result.etag } : {}), items });
          this.checkTeamPrPageCap(repo, items.length);
        }
      } catch (error) {
        if (isGitHubAuthError(error)) {
          this.warnAuthFailure(repo, error as Error);
        } else {
          console.warn(
            `⚠️  [${this.name}] listing open PRs on ${repo} failed: ${(error as Error).message}`,
          );
        }
        continue;
      }
      for (const item of items) {
        if (ownKeys.has(`${repoKey}#${item.number}`)) continue;
        const headRepo = item.head?.repo?.full_name;
        if (item.draft === true || (headRepo && headRepo.toLowerCase() !== repoKey)) continue;
        if (!isTeamAuthor(item.author_association)) continue;
        found.push({ repo, prNumber: item.number, team: true });
      }
    }
    return found;
  }

  /** Warn once while a team-PR repo's open-PR list sits at the page-size cap. */
  private checkTeamPrPageCap(repo: string, length: number): void {
    const repoKey = repo.toLowerCase();
    if (length < OPEN_PR_LIST_PAGE_SIZE) {
      this.teamPrCapWarned.delete(repoKey);
      return;
    }
    if (this.teamPrCapWarned.has(repoKey)) return;
    this.teamPrCapWarned.add(repoKey);
    console.warn(
      `⚠️  [${this.name}] ${repo}'s open-PR list hit the ${OPEN_PR_LIST_PAGE_SIZE}-PR page ` +
        "cap; open PRs past the first page are not considered for team-PR auto-merge",
    );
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

  private async pollPr(repo: string, prNumber: number, force = false, team = false): Promise<void> {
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

    const headSha = pr.head.sha;
    const state: PrTracking =
      previous && previous.headSha === headSha
        ? previous
        : { headSha, headSeenAt: now, failures: 0, nextAttemptAt: 0 };
    if (!fetched.notModified) {
      state.etag = fetched.etag;
      state.cached = pr;
    }
    this.tracking.set(key, state);
    const policyFingerprint = this.options.policyFingerprint?.(repo);
    // Static CI and reviewer waits back off long: only a new head, a new
    // state (CI) or PR activity (reviewers), or a policy change ends it early.
    const waitKey = approvalWaitKey(pr, policyFingerprint);
    if (
      (backoff === "static-ci-wait" &&
        staticCiWaitUnchanged(state, previous, pr, policyFingerprint)) ||
      (backoff === "approval-wait" && state === previous && state.approvalWaitKey === waitKey)
    ) {
      return;
    }

    if (!eligiblePr(repo, pr, team)) return;
    if (this.skipStacked(repo, prNumber, pr, team)) return;
    const mergeableState = pr.mergeable_state ?? "";
    if (!evaluableState(state, mergeableState, force, now)) return;
    const quietMs = (this.options.quietSeconds ?? DEFAULT_AUTO_MERGE_QUIET_SECONDS) * 1000;
    if (!force && now - state.headSeenAt < quietMs) return;
    const decisionKeys = this.undecidedKeys(repo, prNumber, headSha, policyFingerprint);
    if (!decisionKeys) return;

    await this.evaluate(
      { repo, prNumber, team },
      state,
      decisionKeys,
      mergeableState,
      policyFingerprint,
      waitKey,
    );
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
  ): [head: string, pr: string] | null {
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

  private async evaluate(
    target: WatchedPr,
    state: PrTracking,
    decisionKeys: [head: string, pr: string],
    mergeableState: string,
    policyFingerprint: string | undefined,
    waitKey: string,
  ): Promise<void> {
    const { repo, prNumber, team } = target;
    const runId = this.beginRun(repo, prNumber);
    // The run row exists before the check is admitted: until the supervisor
    // grants the repo's slot it is waiting, not evaluating.
    this.recordStep(runId, AUTO_MERGE_WAITING_STEP);
    const maxAttempts = this.options.maxAttempts ?? DEFAULT_AUTO_MERGE_MAX_ATTEMPTS;
    const previousCiWait = state.ciWaitRecorded;
    let result: AutoMergeResult;
    try {
      result = await this.options.mergePr(repo, prNumber, state.headSha, {
        lastAttempt: state.failures + 1 >= maxAttempts,
        onStart: () => this.recordStep(runId, AUTO_MERGE_CHECK_STEP),
        ...(runId !== null ? { runId } : {}),
        ...(previousCiWait !== undefined ? { ciWaitPosted: previousCiWait } : {}),
        ...(team ? { team: true } : {}),
      });
    } catch (error) {
      // A full disk says nothing about the PR: retry it later instead of
      // spending its attempts.
      const outOfSpace = (error as NodeJS.ErrnoException).code === "ENOSPC";
      result = {
        outcome: outOfSpace ? "deferred" : "failed",
        message: (error as Error).message,
        reviewed: false,
      };
    }
    // Any other result may have changed the status comment, so the next
    // CI wait is posted again. Unread checks change nothing on the PR: the
    // posted wait stays recorded so a later pass can replace it.
    const currentCiWait = result.ciWait
      ? ciWaitKey(result.ciWaitProblem, result.message)
      : undefined;
    state.ciWaitRecorded = result.ciWait
      ? currentCiWait
      : result.ciChecksUnread
        ? previousCiWait
        : undefined;
    const label = `${repo}#${prNumber}`;
    const finishedAt = this.now();
    recordNonCiHold(state, result, mergeableState, finishedAt);
    // The PR key is recorded only when the agent review ran (that is what
    // skipping later heads saves), and whatever `recheckOnPush` is, so
    // turning it off later also skips PRs reviewed while it was on.
    const markDecided = () => {
      const [headKey, prKey] = decisionKeys;
      this.options.queue.markProcessed(AUTO_MERGE_SOURCE, headKey);
      if (result.reviewed) this.options.queue.markProcessed(AUTO_MERGE_SOURCE, prKey);
    };

    if (result.outcome !== "waiting") {
      state.staticCiWaitState = undefined;
      state.approvalWaits = undefined;
    }
    switch (result.outcome) {
      case "merged":
        if (team) {
          markDecided();
          break;
        }
        // Record the merge now instead of waiting for the next state poll,
        // so the dashboard's merged list reflects it immediately.
        this.options.workerState.markAgentPrClosed(repo, prNumber, "merged", {
          mergedAt: finishedAt,
        });
        markDecided();
        break;
      case "would-merge":
      case "rejected":
      case "skipped":
        markDecided();
        break;
      case "waiting":
        state.nextAttemptAt =
          finishedAt + waitingBackoffMs(state, result, mergeableState, policyFingerprint, waitKey);
        break;
      case "deferred":
        // Not an attempt: wait for the quota's reset (never less than the
        // floor), then evaluate this head again.
        state.nextAttemptAt = Math.max(finishedAt + DEFERRED_BACKOFF_MS, result.retryAt ?? 0);
        break;
      case "failed": {
        state.failures += 1;
        if (state.failures >= maxAttempts) {
          console.warn(
            `⛔ [${this.name}] ${label} auto-merge failed ${state.failures} time(s); ` +
              "giving up until new commits land",
          );
          // A failure is not a decision: only this head is given up on, so a
          // later commit can still get one real review.
          this.options.queue.markProcessed(AUTO_MERGE_SOURCE, decisionKeys[0]);
        } else {
          state.nextAttemptAt =
            finishedAt +
            Math.min(FAILURE_BACKOFF_BASE_MS * 2 ** (state.failures - 1), FAILURE_BACKOFF_MAX_MS);
        }
        break;
      }
    }

    const icon =
      result.outcome === "merged"
        ? "🔀"
        : result.outcome === "rejected"
          ? "🛑"
          : result.outcome === "failed"
            ? "⚠️ "
            : "ℹ️ ";
    if (result.outcome !== "waiting" || this.options.verbose) {
      console.log(`${icon} [${this.name}] ${label} ${result.outcome}: ${result.message}`);
    }
    this.endRun(runId, result, currentCiWait !== undefined && previousCiWait === currentCiWait);
  }

  /** Open an in-progress run so the dashboard shows the evaluation live. */
  private beginRun(repo: string, prNumber: number): number | null {
    const { runStore } = this.options;
    if (!runStore) return null;
    try {
      const harness = this.options.harness?.(repo);
      return runStore.createRun({
        origin: "auto_merge",
        repo,
        prNumber,
        prUrl: `https://github.com/${repo}/pull/${prNumber}`,
        ...(harness ? { harness } : {}),
      });
    } catch (error) {
      console.warn(`⚠️  Run recording (auto-merge begin) failed: ${(error as Error).message}`);
      return null;
    }
  }

  /** Best-effort step marker on the open run. */
  private recordStep(runId: number | null, step: string): void {
    const { runStore } = this.options;
    if (!runStore?.startStep || runId === null) return;
    try {
      runStore.startStep(runId, step);
    } catch (error) {
      console.warn(`⚠️  Run recording (auto-merge step) failed: ${(error as Error).message}`);
    }
  }

  /** Keep decisions in the run list; drop "not ready yet" checks. */
  private endRun(runId: number | null, result: AutoMergeResult, repeatedCiWait: boolean): void {
    const { runStore } = this.options;
    if (!runStore || runId === null) return;
    try {
      if (result.outcome === "merged") {
        runStore.finishRun(runId, "succeeded", result.message);
      } else if (result.outcome === "rejected") {
        // The merge gate held the PR for a human: a routine review hold.
        runStore.finishRun(runId, "escalated", result.message, {
          failure: { outcomeClass: "review_hold", stage: "auto_merge" },
        });
      } else if (result.outcome === "failed") {
        runStore.finishRun(runId, "failed", result.message, {
          failure: failureFromError(result.message, "auto_merge"),
        });
      } else if (
        result.outcome === "waiting" &&
        result.ciWait &&
        result.ciWaitProblem !== "pending" &&
        !repeatedCiWait
      ) {
        // Left open with a status comment and the review label: show why on
        // the dashboard. Recorded as `escalated` ("handed to a human") like
        // other holds, so run counts include CI waits; the same head can
        // still merge later without new commits. Pending checks resolve on
        // their own: a quiet wait, not an escalation.
        runStore.finishRun(runId, "escalated", result.message, {
          failure: { outcomeClass: "review_hold", stage: "auto_merge" },
        });
      } else if (result.outcome === "deferred" && result.retryAt !== undefined) {
        // Visible as waiting on quota until the review resumes.
        runStore.finishRun(runId, "deferred", result.message);
      } else {
        runStore.discardRun(runId);
      }
    } catch (error) {
      console.warn(`⚠️  Run recording (auto-merge end) failed: ${(error as Error).message}`);
    }
  }
}
