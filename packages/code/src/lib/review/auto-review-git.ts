/**
 * Git operations for the automatic PR review feedback loop.
 *
 * Committing, amending, and pushing happen from the caller-provided worktree,
 * so the loop verifies HEAD is still on the expected PR branch before either
 * operation and stages changes through the shared worktree helpers.
 */

import { execFileSync } from "child_process";
import { isTrialRun } from "../automation/trial-env";
import { branchPushRefspec } from "../utils/branch-name";
import { gitCredentialEnv, redactGitCredentials } from "../utils/git-credentials";
import { hasStagedChanges, stageWorkTreeChanges } from "../utils/git-stage";
import { sharedCloneGitEnv } from "../utils/shared-clone-git-env";

/**
 * Stage tracked changes and new files (skipping sandbox placeholders) and
 * check whether anything is ready to commit.
 *
 * @param workingDir - Git working directory
 * @returns `true` when staged changes exist
 */
function stageChanges(workingDir: string): boolean {
  const staged = stageWorkTreeChanges(workingDir);
  if (!staged.success) {
    throw new Error(`git staging failed: ${staged.error ?? "unknown error"}`);
  }

  // Check the index, not `git status`: skipped placeholders stay untracked,
  // and an empty index would make `commit` fail and `commit --amend` rewrite
  // the previous commit with no code change.
  const check = hasStagedChanges(workingDir);
  if (!check.success) {
    throw new Error(`git diff --cached failed: ${check.error ?? "unknown error"}`);
  }
  return check.staged;
}

/**
 * Create a new commit with the given message when changes are staged.
 *
 * @param message - Commit message
 * @param workingDir - Git working directory
 * @throws When `git commit` fails
 */
export function commitChanges(message: string, workingDir: string): void {
  try {
    if (!stageChanges(workingDir)) {
      console.log("No changes to commit");
      return;
    }

    const args = ["commit", "-m", message];
    execFileSync("git", args, {
      cwd: workingDir,
      env: sharedCloneGitEnv(args, process.env, workingDir),
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf-8",
    });
    console.log(`Committed: ${message.split("\n")[0]}`);
  } catch (error) {
    throw new Error(`Failed to commit changes: ${error}`);
  }
}

/**
 * Amend the previous commit, appending lines to its message.
 *
 * @param additionalMessage - Text appended after the existing commit body
 * @param workingDir - Git working directory
 * @throws When `git commit --amend` fails
 */
export function amendCommit(additionalMessage: string, workingDir: string): void {
  try {
    if (!stageChanges(workingDir)) {
      console.log("No changes to amend");
      return;
    }

    // Get existing commit message
    const existingMessage = execFileSync("git", ["log", "-1", "--format=%B"], {
      cwd: workingDir,
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    }).trimEnd();

    const newMessage = `${existingMessage}\n\n${additionalMessage}`;

    const args = ["commit", "--amend", "-m", newMessage];
    execFileSync("git", args, {
      cwd: workingDir,
      env: sharedCloneGitEnv(args, process.env, workingDir),
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf-8",
    });
    console.log(`Amended commit with: ${additionalMessage.split("\n")[0]}`);
  } catch (error) {
    throw new Error(`Failed to amend commit: ${error}`);
  }
}

/**
 * Return the branch the working tree's HEAD is currently on, or "" when
 * detached / unknown.
 *
 * @param workingDir - Git working directory
 */
function getCurrentBranch(workingDir: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workingDir,
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    }).trim();
  } catch {
    return "";
  }
}

/**
 * Verify the worktree HEAD is on the expected PR branch before we commit or
 * push. A misbehaving test or agent action can leave HEAD on a stray branch
 * (e.g. `tracking-test`); committing/pushing from that state lands work on the
 * wrong branch and can publish junk to the remote. Throws when the branch does
 * not match so the caller can stop instead of operating on a bad state.
 *
 * @param expectedBranch - The PR branch this loop is operating on
 * @param workingDir - Git working directory
 * @throws When HEAD is not on `expectedBranch`
 */
export function assertOnExpectedBranch(expectedBranch: string, workingDir: string): void {
  const currentBranch = getCurrentBranch(workingDir);
  if (currentBranch !== expectedBranch) {
    throw new Error(
      `Worktree HEAD is on '${currentBranch || "unknown"}' but expected '${expectedBranch}'. ` +
        "The worktree git state was likely corrupted; refusing to commit/push to avoid " +
        "landing work on the wrong branch or pushing a stray branch.",
    );
  }
}

/**
 * Push local branch changes to `origin`.
 *
 * @param branch - Branch name to push
 * @param workingDir - Git working directory
 * @param forceWithLease - Use `--force-with-lease` (needed after amend)
 * @throws When `git push` fails
 */
export function pushChanges(branch: string, workingDir: string, forceWithLease = false): void {
  if (isTrialRun()) throw new Error("Failed to push changes: a trial run does not push.");
  // Never push the bare current HEAD; always target the explicit branch
  // ref (argv, no shell) so a drifted HEAD cannot publish a stray branch.
  // Without an explicit expected value, the lease is the remote-tracking ref.
  const lease = forceWithLease ? [`--force-with-lease=refs/heads/${branch}`] : [];
  const args = ["push", ...lease, "origin", branchPushRefspec(branch)];
  let env: NodeJS.ProcessEnv = process.env;
  try {
    env = gitCredentialEnv(args, process.env, { cwd: workingDir });
    execFileSync("git", args, {
      cwd: workingDir,
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer for git hooks output
      encoding: "utf-8",
      env,
    });
    console.log(`Pushed changes to ${branch}`);
  } catch (error) {
    throw new Error(`Failed to push changes: ${redactGitCredentials(String(error), env)}`);
  }
}
