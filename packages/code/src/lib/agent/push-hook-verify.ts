/**
 * Verification of a pre-push hook fix: commit what the agent left behind, then
 * probe the hook with a dry-run push unless origin already has the commit.
 */

import { Utils } from "../utils";
import { classifyCommitConfigError } from "../utils/git-identity";
import { findRemoteRefSha, headOnlyRemovesPublishedCommit } from "../utils/git-remote-branch";
import { hasUncommittedWork, stageWorkTreeChanges } from "../utils/git-stage";

/** A published branch and the commit a resumed run started from. */
export type PushFixLease = { branch: string; sha: string };

/** Result of verifying a pre-push hook-fix attempt. */
type PushHookFixVerification = {
  success: boolean;
  alreadyOnRemote: boolean;
  amended: boolean;
  /**
   * The hook that rejected the fix, whose output is `message`. Unset on a
   * failure another repair turn cannot change.
   */
  rejectedBy?: "pre-commit" | "pre-push";
  message: string;
};

/**
 * The lease whose publish would only delete published commits, if any.
 *
 * A reset back to an earlier commit is not a hook-fixable rewrite. Checked
 * before staging/amending leftover changes, which would otherwise mask HEAD
 * being behind the published commit.
 *
 * @param targetBranch - Branch being published
 * @param lease - Branch and commit the run started from, when it resumed one
 * @param cwd - Optional git working directory
 * @returns The lease when HEAD only rewinds it, otherwise `undefined`
 */
async function findPublishedRewind(
  targetBranch: string | undefined,
  lease: PushFixLease | undefined,
  cwd?: string,
): Promise<PushFixLease | undefined> {
  if (!targetBranch || lease?.branch !== targetBranch) return undefined;
  if (!targetBranch.startsWith("feature/")) return undefined;
  return (await headOnlyRemovesPublishedCommit(lease.sha, cwd)) ? lease : undefined;
}

type RepairCommit =
  | { kind: "nothing" | "amended" }
  | { kind: "failed"; amended: boolean; rejectedBy?: "pre-commit"; message: string };

/**
 * Add the repair the agent left uncommitted to HEAD, through the commit hooks.
 *
 * A hook that rejects it leaves the repair staged for the next turn. A hook
 * that rewrites files without staging them gets one more pass, like the
 * implementation commit.
 */
async function commitLeftoverRepair(workDir: string): Promise<RepairCommit> {
  let amended = false;
  for (let pass = 0; pass < 2 && hasUncommittedWork(workDir).dirty; pass++) {
    // Skips sandbox placeholders; `git add -A` fails on `/dev/null` mounts.
    const staged = stageWorkTreeChanges(workDir);
    if (!staged.success) {
      return { kind: "failed", amended, message: `Failed to stage changes: ${staged.error}` };
    }
    const amend = await Utils.executeGitCommand(["commit", "--amend", "--no-edit"], {
      cwd: workDir,
    });
    if (!amend.success) {
      const output = [amend.error, amend.output].filter(Boolean).join("\n").trim();
      // No identity or broken signing: the host's setup, not the repair.
      const configError = classifyCommitConfigError(output);
      if (configError) {
        return { kind: "failed", amended, message: `Failed to amend commit: ${configError}` };
      }
      return {
        kind: "failed",
        amended,
        rejectedBy: "pre-commit",
        message: output || "git commit --amend failed",
      };
    }
    amended = true;
  }
  if (amended && hasUncommittedWork(workDir).dirty) {
    return {
      kind: "failed",
      amended,
      rejectedBy: "pre-commit",
      message:
        "The commit succeeded, but the commit hooks changed files again without staging them, so the working tree is still not clean.",
    };
  }
  return { kind: amended ? "amended" : "nothing" };
}

/**
 * Why a dry run failed for a reason no repair turn can change: origin cannot be
 * read, or it has commits HEAD does not contain. Decided from repository state,
 * because hook output can hold any text, including git's own rejection lines.
 *
 * @param branch - Branch being published
 * @param rewrittenLease - Lease the dry run used, when HEAD was rewritten
 */
async function findUnfixablePushState(
  branch: string,
  rewrittenLease: PushFixLease | undefined,
  cwd: string | undefined,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const remote = await Utils.executeGitCommand(["ls-remote", "--heads", "origin", ref], { cwd });
  if (!remote.success) return `Could not read '${branch}' from origin: ${remote.error}`;
  const tip = findRemoteRefSha(remote.output, ref);
  if (rewrittenLease) {
    return tip === rewrittenLease.sha
      ? undefined
      : `origin/${branch} moved past the published commit ${rewrittenLease.sha.slice(0, 7)} during the run`;
  }
  if (!tip) return undefined;
  const contained = await Utils.executeGitCommand(["merge-base", "--is-ancestor", tip, "HEAD"], {
    cwd,
  });
  return contained.success
    ? undefined
    : `HEAD no longer contains ${tip.slice(0, 7)}, which origin/${branch} already has`;
}

/**
 * Run the pre-push hook on HEAD with a dry-run push, under the lease when the
 * real push would need it.
 *
 * @param targetBranch - Branch being published; undefined on a detached HEAD
 * @param lease - Branch and commit the run started from, when it resumed one
 * @returns `undefined` when the push would go through
 */
async function probePush(
  targetBranch: string | undefined,
  lease: PushFixLease | undefined,
  cwd: string | undefined,
): Promise<Pick<PushHookFixVerification, "rejectedBy" | "message"> | undefined> {
  // The lease rewrite in `pushCurrentBranch` rewrites `origin/<branch>` only
  // when HEAD no longer contains the recorded commit (the agent rebased or
  // amended the resumed branch). Mirror that decision here: a plain dry-run
  // would be rejected as non-fast-forward on a rewritten branch, so the fix
  // would be reported as failed and publish would never reach its lease push.
  let rewrittenLease: PushFixLease | undefined;
  if (targetBranch && lease?.branch === targetBranch && targetBranch.startsWith("feature/")) {
    const ancestor = await Utils.executeGitCommand(
      ["merge-base", "--is-ancestor", lease.sha, "HEAD"],
      { cwd },
    );
    if (!ancestor.success) rewrittenLease = lease;
  }

  // The explicit lease value makes Git reject the probe when origin moved
  // past the recorded commit, exactly like the real lease push would.
  const pushDryRun = await Utils.executeGitCommand(
    [
      "push",
      ...(rewrittenLease
        ? [`--force-with-lease=refs/heads/${rewrittenLease.branch}:${rewrittenLease.sha}`]
        : []),
      "origin",
      targetBranch ? `HEAD:refs/heads/${targetBranch}` : "HEAD",
      "--dry-run",
    ],
    { cwd },
  );
  if (pushDryRun.success) return undefined;

  const unfixable = targetBranch
    ? await findUnfixablePushState(targetBranch, rewrittenLease, cwd)
    : "worktree HEAD is not on a branch";
  if (unfixable) return { message: unfixable };
  const detail = [pushDryRun.error, pushDryRun.output].filter(Boolean).join("\n").trim();
  return { rejectedBy: "pre-push", message: detail || "push dry-run failed" };
}

/**
 * Verify a pre-push hook-fix without assuming a failed dry-run means "didn't amend".
 *
 * If HEAD already matches `origin/<branch>`, skip `git push --dry-run`. That
 * dry-run re-executes the full pre-push suite and can flake after the agent
 * already published the branch, which previously aborted PR creation.
 *
 * @param options - Working directory, expected branch, and (for a resumed run)
 *   the branch/commit the run started from
 */
export async function verifyPushHookFix(options?: {
  cwd?: string;
  expectedBranch?: string;
  /**
   * Branch and commit this run started from, when it resumed a published
   * branch. Publish rewrites a branch the agent rebased/amended with an
   * explicit lease, so the verification dry-run must probe with the same
   * lease; a plain dry-run is rejected as non-fast-forward and aborts publish.
   */
  lease?: PushFixLease;
}): Promise<PushHookFixVerification> {
  const cwd = options?.cwd;
  const currentBranch = await Utils.getCurrentBranch(cwd);
  const failure = { success: false, alreadyOnRemote: false, amended: false };

  if (options?.expectedBranch && currentBranch !== options.expectedBranch) {
    return {
      ...failure,
      message: `worktree HEAD is on '${currentBranch || "unknown"}' but expected '${options.expectedBranch}'`,
    };
  }

  const targetBranch = options?.expectedBranch ?? currentBranch ?? undefined;

  // A reset back to an earlier commit is not a hook-fixable rewrite: the
  // lease publish would delete published commits. Mirrors the guard in the
  // lease push itself.
  const rewound = await findPublishedRewind(targetBranch, options?.lease, cwd);
  if (rewound) {
    return {
      ...failure,
      message: `HEAD is behind the published commit ${rewound.sha.slice(0, 7)}; publishing under the lease would delete commits origin already has`,
    };
  }

  const repair = await commitLeftoverRepair(cwd ?? process.cwd());
  if (repair.kind === "failed") {
    const { amended, rejectedBy, message } = repair;
    return { ...failure, amended, rejectedBy, message };
  }
  const amended = repair.kind === "amended";

  if (targetBranch && (await Utils.remoteTrackingRefMatchesHead(targetBranch, { cwd }))) {
    return {
      success: true,
      alreadyOnRemote: true,
      amended,
      message: `HEAD already matches origin/${targetBranch}; skipping hook-rerunning dry-run`,
    };
  }

  const rejection = await probePush(targetBranch, options?.lease, cwd);
  if (rejection) return { ...failure, amended, ...rejection };
  return {
    success: true,
    alreadyOnRemote: false,
    amended,
    message: "changes are committed and ready to push",
  };
}
