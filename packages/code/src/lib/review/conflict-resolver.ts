/**
 * Merge-conflict resolution for the agent's own PRs, plus teammates' PRs in
 * repos opted into team-PR base sync (`sync_team_prs = true`).
 *
 * When a watched PR falls behind its base and GitHub reports it conflicting
 * (`mergeable_state: "dirty"`), the worker merges the base branch into the PR
 * branch inside the review worktree. A clean merge is committed and pushed
 * directly; a conflicted merge hands the conflicted files to the agent to
 * resolve, then verifies nothing is left unmerged and no conflict markers remain
 * before pushing.
 *
 * Landing the fix is verified, not assumed: after a successful push the PR is
 * re-fetched (bounded window) to confirm GitHub sees the merge commit and no
 * longer reports conflicts, transient push rejections trigger a bounded
 * refresh-and-retry of the merge+push, and every failure path posts a comment
 * on the PR so a silent dead-end is impossible.
 *
 * Guardrails: automatic runs only reach PRs the review poller selects — the
 * agent's own PRs (its watch list) and, per opted-in repo, open non-draft
 * same-repo PRs by team members (`author_association` OWNER/MEMBER/
 * COLLABORATOR/MAINTAIN, run only under an explicit agent sandbox); fork
 * PRs are skipped, and pushes are never forced — retries
 * always build on top of whatever is actually published, so a human push
 * that lands mid-resolution is incorporated rather than fought.
 *
 * Idempotency: the push is the only remote mutation, and every attempt
 * rebuilds it from a freshly fetched remote tip (`prepareReviewWorktree`
 * resets the branch to `origin/<branch>`) then pushes fast-forward-only. So
 * re-running after an interruption at any point converges on the same
 * published state: before the merge the merge is recomputed; after a local
 * commit but before the push the local work is discarded and rebuilt; after
 * the push the merge is already an ancestor of the branch tip, so
 * `attemptMerge` reports "already up to date" and returns `skipped`
 * without re-running the agent or re-writing the remote. The expected-head
 * lease and the non-fast-forward checks in `Utils.pushCurrentBranch` are the
 * explicit guards that keep a concurrent human push from being overwritten.
 *
 * Cancellation: `resolve-conflicts` installs no SIGINT/SIGTERM handler (the
 * entry point registers its own only after subcommand dispatch returns), so a
 * signal kills the process outright. Nothing further is pushed or commented,
 * and no cleanup runs. Adding a handler would need guards before those steps.
 *
 * This module orchestrates the attempts; the steps live in
 * `conflict-merge.ts` (merge and agent resolution), `conflict-markers.ts`
 * (leftover marker check), `conflict-push.ts`
 * (push, hook fixes, verification), `conflict-dependencies.ts` (reinstalls),
 * `conflict-prompts.ts`, and `conflict-comments.ts`.
 */

import { assertCurrentGitLabOrigin } from "../code-host/change-origin";
import type { ChangeRequestIdentity } from "../code-host/index";
import { parseChangeRequestUrl } from "../code-host/index";
import type { PullRequestInfo } from "../code-host/github/reviews-types";
import { Utils } from "../utils";
import { runAgent } from "./address";
import { decideBaseChurn, readBaseTip } from "./base-churn";
import { createConflictChangeAdapter } from "./conflict-change-adapter";
import type { ChangeRequestInfo, ConflictChangeAdapter } from "./conflict-change-adapter";
import {
  failureCommentBody,
  postOutcomeComment,
  sanitizeErrorForPublicComment,
} from "./conflict-comments";
import type { FailureKind } from "./conflict-comments";
import { attemptMerge } from "./conflict-merge";
import type { ConflictAgentRunner } from "./conflict-merge";
import {
  finalizePushedMerge,
  MAX_SYNC_ATTEMPTS,
  pushWithHookFixLoop,
  readRemoteHead,
  resolvePushFailure,
} from "./conflict-push";

export { buildConflictPrompt, buildHookFixPrompt } from "./conflict-prompts";
export { sanitizeErrorForPublicComment } from "./conflict-comments";
export type { FailureKind } from "./conflict-comments";

export interface ResolveConflictsOptions {
  verbose?: boolean;
  /** Skip pushing (dry runs / tests). */
  noPush?: boolean;
  /** Skip the PR outcome comment (tests). */
  noComment?: boolean;
  /** Source repository directory (defaults to the current directory). */
  cwd?: string;
  /** Injected agent runner (tests). Defaults to the shared review agent. */
  agentRunner?: ConflictAgentRunner;
  /** Injected PR fetch (tests). Defaults to the GitHub API. */
  fetchPr?: (owner: string, repo: string, prNumber: number) => Promise<PullRequestInfo>;
  /**
   * Injected PR commenter (tests). Defaults to posting an issue comment on
   * the pull request via the GitHub API.
   */
  prCommenter?: (body: string) => Promise<void>;
  /** Abort safely if polling eligibility became stale before execution. */
  expectedHeadSha?: string;
  /**
   * Advisory only: GitHub's PR API reports a stale `base.sha` until it
   * recomputes the PR, so a mismatch against the fetched ref is logged, not
   * treated as a race — the fetched tip is what gets merged.
   */
  expectedBaseSha?: string;
  /**
   * Post-push verification: total re-fetches of the PR while waiting for
   * GitHub to recompute mergeability (default 4).
   */
  verifyAttempts?: number;
  /** Wait between post-push verification fetches in ms (default 3000). */
  verifyDelayMs?: number;
}

export interface ResolveConflictsResult {
  /** `resolved` = merge pushed; `clean` = base merged without conflicts. */
  outcome: "clean" | "resolved" | "skipped" | "failed" | "deferred";
  message: string;
  /** How far a failed resolution got; determines whether the PR was touched. */
  failureKind?: FailureKind;
}

/**
 * Merge rounds allowed in one run when the base keeps advancing after a push
 * (GitHub still reports conflicts and `origin/<base>` has a new tip).
 */
const MAX_BASE_ROUNDS = 3;

/** One run's fixed inputs, settled once the PR has been fetched. */
interface SyncRun {
  identity: ChangeRequestIdentity;
  adapter: ConflictChangeAdapter;
  options: ResolveConflictsOptions;
  verbose: boolean;
  agentRunner: ConflictAgentRunner;
  changeLabel: string;
  providerName: "GitLab" | "GitHub";
  /** The PR as fetched at the start of the run. */
  pr: ChangeRequestInfo;
  branch: string;
  baseRef: string;
  /** Log the failure, post the failure comment, and build the result. */
  failWith: (kind: FailureKind, message: string) => Promise<ResolveConflictsResult>;
}

/** A merge committed in a fresh worktree, ready to push. */
interface CommittedMerge {
  workDir: string;
  outcome: "clean" | "resolved";
  /** The base tip that was merged (`null` when it could not be read). */
  mergedBaseSha: string | null;
}

/**
 * Skip or defer a PR the run should not touch: closed, moved since the
 * caller checked eligibility, or from a fork.
 */
function ineligiblePrResult(
  pr: ChangeRequestInfo,
  identity: ChangeRequestIdentity,
  options: ResolveConflictsOptions,
  changeLabel: string,
): ResolveConflictsResult | null {
  if (pr.state !== "open") {
    return { outcome: "skipped", message: `${changeLabel} is ${pr.state}` };
  }
  if (options.expectedHeadSha && pr.head.sha !== options.expectedHeadSha) {
    return { outcome: "deferred", message: `${changeLabel} head changed before execution` };
  }
  if (options.expectedBaseSha && pr.base.sha !== options.expectedBaseSha) {
    return { outcome: "deferred", message: `${changeLabel} base changed before execution` };
  }
  if (pr.head.repo && pr.head.repo.full_name !== identity.projectPath) {
    return {
      outcome: "skipped",
      message: `fork PR (${pr.head.repo.full_name}); conflicts must be resolved by the author`,
    };
  }
  return null;
}

/**
 * Prepare a fresh worktree for one attempt and merge the base into it.
 * `trackWorktree` receives the worktree path as soon as it exists, so the
 * caller can remove it on every exit path.
 */
async function mergeInFreshWorktree(
  run: SyncRun,
  leaseSha: string | undefined,
  trackWorktree: (path: string) => void,
): Promise<CommittedMerge | { result: ResolveConflictsResult }> {
  const { verbose, baseRef } = run;
  const worktree = await prepareAttemptWorktree(
    run.branch,
    { verbose, cwd: run.options.cwd },
    run.failWith,
  );
  if ("result" in worktree) return worktree;
  const workDir = worktree.path;
  trackWorktree(workDir);
  // Installed here rather than inside `prepareReviewWorktree` so the
  // result is known: a post-merge reinstall failure is only fatal when
  // this baseline install worked.
  const baselineInstall = await Utils.prepareWorktreeForAgent(workDir, { verbose });

  if (leaseSha) {
    const preparedHead = await Utils.executeGitCommand(["rev-parse", "HEAD"], { cwd: workDir });
    if (!preparedHead.success || preparedHead.output.trim() !== leaseSha) {
      return {
        result: { outcome: "deferred", message: "PR head changed during worktree preparation" },
      };
    }
  }

  await run.adapter.configureCommitAuthor(workDir);

  // A merge needs the common ancestor. Repos can be shallow from CI-style
  // checkouts or from older devintern versions whose review fetch used
  // --depth=1 (which shallows the whole repo); unshallow before merging.
  await unshallowIfNeeded(workDir, verbose);
  const baseFetch = await Utils.fetchRemoteBranch(baseRef, { cwd: workDir, verbose });
  if (!baseFetch.success) {
    return { result: await run.failWith("setup", `base fetch failed: ${baseFetch.error}`) };
  }
  // GitHub's PR API can report a stale `base.sha` long after the branch
  // advanced (it only updates when GitHub recomputes the PR). Deferring on a
  // mismatch would retry forever against a deterministic mismatch, so the
  // freshly fetched ref is the source of truth for what to merge.
  const mergedBaseSha = await readBaseTip(workDir, baseRef);
  noteReportedBaseMismatch(run.providerName, baseRef, run.options.expectedBaseSha, mergedBaseSha);

  const mergeAttempt = await attemptMerge({
    workDir,
    baseRef,
    branch: run.branch,
    verbose,
    agentRunner: run.agentRunner,
    installFatal: baselineInstall.success,
  });
  if (mergeAttempt.kind === "skipped") {
    return { result: { outcome: "skipped", message: mergeAttempt.message } };
  }
  if (mergeAttempt.kind === "aborted") {
    return { result: await run.failWith("aborted", mergeAttempt.message) };
  }
  return { workDir, outcome: mergeAttempt.outcome, mergedBaseSha };
}

/** How one push attempt ended: published, worth a rebuilt retry, or final. */
type PushAttempt =
  | { kind: "pushed" }
  | { kind: "retry"; newLeaseSha?: string }
  | { kind: "done"; result: ResolveConflictsResult };

/** Publish the committed merge, fast-forward only. */
async function pushMerge(
  run: SyncRun,
  workDir: string,
  leaseSha: string | undefined,
  attempt: number,
): Promise<PushAttempt> {
  const { branch, verbose } = run;
  if (run.identity.provider === "gitlab") {
    const current = await run.adapter.fetchChange();
    if (current.state !== "open" || current.head.sha !== run.pr.head.sha) {
      return {
        kind: "done",
        result: { outcome: "deferred", message: "MR state or head changed before push" },
      };
    }
  }

  // Refresh the remote head immediately before pushing. The push remains
  // a regular fast-forward update: a concurrent branch move is rejected
  // and handled below, never overwritten with a force push.
  const remoteHead = await readRemoteHead(workDir, branch, verbose);
  if (!remoteHead.ok) {
    return { kind: "done", result: await run.failWith("push-failed", remoteHead.message) };
  }
  const remoteTip = remoteHead.sha;
  if (leaseSha && remoteTip !== leaseSha) {
    return {
      kind: "done",
      result: { outcome: "deferred", message: "PR head changed before push" },
    };
  }

  // The push helper verifies that HEAD descends from the expected remote
  // commit; Git's normal fast-forward check closes the race after that.
  // Pre-push hooks run in the ephemeral worktree and can fail for fixable
  // reasons (lint/format/types); hand those to the agent and retry. A
  // branch race is not fixable by the agent, so the loop re-checks the
  // lease first to keep the defer/retry handling below authoritative.
  const push = await pushWithHookFixLoop({
    workDir,
    branch,
    leaseSha,
    verbose,
    agentRunner: run.agentRunner,
    pushOnce: () =>
      Utils.pushCurrentBranch({
        cwd: workDir,
        expectedBranch: branch,
        expectedRemoteSha: leaseSha ?? remoteTip,
        verbose,
      }),
  });
  if (push.success) return { kind: "pushed" };

  const resolution = await resolvePushFailure({ push, workDir, branch, leaseSha, attempt });
  if (resolution.action === "retry") {
    return { kind: "retry", newLeaseSha: resolution.newLeaseSha };
  }
  if (resolution.action === "defer") {
    return { kind: "done", result: { outcome: "deferred", message: resolution.message } };
  }
  return { kind: "done", result: await run.failWith(resolution.failureKind, resolution.message) };
}

/**
 * The push was accepted. Verify the provider actually sees the fix before
 * declaring success: re-fetch the PR until the head carries the pushed
 * commit and mergeability has been recomputed (bounded window). A PR still
 * conflicting because the base advanced again asks for another base round.
 */
async function settlePushedMerge(
  run: SyncRun,
  merge: CommittedMerge,
  baseRound: number,
): Promise<{ result: ResolveConflictsResult } | { nextRoundLeaseSha: string }> {
  const { workDir, outcome } = merge;
  const finalized = await finalizePushedMerge({
    workDir,
    baseRef: run.baseRef,
    outcome,
    changeLabel: run.changeLabel,
    providerName: run.providerName,
    fetchPr: run.adapter.fetchChange,
    verifyAttempts: run.options.verifyAttempts,
    verifyDelayMs: run.options.verifyDelayMs,
    noComment: run.options.noComment ?? false,
    postComment: run.adapter.postComment,
  });
  if (finalized.kind === "dirty") {
    const churn = await decideBaseChurn({
      workDir,
      baseRef: run.baseRef,
      mergedBaseSha: merge.mergedBaseSha,
      round: baseRound,
      maxRounds: MAX_BASE_ROUNDS,
      verbose: run.verbose,
      dirtyMessage: finalized.message,
    });
    if (churn.action === "fail") {
      return { result: await run.failWith(churn.failureKind, churn.message) };
    }
    return { nextRoundLeaseSha: finalized.pushedSha };
  }
  if (finalized.kind === "fail") {
    return { result: await run.failWith(finalized.failureKind, finalized.message) };
  }
  return { result: { outcome, message: finalized.message } };
}

/**
 * Run merge+push attempts until one settles. A push rejected by branch
 * movement rebuilds the merge on the new tip; a base that advanced again
 * after a push starts another base round with fresh attempts.
 */
async function runSyncAttempts(
  run: SyncRun,
  trackWorktree: (path: string) => void,
): Promise<ResolveConflictsResult> {
  // The lease guards each push atomically. It starts as the caller's
  // expectation (the SHA eligibility was validated against) and is re-anchored
  // whenever a retry observes the branch moved forward — so retries stay
  // fast-forward pushes on top of whatever is actually published.
  let leaseSha = run.options.expectedHeadSha;
  let baseRound = 1;
  let attempt = 0;
  while (attempt < MAX_SYNC_ATTEMPTS) {
    attempt++;
    if (attempt > 1) {
      console.log(`🔁 Retry ${attempt - 1}/${MAX_SYNC_ATTEMPTS - 1}: rebuilding the merge`);
    }

    const merge = await mergeInFreshWorktree(run, leaseSha, trackWorktree);
    if ("result" in merge) return merge.result;
    if (run.options.noPush) {
      return { outcome: merge.outcome, message: "merge committed (push skipped)" };
    }

    const pushed = await pushMerge(run, merge.workDir, leaseSha, attempt);
    if (pushed.kind === "done") return pushed.result;
    if (pushed.kind === "retry") {
      if (pushed.newLeaseSha) leaseSha = pushed.newLeaseSha;
      continue;
    }

    const settled = await settlePushedMerge(run, merge, baseRound);
    if ("result" in settled) return settled.result;
    leaseSha = settled.nextRoundLeaseSha;
    baseRound++;
    attempt = 0;
  }

  // Unreachable: every iteration returns or continues.
  return { outcome: "failed", message: "resolution attempts exhausted" };
}

/**
 * Catch one PR branch up with its base, resolving conflicts with the agent
 * when needed.
 *
 * @param prUrl - GitHub PR or configured GitLab MR URL
 * @param options - Push/comment suppression and injected agent runner
 */
export async function resolveConflictsOnPr(
  prUrl: string,
  options: ResolveConflictsOptions = {},
): Promise<ResolveConflictsResult> {
  const { verbose = false, noComment = false, cwd } = options;

  const identity = parseChangeRequestUrl(prUrl, {
    gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
  });
  if (!identity || identity.provider === "bitbucket") {
    throw new Error(`Not a supported pull-request or merge-request URL: ${prUrl}`);
  }
  const changeLabel = identity.provider === "gitlab" ? "MR" : "PR";
  const providerName = identity.provider === "gitlab" ? "GitLab" : "GitHub";
  console.log(
    `🔀 Resolving merge conflicts on ${identity.projectPath}${identity.provider === "gitlab" ? "!" : "#"}${identity.number}`,
  );

  const adapter = createConflictChangeAdapter(identity, options);

  if (identity.provider === "gitlab" && !options.fetchPr) {
    await assertCurrentGitLabOrigin(identity, { cwd });
  }

  const pr = await adapter.fetchChange();
  const ineligible = ineligiblePrResult(pr, identity, options, changeLabel);
  if (ineligible) return ineligible;

  const baseRef = pr.base.ref;
  const failWith = async (kind: FailureKind, message: string): Promise<ResolveConflictsResult> => {
    console.error(`❌ ${message}`);
    if (!noComment) {
      // Raw errors can carry credentials and local paths; only the sanitized
      // form is posted where the public can read it.
      await postOutcomeComment(
        adapter.postComment,
        failureCommentBody(kind, baseRef, sanitizeErrorForPublicComment(message), providerName),
      );
    }
    return { outcome: "failed", message, failureKind: kind };
  };
  const run: SyncRun = {
    identity,
    adapter,
    options,
    verbose,
    agentRunner: options.agentRunner ?? runAgent,
    changeLabel,
    providerName,
    pr,
    branch: pr.head.ref,
    baseRef,
    failWith,
  };

  // The worktree is prepared per attempt; tracking it here lets the finally
  // block remove it on every exit path, so a one-shot `resolve-conflicts`
  // run does not leave its worktree behind in /tmp.
  let workDir: string | undefined;
  try {
    return await runSyncAttempts(run, (path) => {
      workDir = path;
    });
  } finally {
    if (workDir) {
      const removed = await Utils.removeReviewWorktree(workDir, { verbose, cwd });
      if (!removed.success) {
        console.warn(`⚠️  Failed to remove review worktree ${workDir}: ${removed.error}`);
      }
    }
  }
}

async function unshallowIfNeeded(workDir: string, verbose: boolean): Promise<void> {
  const shallow = await Utils.executeGitCommand(["rev-parse", "--is-shallow-repository"], {
    cwd: workDir,
  });
  if (shallow.output.trim() === "true") {
    await Utils.executeGitCommand(["fetch", "--unshallow", "origin"], { cwd: workDir, verbose });
  }
}

/** Log when the provider's reported base SHA lags the freshly fetched tip. */
function noteReportedBaseMismatch(
  providerName: string,
  baseRef: string,
  reportedSha: string | undefined,
  tipSha: string | null,
): void {
  if (!reportedSha || !tipSha || tipSha === reportedSha) return;
  console.log(
    `ℹ️  ${providerName} reports base ${baseRef} at ${reportedSha.slice(0, 7)} but ` +
      `origin/${baseRef} is at ${tipSha.slice(0, 7)}; syncing to the actual tip`,
  );
}

/**
 * Prepare the review worktree for one sync attempt. When another job holds
 * the branch's worktree (temporary contention) the run is deferred with no
 * PR comment; any other setup error fails it through `failWith`.
 */
async function prepareAttemptWorktree(
  branch: string,
  options: { verbose: boolean; cwd?: string },
  failWith: (kind: FailureKind, message: string) => Promise<ResolveConflictsResult>,
): Promise<{ path: string } | { result: ResolveConflictsResult }> {
  const worktree = await Utils.prepareReviewWorktree(branch, {
    ...options,
    installDependencies: false,
  });
  if (worktree.success && worktree.path) return { path: worktree.path };
  if (worktree.inUse) {
    return { result: { outcome: "deferred", message: `worktree busy: ${worktree.error}` } };
  }
  return { result: await failWith("setup", `worktree preparation failed: ${worktree.error}`) };
}
