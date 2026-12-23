/**
 * Per-head retry state of the auto-merge watcher: what each watched PR's head
 * is waiting for, how long it is left alone, and what ends that wait early.
 * The watcher (`./auto-merge-watcher`) fetches PRs and runs the checks; this
 * module only decides when a head is due again.
 */

import { ciWaitKey } from "../review/auto-merge";
import type { AutoMergeResult } from "../review/auto-merge";
import type { ConditionalResult, PolledPr } from "../review/agent-pr-reconciler";

/** PR fields the precheck reads. */
export interface AutoMergePolledPr extends PolledPr {
  draft?: boolean;
  /** ISO timestamp GitHub bumps on any PR activity, including a submitted review. Untrusted. */
  updated_at?: unknown;
}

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

export interface PrTracking {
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

/** What a PR looked like when its head was checked; a wait stands while these hold. */
export interface HeadConditions {
  mergeableState: string;
  policyFingerprint: string | undefined;
  /** PR activity and policy a reviewer wait is found under (see {@link PrTracking.approvalWaits}). */
  approvalWaitKey: string;
}

export function headConditions(
  pr: AutoMergePolledPr,
  policyFingerprint: string | undefined,
): HeadConditions {
  return {
    mergeableState: pr.mergeable_state ?? "",
    policyFingerprint,
    approvalWaitKey: JSON.stringify([pr.updated_at ?? null, policyFingerprint ?? null]),
  };
}

/** Tracking for the fetched head: the previous state, or a fresh one after a push. */
export function trackHead(
  previous: PrTracking | undefined,
  headSha: string,
  pr: AutoMergePolledPr,
  fetched: ConditionalResult<AutoMergePolledPr>,
  now: number,
): PrTracking {
  const state: PrTracking =
    previous && previous.headSha === headSha
      ? previous
      : { headSha, headSeenAt: now, failures: 0, nextAttemptAt: 0 };
  if (!fetched.notModified) {
    state.etag = fetched.etag;
    state.cached = pr;
  }
  return state;
}

/**
 * Whether a PR in `mergeableState` is evaluated: ready, or held by GitHub
 * and not already found held for a non-CI reason in this state. A state
 * change, or the finding aging past {@link NON_CI_HOLD_RECHECK_MS}, clears it.
 */
export function evaluableState(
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

/** Backoff a PR is in before it is fetched (see {@link retryBackoff}). */
type RetryBackoff = "none" | "hold" | "static-ci-wait" | "approval-wait";

/**
 * Retry backoff for a PR before it is fetched: `hold` skips it, a
 * `static-ci-wait` or `approval-wait` still fetches it (a conditional GET) so
 * a change ends the long backoff early (see {@link waitStillHolds}).
 */
export function retryBackoff(
  previous: PrTracking | undefined,
  force: boolean,
  now: number,
): RetryBackoff {
  if (force || !previous || previous.nextAttemptAt <= now) return "none";
  if (previous.approvalWaits) return "approval-wait";
  return previous.staticCiWaitState === undefined ? "hold" : "static-ci-wait";
}

/**
 * Whether a fetched PR is still in the long backoff it was found in. Static CI
 * and reviewer waits back off long: only a new head, a new state (CI) or PR
 * activity (reviewers), or a policy change ends it early.
 */
export function waitStillHolds(
  backoff: RetryBackoff,
  previous: PrTracking | undefined,
  state: PrTracking,
  conditions: HeadConditions,
): boolean {
  if (state !== previous) return false;
  if (backoff === "static-ci-wait") {
    return (
      state.staticCiWaitState === conditions.mergeableState &&
      state.staticCiWaitPolicy === conditions.policyFingerprint
    );
  }
  return backoff === "approval-wait" && state.approvalWaitKey === conditions.approvalWaitKey;
}

/**
 * Re-check delay after a `waiting` outcome; tracks static CI waits
 * (`no-checks`, `no-passing`, `failing`) on the head, whose delay doubles up to
 * {@link STATIC_CI_WAIT_MAX_BACKOFF_MS}, and reviewer waits, which back off the same way.
 */
export function waitingBackoffMs(
  state: PrTracking,
  result: AutoMergeResult,
  conditions: HeadConditions,
): number {
  state.approvalWaits = result.approvalWait ? (state.approvalWaits ?? 0) + 1 : undefined;
  state.approvalWaitKey = result.approvalWait ? conditions.approvalWaitKey : undefined;
  const staticCiWait =
    result.ciWaitProblem === "no-checks" ||
    result.ciWaitProblem === "no-passing" ||
    result.ciWaitProblem === "failing";
  state.staticCiWaits = staticCiWait ? (state.staticCiWaits ?? 0) + 1 : 0;
  state.staticCiWaitState = staticCiWait ? conditions.mergeableState : undefined;
  state.staticCiWaitPolicy = staticCiWait ? conditions.policyFingerprint : undefined;
  const repeats = state.approvalWaits ?? (staticCiWait ? state.staticCiWaits : 0);
  if (!repeats) return WAITING_BACKOFF_MS;
  return Math.min(WAITING_BACKOFF_MS * 2 ** (repeats - 1), STATIC_CI_WAIT_MAX_BACKOFF_MS);
}

/** Earliest re-check after a `deferred` outcome: the quota's reset, never less than the floor. */
export function deferredUntil(result: AutoMergeResult, finishedAt: number): number {
  return Math.max(finishedAt + DEFERRED_BACKOFF_MS, result.retryAt ?? 0);
}

/** Retry delay after the head's `failures`-th failed check. */
export function failureBackoffMs(failures: number): number {
  return Math.min(FAILURE_BACKOFF_BASE_MS * 2 ** (failures - 1), FAILURE_BACKOFF_MAX_MS);
}

/**
 * Remember the CI wait the PR now shows; returns whether it repeats the one
 * already recorded for this head.
 *
 * Any other result may have changed the status comment, so the next CI wait
 * is posted again. Unread checks change nothing on the PR: the posted wait
 * stays recorded so a later pass can replace it.
 */
export function recordCiWait(state: PrTracking, result: AutoMergeResult): boolean {
  if (!result.ciWait) {
    if (!result.ciChecksUnread) state.ciWaitRecorded = undefined;
    return false;
  }
  const previous = state.ciWaitRecorded;
  state.ciWaitRecorded = ciWaitKey(result.ciWaitProblem, result.message);
  return previous === state.ciWaitRecorded;
}

/**
 * GitHub holds the PR for something other than its checks: wait for the
 * state to change (or the finding to age) instead of re-evaluating every
 * backoff. Unread checks are not a finding: the next backoff retries.
 */
export function recordNonCiHold(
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
