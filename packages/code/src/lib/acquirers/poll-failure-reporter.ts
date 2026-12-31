/**
 * Failure policy for the review poller's GitHub requests: which errors reach
 * error tracking, which only warn, and how often a warning repeats.
 *
 * Credential failures are throttled per repo and per {@link PollStage} and
 * announced again once that same stage succeeds. The poller records each
 * tick's stage outcomes in a {@link TickStages}; the throttle state that
 * outlives a tick lives in {@link PollFailureReporter}.
 */

import { captureError } from "@devintern/utils";

import {
  describeGitHubAuthFailure,
  isGitHubAuthError,
  isGitHubTransientError,
} from "../code-host/github/github-errors";

/** Most often one throttled warning repeats: once per rolling hour. */
const WARN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Endpoint group a polling pass can fail on. Recovery is tracked per stage so
 * a successful metadata-only PR fetch cannot clear a reviews/comments throttle
 * that was never re-tested.
 */
export type PollStage = "pr-state" | "reviews" | "comments" | "write" | "open-prs";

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

/** Per-tick stage bookkeeping for credential-failure throttling. */
export interface TickStages {
  /** Stages that completed in this tick, per repo (union over its requests). */
  succeeded: Map<string, Set<PollStage>>;
  /** Stages that failed with a credential error in this tick, per repo. */
  failed: Map<string, Set<PollStage>>;
}

/** Add `stages` to `repo`'s entry in a per-tick stage map. */
export function recordStages(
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

function authKey(repo: string, stage: PollStage): string {
  return `${repo.toLowerCase()}\u0000${stage}`;
}

export class PollFailureReporter {
  /**
   * Per-repo/per-stage throttle state for permanent credential failures. Fleet
   * mode resolves a distinct token per repo, so a 403 in one repo must not
   * hide an unrelated 401 in another, and a write failure must not be silenced
   * by a read warning (or cleared by a successful read).
   */
  private authFailures = new Map<string, AuthFailureEntry>();
  /** Per-repo throttle for "404 may mean access lost" warnings. */
  private inaccessibleWarnAt = new Map<string, number>();

  constructor(
    private readonly logName: string,
    private readonly now: () => number,
  ) {}

  /** Drop throttle state for repos that no longer have anything watched. */
  forgetUnwatchedRepos(watchedRepos: ReadonlySet<string>): void {
    for (const [key, entry] of this.authFailures) {
      if (!watchedRepos.has(entry.repo)) this.authFailures.delete(key);
    }
    for (const repo of this.inaccessibleWarnAt.keys()) {
      if (!watchedRepos.has(repo)) this.inaccessibleWarnAt.delete(repo);
    }
  }

  /**
   * Shared failure policy for one polling request: credential errors warn
   * (throttled per repo/stage) without captureError, transient GitHub errors
   * only warn, anything else is captured and warned.
   */
  report(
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
        acquirer: this.logName,
        repo,
        prNumber,
        stage: stage === "open-prs" ? "list-open-prs" : "poll-pr",
      });
    }
    const target = prNumber === undefined ? repo : `${repo}#${prNumber}`;
    console.warn(
      `⚠️  [${this.logName}] ${stage === "open-prs" ? "listing open PRs on" : "polling"} ` +
        `${target} failed: ${(error as Error).message}`,
    );
  }

  private warnAuthFailure(
    repo: string,
    prNumber: number | undefined,
    error: Error,
    stage: PollStage,
  ): void {
    const key = authKey(repo, stage);
    const entry = this.authFailures.get(key) ?? {
      repo,
      stage,
      lastWarnAt: null,
      active: false,
    };
    entry.active = true;
    const now = this.now();
    if (entry.lastWarnAt !== null && now - entry.lastWarnAt < WARN_INTERVAL_MS) {
      this.authFailures.set(key, entry);
      return;
    }
    entry.lastWarnAt = now;
    this.authFailures.set(key, entry);
    console.warn(
      `⚠️  [${this.logName}] GitHub rejected the credential while ${POLL_STAGE_LABELS[stage]} ` +
        `on ${prNumber === undefined ? repo : `${repo}#${prNumber}`}: ` +
        `${error.message} ${describeGitHubAuthFailure(error, stage === "write" ? "comment" : "reviews")}`,
    );
  }

  /** Announce one stage's recovery and rearm that stage's throttle. */
  private noteAuthRecovery(repo: string, stage: PollStage): void {
    const key = authKey(repo, stage);
    const entry = this.authFailures.get(key);
    if (!entry?.active) return;
    this.authFailures.delete(key);
    console.log(
      `✅ [${this.logName}] GitHub credential accepted again for ${repo}; ` +
        `${POLL_STAGE_LABELS[stage]} recovered`,
    );
  }

  /**
   * Announce credentials that work again after this tick. Only a tick where
   * the same stage succeeded proves that stage's credential works again. A
   * metadata-only PR fetch must not clear a reviews/comments throttle it never
   * exercised, and one PR's failure must not mask another's success in the
   * same repo.
   */
  noteRecoveries(stages: TickStages): void {
    for (const [repo, succeeded] of stages.succeeded) {
      const failed = stages.failed.get(repo);
      for (const stage of succeeded) {
        if (failed?.has(stage)) continue;
        this.noteAuthRecovery(repo, stage);
      }
    }
  }

  /** GitHub returned 404 for one watched PR. */
  warnPrInaccessible(repo: string, prNumber: number): void {
    if (!this.claimInaccessibleWarning(repo)) return;
    console.warn(
      `⚠️  [${this.logName}] GitHub returned 404 for ${repo}#${prNumber}. ` +
        "The PR may still be open but inaccessible to this worker's GitHub credential; " +
        "keeping it watched. Check GITHUB_TOKEN access to this repository.",
    );
  }

  /** GitHub returned 404 for a repo's open-PR list. */
  warnRepoListInaccessible(repo: string): void {
    if (!this.claimInaccessibleWarning(repo)) return;
    console.warn(
      `⚠️  [${this.logName}] GitHub returned 404 listing open PRs on ${repo}; team-PR base sync ` +
        "is paused for it. Check GITHUB_TOKEN access to this repository.",
    );
  }

  /** Whether a 404 warning for `repo` is due; a `true` result starts the next interval. */
  private claimInaccessibleWarning(repo: string): boolean {
    const now = this.now();
    const lastWarnAt = this.inaccessibleWarnAt.get(repo);
    if (lastWarnAt !== undefined && now - lastWarnAt < WARN_INTERVAL_MS) return false;
    this.inaccessibleWarnAt.set(repo, now);
    return true;
  }
}
