/**
 * The contract of an auto-merge evaluation: the policy and injected
 * dependencies `autoMergePr` takes, and the result it reports. Shared by the
 * gates, the GitHub adapter, and the worker that schedules the evaluations.
 */

import type {
  PullRequestFile,
  PullRequestInfo,
  PullRequestMergeResult,
} from "../code-host/github/reviews-types";
import type { CiCheck, CiChecksProblem } from "./ci-checks";
import type { AutoMergeMethod, MergePathPolicy, MergeSafetyPolicy } from "./merge-gate";
import type { ProvenanceLookups } from "./task-provenance";

/** Full auto-merge policy for one repository. */
export interface AutoMergePolicy extends MergePathPolicy {
  /** Ask the agent about PRs that leave the safe paths (otherwise skip them). */
  review: boolean;
  method: AutoMergeMethod;
  /**
   * Label added to PRs left open for a human and removed when auto-merge
   * merges them. Unset or empty disables labeling.
   */
  reviewLabel?: string;
  /** Label added to PRs auto-merge merges; unset or empty disables labeling. */
  mergedLabel?: string;
  /**
   * `false` when the worker does not review a PR again after new commits
   * (`auto_merge_recheck_on_push = false`). Only changes the status
   * comment's wording; unset keeps the "checks again" wording.
   */
  recheckOnPush?: boolean;
  /** Merge-safety review strictness; unset means `strict`. */
  reviewPolicy?: MergeSafetyPolicy;
  /**
   * `auto_merge_require_checks`: a code PR needs at least one passing CI
   * check, so a commit with no checks waits. Unset means false: no checks
   * is the repository's choice and does not block. Failing or pending
   * checks block either way.
   */
  requireChecks?: boolean;
  /**
   * Operator-written review rules (`auto_merge_review_instructions`),
   * appended in a marked section that can only add restrictions.
   */
  reviewInstructions?: string;
  /** Wait for the base branch's required reviews (see `merge-approvals.ts`). */
  requireApproval?: boolean;
  /** `custom` policy: inline rubric text (`auto_merge_rules`). */
  rules?: string;
  /**
   * `custom` policy: absolute path of the rubric file
   * (`auto_merge_rules_file`), read on every review.
   */
  rulesFile?: string;
}

/**
 * - `merged` / `would-merge` (dry run): every gate passed.
 * - `rejected`: a gate said no for this head SHA; terminal until new commits.
 * - `waiting`: not ready yet (CI, draft, review requested, head moved).
 * - `skipped`: never applicable (closed, fork, unsupported host).
 * - `failed`: an error; retried with a cap.
 * - `deferred`: agent usage limit; retried later.
 */
export type AutoMergeOutcome =
  | "merged"
  | "would-merge"
  | "rejected"
  | "waiting"
  | "skipped"
  | "failed"
  | "deferred";

export const AUTO_MERGE_OUTCOMES: readonly AutoMergeOutcome[] = [
  "merged",
  "would-merge",
  "rejected",
  "waiting",
  "skipped",
  "failed",
  "deferred",
];

export interface AutoMergeResult {
  outcome: AutoMergeOutcome;
  message: string;
  /** Whether the agent review ran (tokens were spent). */
  reviewed: boolean;
  /** `deferred` on an agent usage limit: when the quota returns (ms epoch). */
  retryAt?: number;
  /**
   * `waiting` on the head commit's CI checks: the PR got a status comment
   * and the review label, and is checked again on the same commit.
   */
  ciWait?: boolean;
  /** With {@link AutoMergeResult.ciWait}: which CI problem the PR waits on. */
  ciWaitProblem?: CiChecksProblem;
  /**
   * `waiting` on an `unstable`/`blocked` state whose CI checks could not be
   * read, so whether the checks are the hold is unknown (retry soon).
   */
  ciChecksUnread?: boolean;
  /** `waiting` on reviewers (changes requested, or required approval missing): the worker backs off. */
  approvalWait?: boolean;
  /** `merged`: lines the PR added plus removed, when GitHub reported them. */
  changedLines?: number;
}

/** GitHub operations on one PR (injected for tests). */
export interface AutoMergeGitHub {
  getPullRequest(): Promise<PullRequestInfo>;
  listFiles(): Promise<PullRequestFile[]>;
  listReviews(): Promise<Array<{ state: string; user: { login: string } | null }>>;
  /** GitHub's `reviewDecision` (`null`: no review required); throws when unreadable. */
  getReviewDecision(): Promise<string | null>;
  getDiff(): Promise<string>;
  /** Every check run and legacy commit status on `sha`; throws when it cannot read them all. */
  listCiChecks(sha: string): Promise<CiCheck[]>;
  merge(sha: string, method: AutoMergeMethod): Promise<PullRequestMergeResult>;
  /** Create or edit the PR's auto-merge status comment. */
  upsertStatusComment(body: string): Promise<void>;
  /** Add a label to the PR (GitHub creates a missing label). */
  addLabel(label: string): Promise<void>;
  /** Remove a label from the PR; absent labels are not an error. */
  removeLabel(label: string): Promise<void>;
}

export interface AutoMergeOptions {
  policy: AutoMergePolicy;
  /** Head SHA the worker's precheck saw; a different head means `waiting`. */
  expectedHeadSha?: string;
  /** Evaluate every gate (including the agent review) but do not merge. */
  dryRun?: boolean;
  /**
   * This is the head's final allowed attempt (the worker gives up after it):
   * a failure is stated on the PR instead of ending silently.
   */
  lastAttempt?: boolean;
  /** Skip PR comments (tests). */
  noComment?: boolean;
  /**
   * `ciWaitKey` (`auto-merge-ci-gate.ts`) of the CI wait this head's status comment already
   * shows (from the worker's previous check): the same wait again skips
   * re-posting it.
   */
  ciWaitPosted?: string;
  /** Time limit for reading the head commit's CI checks (default `CI_CHECKS_TIMEOUT_MS`). */
  ciChecksTimeoutMs?: number;
  verbose?: boolean;
  /** Source repository directory for the review worktree. */
  cwd?: string;
  github?: AutoMergeGitHub;
  /**
   * Agent runner (tests); defaults to the shared review agent. The verdict
   * is parsed from `stdout`, which falls back to `output` when absent.
   */
  agentRunner?: (
    prompt: string,
    workDir: string,
    verbose: boolean,
  ) => Promise<{ success: boolean; output: string; stdout?: string }>;
  /** Where the PR's task came from (tests); defaults to the workspace database. */
  provenanceLookups?: ProvenanceLookups;
  /** Review checkout (tests); defaults to the branch-scoped review worktree. */
  worktree?: {
    prepare(
      branch: string,
    ): Promise<{ success: boolean; path?: string; error?: string; inUse?: boolean }>;
    remove(path: string): Promise<void>;
    installsDependencies?: boolean; // `prepare` installs dependencies; only changes the prompt
  };
  /**
   * Make the PR's base commit available in the review checkout (tests);
   * defaults to `ensureBaseCommit`. Used only for diffs too large to
   * inline in the prompt.
   */
  baseCommit?: (
    workDir: string,
    base: PullRequestRefs,
  ) => Promise<{ success: boolean; error?: string }>;
}

/** Base and head of a pull request, as validated commit SHAs. */
export interface PullRequestRefs {
  baseRef: string;
  baseSha: string;
  headSha: string;
}
