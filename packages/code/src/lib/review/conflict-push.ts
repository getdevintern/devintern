/**
 * The push step of base-branch sync: publish the merge commit fast-forward
 * only, hand fixable pre-push hook failures to the agent, decide whether a
 * rejected push is retried, deferred, or failed, and verify afterwards that
 * the provider sees the pushed merge before the outcome comment is posted.
 */

import type { ChangeRequestInfo } from "./conflict-change-adapter";
import { postOutcomeComment, successCommentBody } from "./conflict-comments";
import type { FailureKind } from "./conflict-comments";
import { CONFLICT_AGENT_LOG } from "./conflict-merge";
import type { ConflictAgentRunner } from "./conflict-merge";
import { buildHookFixPrompt } from "./conflict-prompts";
import { haltIfShuttingDown } from "../cli/shutdown-state";
import { Utils } from "../utils";
import { hasStagedChanges, hasUncommittedWork, stageWorkTreeChanges } from "../utils/git-stage";

/** How many times a failed pre-push hook may be handed to the agent for fixing. */
const MAX_HOOK_FIX_ATTEMPTS = 2;

/**
 * Fold leftover working-tree changes from a hook-fix agent run into the merge
 * commit (amend keeps both parents). A no-op when the tree is already clean.
 *
 * @returns `true` when changes were found and successfully amended in.
 */
async function amendHookFixIntoMergeCommit(workDir: string): Promise<boolean> {
  const work = hasUncommittedWork(workDir);
  if (!work.success || !work.dirty) {
    return false;
  }
  const staged = stageWorkTreeChanges(workDir);
  if (!staged.success) {
    console.warn(`⚠️  Could not stage hook-fix changes: ${staged.error}`);
    return false;
  }
  // Only sandbox placeholders changed: nothing to amend into the merge commit.
  if (!hasStagedChanges(workDir).staged) {
    return false;
  }
  const amend = await Utils.executeGitCommand(["commit", "--amend", "--no-edit"], {
    cwd: workDir,
  });
  return amend.success;
}

/**
 * How many times the merge+push cycle may restart when a push is rejected
 * because the branch moved underneath us (or was rejected transiently).
 * Each retry re-fetches the branch and rebuilds the merge on top of it, so
 * a human push that lands mid-resolution is incorporated instead of fought.
 */
export const MAX_SYNC_ATTEMPTS = 3;

/** Post-push verification defaults: fetches and spacing between them. */
const DEFAULT_VERIFY_ATTEMPTS = 4;
const DEFAULT_VERIFY_DELAY_MS = 5_000;

/**
 * Sub-outcome of the post-push verification fetch.
 * - `clear`: GitHub reports the PR head at the pushed commit and mergeable.
 * - `unverified`: GitHub kept recomputing (or the API failed); best-effort.
 * - `head-moved`: the PR head does not carry the pushed merge commit.
 * - `dirty`: GitHub still reports conflicts after the whole window.
 */
type PushVerification =
  | { status: "clear" }
  | { status: "unverified"; reason: string }
  | { status: "head-moved"; headSha: string }
  | { status: "dirty" };

/**
 * Re-fetch the PR after pushing until GitHub confirms the merge landed and
 * recomputed mergeability. A definitive healthy answer ends the window
 * early; any other verdict (unknown, stale-looking conflict, head not yet
 * updated, API error) is remembered and given the rest of the window to
 * settle — GitHub recomputes asynchronously, so reacting to the first
 * non-clear answer would produce false alarms.
 */
async function verifyPushLandedOnPr(params: {
  fetchPr: () => Promise<ChangeRequestInfo>;
  pushedSha: string;
  attempts: number;
  delayMs: number;
}): Promise<PushVerification> {
  const attempts = Math.max(1, params.attempts);
  let pending: PushVerification | null = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0 && params.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, params.delayMs));
    }
    let pr: ChangeRequestInfo;
    try {
      pr = await params.fetchPr();
    } catch (error) {
      // Rate limits and hiccups must not turn a landed fix into a failure.
      pending = { status: "unverified", reason: (error as Error).message };
      continue;
    }
    if (pr.head?.sha !== params.pushedSha) {
      pending = { status: "head-moved", headSha: pr.head?.sha ?? "" };
      continue;
    }
    const state = pr.mergeability;
    // Providers compute mergeability asynchronously after a push.
    if (state === "checking" || state === "unknown") {
      pending = { status: "unverified", reason: "mergeability stayed unknown" };
      continue;
    }
    if (state === "conflicts") {
      // Could be a stale computation or a base that moved again mid-run;
      // let the window decide rather than the first answer.
      pending = { status: "dirty" };
      continue;
    }
    return { status: "clear" };
  }
  return pending ?? { status: "unverified", reason: "verification window exhausted" };
}

/**
 * Classify a rejected push as worth another merge+push cycle. Divergence
 * markers mirror the non-fast-forward handling in `Utils.pushCurrentBranch`.
 */
function isTransientPushRejection(message: string): boolean {
  return (
    message.includes("non-fast-forward") ||
    message.includes("fetch first") ||
    message.includes("Updates were rejected") ||
    message.includes("[rejected]") ||
    message.includes("stale info") ||
    message.includes("branch diverged from remote")
  );
}

type PushResult = Awaited<ReturnType<typeof Utils.pushCurrentBranch>>;

/**
 * Refresh `origin/<branch>` and return its tip when it moved away from
 * `leaseSha`; `null` when it did not move or could not be read.
 */
async function movedBranchTip(
  workDir: string,
  branch: string,
  leaseSha: string,
  verbose: boolean,
): Promise<string | null> {
  const refreshed = await Utils.executeGitCommand(
    ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { cwd: workDir, verbose },
  );
  const moved = refreshed.success
    ? await Utils.executeGitCommand(["rev-parse", `origin/${branch}`], { cwd: workDir })
    : null;
  const newTip = moved?.success ? moved.output.trim() : null;
  return newTip && newTip !== leaseSha ? newTip : null;
}

/**
 * Push the merge commit, retrying through fixable pre-push hook failures.
 * Returns the final push result; a concurrent branch move stops the loop so the
 * caller's race handling stays authoritative. A resolver that is shutting down
 * (cancelled or timed out) starts no further agent run or push.
 */
export async function pushWithHookFixLoop(params: {
  workDir: string;
  branch: string;
  leaseSha: string | undefined;
  verbose: boolean;
  agentRunner: ConflictAgentRunner;
  pushOnce: () => Promise<PushResult>;
}): Promise<PushResult> {
  const pushUnlessStopping = async (): Promise<PushResult> => {
    await haltIfShuttingDown();
    return params.pushOnce();
  };
  let push = await pushUnlessStopping();
  let hookFixAttempt = 0;

  while (!push.success && push.hookError && hookFixAttempt < MAX_HOOK_FIX_ATTEMPTS) {
    if (
      params.leaseSha &&
      (await movedBranchTip(params.workDir, params.branch, params.leaseSha, params.verbose))
    ) {
      break; // the caller's post-push handling defers or retries on races
    }
    await haltIfShuttingDown();
    hookFixAttempt++;
    console.log(
      `⚠️  Pre-push hook failed (attempt ${hookFixAttempt}/${MAX_HOOK_FIX_ATTEMPTS}); handing to the agent`,
    );
    let fixResult: { success: boolean; output: string };
    try {
      fixResult = await params.agentRunner(
        buildHookFixPrompt({ branch: params.branch, hookError: push.hookError }),
        params.workDir,
        params.verbose,
        CONFLICT_AGENT_LOG,
      );
    } catch (error) {
      if (error instanceof Error && error.name === "UsageLimitError") {
        throw error;
      }
      fixResult = { success: false, output: (error as Error).message };
    }
    // The signal that stops this process kills the agent too; its exit is not
    // a failed fix to amend and push.
    await haltIfShuttingDown();
    // Trust the tree, not the agent's word: fold any leftover changes into
    // the merge commit so the retry pushes a complete tree.
    const amended = await amendHookFixIntoMergeCommit(params.workDir);
    if (!fixResult.success && !amended) {
      console.warn("⚠️  Hook-fix agent run failed; retrying the push anyway");
    }
    push = await pushUnlessStopping();
  }

  return push;
}

type PushFailureResolution =
  | { action: "retry"; newLeaseSha?: string }
  | { action: "defer"; message: string }
  | { action: "fail"; failureKind: FailureKind; message: string };

/**
 * Decide how to react to a rejected push: retry on forward branch movement,
 * wait on a race, or fail. The caller owns `failWith` and lease reassignment.
 */
export async function resolvePushFailure(params: {
  push: PushResult;
  workDir: string;
  branch: string;
  leaseSha: string | undefined;
  attempt: number;
}): Promise<PushFailureResolution> {
  if (params.leaseSha) {
    const newTip = await movedBranchTip(params.workDir, params.branch, params.leaseSha, false);
    if (newTip) {
      // Only incorporate forward movement: building on top of a human's
      // new commits keeps the eventual push a fast-forward. Anything else
      // (rollback, history rewrite) is left alone for a fresh attempt.
      const forward = await Utils.executeGitCommand(
        ["merge-base", "--is-ancestor", params.leaseSha, newTip],
        { cwd: params.workDir },
      );
      if (forward.success && params.attempt < MAX_SYNC_ATTEMPTS) {
        console.log(
          `🔁 Branch moved forward during resolution (${params.leaseSha.slice(0, 7)} → ${newTip.slice(0, 7)}); retrying on top of it`,
        );
        return { action: "retry", newLeaseSha: newTip };
      }
      console.warn(`⚠️  Leaving the branch alone after concurrent movement during push`);
      return { action: "defer", message: "PR head changed during push" };
    }
  } else if (
    params.attempt < MAX_SYNC_ATTEMPTS &&
    isTransientPushRejection(`${params.push.message} ${params.push.hookError ?? ""}`)
  ) {
    console.log(
      `🔁 Push rejected transiently (${params.push.message}); refreshing and retrying the merge`,
    );
    return { action: "retry" };
  }
  return {
    action: "fail",
    failureKind: "push-failed",
    message: `push rejected: ${params.push.message}`,
  };
}

type PostPushResolution =
  | { kind: "ok"; message: string }
  /** The provider still reports conflicts after the pushed merge at `pushedSha`. */
  | { kind: "dirty"; message: string; pushedSha: string }
  | { kind: "fail"; failureKind: FailureKind; message: string };

/** Verify the provider sees the pushed merge, then post the outcome comment. */
export async function finalizePushedMerge(params: {
  workDir: string;
  baseRef: string;
  outcome: "clean" | "resolved";
  changeLabel: string;
  providerName: string;
  fetchPr: () => Promise<ChangeRequestInfo>;
  verifyAttempts?: number;
  verifyDelayMs?: number;
  noComment: boolean;
  postComment: (body: string) => Promise<void>;
}): Promise<PostPushResolution> {
  const pushedRev = await Utils.executeGitCommand(["rev-parse", "HEAD"], { cwd: params.workDir });
  const pushedSha = pushedRev.success ? pushedRev.output.trim() : "";
  // The push was accepted; if the local read of what was pushed fails, skip
  // verification rather than compare against a sentinel — an empty SHA
  // would deterministically report `head-moved` and post a false "the merge
  // commit is missing" alarm on the PR.
  const verification: PushVerification = pushedSha
    ? await verifyPushLandedOnPr({
        fetchPr: params.fetchPr,
        pushedSha,
        attempts: params.verifyAttempts ?? DEFAULT_VERIFY_ATTEMPTS,
        delayMs: params.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS,
      })
    : {
        status: "unverified",
        reason: `could not read pushed SHA (${pushedRev.error || "empty rev-parse output"})`,
      };

  if (verification.status === "head-moved") {
    return {
      kind: "fail",
      failureKind: "landed-but-unconfirmed",
      message: `the ${params.changeLabel} head does not include the pushed merge commit (${params.providerName} reports ${verification.headSha.slice(0, 7) || "no head"})`,
    };
  }
  if (verification.status === "dirty") {
    return {
      kind: "dirty",
      pushedSha,
      message: `${params.providerName} still reports merge conflicts after the push (the base likely advanced again); re-run resolve-conflicts`,
    };
  }
  if (verification.status === "unverified") {
    console.warn(
      `⚠️  Could not confirm ${params.changeLabel} state after push (${verification.reason}); the remote accepted the merge commit.`,
    );
  }
  if (!params.noComment) {
    await postOutcomeComment(
      params.postComment,
      successCommentBody(params.outcome, params.baseRef),
    );
  }
  const baseMessage =
    params.outcome === "clean"
      ? `caught up with ${params.baseRef} (clean merge)`
      : `conflicts with ${params.baseRef} resolved and pushed`;
  const verifiedNote =
    verification.status === "clear"
      ? `; verified conflict-free on the ${params.changeLabel}`
      : `; ${params.providerName} has not confirmed mergeability yet`;
  console.log(`✅ ${baseMessage}${verifiedNote}`);
  return { kind: "ok", message: `${baseMessage}${verifiedNote}` };
}

/** Refresh and read `origin/<branch>` right before pushing. */
export async function readRemoteHead(
  workDir: string,
  branch: string,
  verbose: boolean,
): Promise<{ ok: true; sha: string } | { ok: false; message: string }> {
  const headFetch = await Utils.executeGitCommand(
    ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { cwd: workDir, verbose },
  );
  if (!headFetch.success) {
    return { ok: false, message: `head fetch before push failed: ${headFetch.error}` };
  }
  const remoteHead = await Utils.executeGitCommand(["rev-parse", `origin/${branch}`], {
    cwd: workDir,
  });
  if (!remoteHead.success) {
    return { ok: false, message: `could not read remote head: ${remoteHead.error}` };
  }
  return { ok: true, sha: remoteHead.output.trim() };
}
