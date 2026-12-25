/**
 * Auto-merge for the agent's own pull requests (`devintern auto-merge`).
 *
 * A PR is merged only after passing every gate, cheapest first:
 *
 * 0. Preconditions (always): open, not a draft, not a fork, GitHub reports
 *    it mergeable (`mergeable_state` `clean`/`has_hooks`), and no reviewer's
 *    latest review requests changes.
 * 1. Path policy (deterministic, `merge-gate.ts`): a deny-glob hit blocks the
 *    merge outright; a PR touching only safe globs (and no review glob)
 *    merges with no agent run.
 *    CI checks (`ci-checks.ts`) run right after the path classification,
 *    before any merge or agent run, because safe-path-only PRs may merge
 *    without a passing check: no check failing or pending, and (only for
 *    code PRs with `requireChecks`) at least one `success`. A repository
 *    without CI merges code PRs by default; `clean` alone would not tell
 *    "no checks" from "passed", which is what `requireChecks` is for.
 *    These waits are reported as the "Ready" gate.
 * 2. Agent review (optional): PRs that touch anything outside the safe globs,
 *    or any review glob, merge only on an explicit `"safe": true` verdict. A missing, malformed,
 *    or negative verdict never merges.
 *
 * The merge call is pinned to the evaluated head SHA, and the PR is
 * re-fetched right before it, so commits pushed during the review can never
 * ride along. Every "not yet" condition returns `waiting` without side
 * effects, except CI waits, which post the status comment and the review
 * label so a PR held by missing or red CI says so; the worker re-evaluates
 * later.
 */

import { changedLinesFromPr } from "../code-host/change-diff";
import { parseChangeRequestUrl } from "../code-host/index";
import type { PullRequestInfo, PullRequestMergeResult } from "../code-host/github/reviews-types";
import { ciChecksGate, ciHoldFromMergeableState } from "./auto-merge-ci-gate";
import { leaveOpen } from "./auto-merge-decision";
import type { GateContext, MergeDecision, StopDecision } from "./auto-merge-decision";
import { defaultGitHub } from "./auto-merge-github";
import { postStatus, reportDecision, syncLabel } from "./auto-merge-status";
import type { AutoMergeGitHub, AutoMergeOptions, AutoMergeResult } from "./auto-merge-types";
import { classifyChangedPaths } from "./merge-gate";
import { approvalFailure, outstandingChangeRequests } from "./merge-approvals";
import { reviewMergeSafety } from "./merge-safety-review";
import type { PathsToReview } from "./merge-safety-review";

export { CI_CHECKS_TIMEOUT_MS, ciWaitKey } from "./auto-merge-ci-gate";
export { AUTO_MERGE_OUTCOMES } from "./auto-merge-types";
export type {
  AutoMergeGitHub,
  AutoMergeOptions,
  AutoMergeOutcome,
  AutoMergePolicy,
  AutoMergeResult,
  PullRequestRefs,
} from "./auto-merge-types";
export { outstandingChangeRequests } from "./merge-approvals";
export {
  ensureBaseCommit,
  MAX_CHECKOUT_REVIEW_DIFF_CHARS,
  MAX_REVIEW_DIFF_CHARS,
  MERGE_SAFETY_REVIEW_LOG_LABEL,
} from "./merge-safety-review";

/**
 * `mergeable_state` values meaning "mergeable"; with no checks at all GitHub
 * still reports `clean`, so CI is checked separately (`ciChecksGate`).
 */
const MERGEABLE_STATES = new Set(["clean", "has_hooks"]);

/** Human explanation for a `mergeable_state` that is not ready. */
function describeMergeableState(state: string | undefined): string {
  switch (state) {
    case "dirty":
      return "the branch conflicts with its base";
    case "behind":
      return "the branch is behind its base";
    case "blocked":
      return "branch protection blocks the merge (required reviews or checks)";
    case "unstable":
      return "checks are failing or still running";
    case "draft":
      return "the pull request is a draft";
    default:
      return "GitHub is still computing mergeability";
  }
}

/** HTTP status embedded in a GitHub client error message, if any. */
function gitHubErrorStatus(error: unknown): number | undefined {
  const match = /GitHub API error \((\d{3})\)/.exec(
    error instanceof Error ? error.message : String(error),
  );
  return match ? Number(match[1]) : undefined;
}

type Precondition = Pick<AutoMergeResult, "outcome" | "message">;

/** Gate 0 without `mergeable_state`: open, not a fork, not a draft, head unchanged. */
function identityFailure(
  pr: PullRequestInfo,
  baseRepo: string,
  expectedHeadSha: string | undefined,
): Precondition | null {
  if (pr.state !== "open") return { outcome: "skipped", message: `PR is ${pr.state}` };
  if (pr.head.repo && pr.head.repo.full_name.toLowerCase() !== baseRepo.toLowerCase()) {
    return { outcome: "skipped", message: "fork PRs are never auto-merged" };
  }
  if (pr.draft) return { outcome: "waiting", message: describeMergeableState("draft") };
  if (expectedHeadSha && pr.head.sha !== expectedHeadSha) {
    return { outcome: "waiting", message: "PR head moved since it was checked" };
  }
  return null;
}

/** Gate 0's `mergeable_state` part; `null` means GitHub reports the PR mergeable. */
function mergeableStateFailure(pr: PullRequestInfo): Precondition | null {
  if (MERGEABLE_STATES.has(pr.mergeable_state ?? "")) return null;
  return { outcome: "waiting", message: describeMergeableState(pr.mergeable_state) };
}

/** Gate 0 on a freshly fetched PR; `null` means ready. */
function preconditionFailure(
  pr: PullRequestInfo,
  baseRepo: string,
  expectedHeadSha: string | undefined,
): Precondition | null {
  return identityFailure(pr, baseRepo, expectedHeadSha) ?? mergeableStateFailure(pr);
}

/** Paths that passed the path policy: safe-only, or what the agent reviews. */
type PathsAdmitted = { kind: "safe" } | ({ kind: "review" } & PathsToReview);

/**
 * Path part of gate 1: a final rejection (deny path, unevaluable, or code
 * paths with agent review disabled) or what the rest of the gates check.
 * Runs before any CI wait, so a PR that can never merge automatically gets
 * its rejection instead of a (retried) CI wait.
 */
async function pathGate(ctx: GateContext): Promise<StopDecision | PathsAdmitted> {
  const { options, github, pr } = ctx;
  const { policy } = options;

  const files = await github.listFiles();
  if (pr.changed_files !== undefined && files.length < pr.changed_files) {
    const detail = `GitHub listed only ${files.length} of ${pr.changed_files} changed files`;
    return leaveOpen(`${detail}; too large to evaluate`, { kind: "not-evaluable", detail });
  }
  const classification = classifyChangedPaths(
    files.map((file) => ({ path: file.filename, previousPath: file.previous_filename })),
    policy,
  );
  if (classification.kind === "denied") {
    const { path, pattern } = classification;
    return leaveOpen(`${path} matches deny pattern ${pattern}`, { kind: "denied", path, pattern });
  }
  if (classification.kind === "invalid") {
    return leaveOpen(classification.reason, {
      kind: "not-evaluable",
      detail: classification.reason,
    });
  }
  if (classification.kind === "safe") return { kind: "safe" };
  const { outside, reviewMatches } = classification;
  // A review-path match goes to its own prompt list, even if it is also outside the safe paths.
  const outsideSafe = outside.filter((path) => !reviewMatches.includes(path));
  // With review disabled a code PR can never merge automatically.
  if (!policy.review) {
    return leaveOpen(
      `${outside.length} changed path(s) need review (e.g. ${outside[0]}) ` +
        "and agent review is disabled",
      { kind: "outside-safe-paths", paths: outsideSafe, reviewPathMatches: reviewMatches },
    );
  }
  return { kind: "review", files, outsideSafe, reviewMatches };
}

/** Gates 1 (path policy, then CI checks) and 2 (agent review). */
async function decideMerge(ctx: GateContext): Promise<MergeDecision> {
  const paths = await pathGate(ctx);
  if (paths.kind === "stop") return paths;
  const ci = await ciChecksGate(ctx, paths.kind === "safe");
  if (!("ready" in ci)) return ci;
  if (paths.kind === "safe") {
    const reason = "every change is inside the configured safe paths";
    console.log(`✅ ${ctx.baseRepo}#${ctx.prNumber}: ${reason}; no agent review needed`);
    return { kind: "merge", reason, viaReview: false, reviewed: false };
  }
  return reviewMergeSafety(ctx, paths, ci);
}

/** Re-check, merge pinned to the evaluated head, and announce it. */
async function mergeAtHead(
  ctx: GateContext,
  decision: Extract<MergeDecision, { kind: "merge" }>,
): Promise<Pick<AutoMergeResult, "outcome" | "message" | "approvalWait" | "changedLines">> {
  const { options, github, baseRepo, pr } = ctx;
  const { policy, dryRun = false, verbose = false } = options;
  const message = decision.viaReview ? `agent review: ${decision.reason}` : decision.reason;

  // Re-check right before merging: the review can take minutes.
  const stale = preconditionFailure(await github.getPullRequest(), baseRepo, pr.head.sha);
  if (stale) return stale;
  const unapproved = await approvalFailure(policy, github);
  if (unapproved) return unapproved;
  if (dryRun) return { outcome: "would-merge", message };

  let merge: PullRequestMergeResult;
  try {
    merge = await github.merge(pr.head.sha, policy.method);
  } catch (error) {
    const status = gitHubErrorStatus(error);
    if (status === 409) return { outcome: "waiting", message: "PR head moved before the merge" };
    if (status === 405) {
      return {
        outcome: "waiting",
        message: `GitHub refused the merge: ${(error as Error).message}`,
      };
    }
    throw error;
  }
  if (!merge.merged) {
    return {
      outcome: "failed",
      message: `GitHub did not merge the PR: ${merge.message ?? "no reason given"}`,
    };
  }
  await postStatus(ctx, {
    kind: "merged",
    method: policy.method,
    headSha: pr.head.sha,
    ...(decision.viaReview ? { agentReason: decision.reason } : {}),
  });
  await syncLabel(ctx, policy.mergedLabel, true);
  if (verbose) console.log(`   merge commit ${merge.sha ?? "(unknown)"}`);
  return { outcome: "merged", message, changedLines: changedLinesFromPr(pr) };
}

/**
 * Gate 0 up to `mergeable_state`: PR identity, then reviewers' change
 * requests, then required approvals. `null` means none of them holds the PR.
 */
async function eligibilityFailure(
  github: AutoMergeGitHub,
  pr: PullRequestInfo,
  baseRepo: string,
  options: AutoMergeOptions,
): Promise<AutoMergeResult | null> {
  const notReady = identityFailure(pr, baseRepo, options.expectedHeadSha);
  if (notReady) return { ...notReady, reviewed: false };
  const blockers = outstandingChangeRequests(await github.listReviews());
  if (blockers.length > 0) {
    return {
      outcome: "waiting",
      message: `changes requested by ${blockers.join(", ")}`,
      reviewed: false,
      approvalWait: true,
    };
  }
  const unapproved = await approvalFailure(options.policy, github);
  return unapproved ? { ...unapproved, reviewed: false } : null;
}

/** The result reported for a decision that stops short of merging. */
function stopResult(decision: StopDecision): AutoMergeResult {
  return {
    outcome: decision.outcome,
    message: decision.message,
    reviewed: decision.reviewed,
    ...(decision.ciWait ? { ciWait: true } : {}),
    ...(decision.ciWaitProblem ? { ciWaitProblem: decision.ciWaitProblem } : {}),
  };
}

/**
 * Evaluate one PR against the auto-merge gates and merge it when all pass.
 *
 * @param prUrl - GitHub pull request URL
 * @param options - Policy and injected dependencies
 */
export async function autoMergePr(
  prUrl: string,
  options: AutoMergeOptions,
): Promise<AutoMergeResult> {
  const identity = parseChangeRequestUrl(prUrl, {
    gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
  });
  if (!identity) throw new Error(`Not a supported pull-request URL: ${prUrl}`);
  if (identity.provider !== "github") {
    return {
      outcome: "skipped",
      message: `auto-merge supports GitHub pull requests only (got ${identity.provider})`,
      reviewed: false,
    };
  }
  const baseRepo = identity.projectPath;
  const [owner = "", repo = ""] = baseRepo.split("/");
  const prNumber = identity.number;
  const github = options.github ?? defaultGitHub(owner, repo, prNumber);

  // Gate 0: preconditions.
  const pr = await github.getPullRequest();
  const ineligible = await eligibilityFailure(github, pr, baseRepo, options);
  if (ineligible) return ineligible;

  const ctx: GateContext = { options, github, baseRepo, prNumber, pr };
  const notMergeable = mergeableStateFailure(pr);
  let decision: MergeDecision;
  if (notMergeable) {
    const { hold, checksRead } = await ciHoldFromMergeableState(ctx);
    if (!hold) {
      // The checks no longer explain the hold (e.g. they passed, but a
      // required approval still blocks): replace the CI wait the PR shows.
      if (checksRead && options.ciWaitPosted !== undefined) {
        await postStatus(ctx, {
          kind: "github-hold",
          headSha: pr.head.sha,
          detail: notMergeable.message,
        });
      }
      return { ...notMergeable, reviewed: false, ...(checksRead ? {} : { ciChecksUnread: true }) };
    }
    // A rejection on the changed paths is final and wins over the CI wait,
    // as in decideMerge. Safe-only PRs need no passing check, which the
    // hold (failing or pending checks only) already respects.
    const paths = await pathGate(ctx);
    decision = paths.kind === "stop" ? paths : hold;
  } else {
    decision = await decideMerge(ctx);
  }
  const result: AutoMergeResult =
    decision.kind === "stop"
      ? stopResult(decision)
      : { ...(await mergeAtHead(ctx, decision)), reviewed: decision.reviewed };
  await reportDecision(ctx, decision, result);
  return result;
}
