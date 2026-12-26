import { lstatSync, realpathSync, rmSync } from "fs";
import { basename, dirname, join } from "path";
import type { GitCommandResult, GitOptions } from "./types";
import { branchNameError, remoteBranchRefspec } from "./branch-name";
import { GIT_CLEAN_ARGS } from "./constants";
import { executeGitCommandWithConfigLockRetry } from "./git-exec";
import { hasUncommittedWork, realWorkStashArgs, uncommittedWorkStatus } from "./git-stage";
import { Utils } from "./registry";
import { isPersistentBaseCheckout } from "./worktree-keep";

/**
 * Create and check out a `feature/{task-key}` branch from the default base.
 *
 * @param taskKey - JIRA issue key used in the branch name
 * @param baseBranch - Optional explicit base branch
 * @param options.startFromRemote - Set in worker checkouts: branch from what
 * `origin` has for the base, so commits the worker never pushed stay out. A
 * failed fetch uses the last fetched `origin/<base>`; the local base branch is
 * used only when there is no remote-tracking ref.
 */
export async function createFeatureBranch(
  taskKey: string,
  baseBranch?: string,
  options?: { cwd?: string; startFromRemote?: boolean },
): Promise<{ success: boolean; branchName: string; message: string }> {
  const baseBranchName = `feature/${taskKey.toLowerCase()}`;
  let branchName = baseBranchName;
  let attemptCounter = 1;
  const cwd = options?.cwd;
  const gitOpts = cwd ? { cwd } : undefined;

  try {
    // Check if we're in a git repository
    if (!(await Utils.isGitRepository(cwd))) {
      return {
        success: false,
        branchName,
        message: "Not in a git repository",
      };
    }

    // Clean up any uncommitted changes and untracked files before creating branch
    // This ensures a clean state for the new feature branch
    console.log("🧹 Cleaning up working directory before creating feature branch...");

    // The cleanup below is destructive, so park any pre-existing work in a
    // stash entry first: the tree still ends up clean, but nothing is lost.
    await Utils.stashWorkingDirectory(taskKey, gitOpts);

    // Reset any staged or modified files
    const resetResult = await Utils.executeGitCommand(["reset", "--hard", "HEAD"], gitOpts);
    if (!resetResult.success) {
      console.warn(`⚠️  Failed to reset changes: ${resetResult.error}`);
    }

    // Remove untracked files and directories
    const cleanResult = await Utils.executeGitCommand(GIT_CLEAN_ARGS, gitOpts);
    if (!cleanResult.success) {
      console.warn(`⚠️  Failed to clean untracked files: ${cleanResult.error}`);
    }

    console.log("✅ Working directory cleaned");

    const base = await prepareFeatureBase(baseBranch, options);
    if ("error" in base) {
      return {
        success: false,
        branchName,
        message: base.error,
      };
    }
    const { targetBranch } = base;

    // Find an available branch name by checking for existing branches.
    // Remote refs count as taken too: on a fresh clone, a previous attempt's
    // branch (and its PR) exists only as origin/<name>.
    const available = await findAvailableFeatureBranchName(baseBranchName, gitOpts);
    branchName = available.branchName;
    attemptCounter = available.attemptCounter;

    // Check if the branch is being used by a worktree and clean it up if needed
    await cleanupWorktreeHoldingBranch(branchName, gitOpts);

    // Create and checkout new branch from target branch
    const createResult = await createFeatureBranchRef(branchName, base, gitOpts);

    if (createResult.success) {
      const message =
        attemptCounter === 1
          ? `Created and switched to new branch '${branchName}' from ${targetBranch}`
          : `Created and switched to new branch '${branchName}' from ${targetBranch} (previous attempts existed)`;

      return {
        success: true,
        branchName,
        message,
      };
    }
    return {
      success: false,
      branchName,
      message: `Failed to create branch: ${createResult.error}`,
    };
  } catch (error) {
    return {
      success: false,
      branchName,
      message: `Git operation failed: ${(error as Error).message}`,
    };
  }
}

/**
 * Check out an existing feature branch so a re-run can inherit a prior
 * attempt's work (session pickup). Prefers a local branch; falls back to
 * creating the branch from `origin/<branch>` when only the remote ref exists
 * (without upstream tracking, see {@link createBranchWithoutTracking}). Never creates a new branch name and never runs the destructive
 * pre-branch cleanup, so already-landed changes survive.
 *
 * @param branch - Recorded branch to resume
 * @param options.ownedWorktreeRoot - Directory containing disposable fleet
 * worktrees. Without it, branch-holding worktrees are always left untouched.
 */
export async function continueFeatureBranch(
  branch: string,
  options?: { cwd?: string; ownedWorktreeRoot?: string },
): Promise<{ success: boolean; branchName: string; message: string }> {
  const cwd = options?.cwd;
  const gitOpts = cwd ? { cwd } : undefined;
  const invalid = branchNameError(branch);
  if (invalid) {
    return { success: false, branchName: branch, message: `Invalid branch name: ${invalid}` };
  }
  try {
    if (!(await Utils.isGitRepository(cwd))) {
      return { success: false, branchName: branch, message: "Not in a git repository" };
    }

    // Best-effort refresh of the remote ref so a branch pushed by the prior
    // attempt is available locally.
    await Utils.executeGitCommand(["fetch", "origin", remoteBranchRefspec(branch)], gitOpts);

    const checkout = await Utils.executeGitCommand(["checkout", branch], gitOpts);
    if (checkout.success) {
      return { success: true, branchName: branch, message: `Resumed existing branch '${branch}'` };
    }

    // A fleet run interrupted by a crash keeps its worktree for debugging
    // (repo-manager), and that worktree still holds the recorded branch, so a
    // plain checkout is refused with "'<branch>' is already used by worktree at
    // ...". Git emits that on stderr (`error`), not stdout (`output`). Free the
    // branch by removing the holding worktree — keeping its commits — and retry.
    let conflict = isWorktreeConflict(checkout);
    if (conflict) {
      const freed = await removeWorktreeHoldingBranch(branch, gitOpts, options?.ownedWorktreeRoot);
      if (freed.removed) {
        const retry = await Utils.executeGitCommand(["checkout", branch], gitOpts);
        if (retry.success) {
          // Bring back any uncommitted work stashed while freeing the holder so
          // the resumed attempt inherits it rather than starting from the
          // branch's committed state alone.
          await restorePreservedStash(freed.preservedStash, gitOpts);
          return {
            success: true,
            branchName: branch,
            message: `Resumed existing branch '${branch}'`,
          };
        }
        conflict = isWorktreeConflict(retry);
      }
    }

    const remoteExists = await Utils.gitRefExists(`refs/remotes/origin/${branch}`, { cwd });
    if (remoteExists && !conflict) {
      // No upstream config: every push/compare names `origin/<branch>`
      // explicitly, and a tracking write would contend for the shared lock.
      const create = await createBranchWithoutTracking(branch, `origin/${branch}`, gitOpts);
      if (create.success) {
        return { success: true, branchName: branch, message: `Resumed remote branch '${branch}'` };
      }
    }

    return {
      success: false,
      branchName: branch,
      message: `Could not resume branch '${branch}': ${checkout.error ?? "branch not available"}`,
    };
  } catch (error) {
    return {
      success: false,
      branchName: branch,
      message: `Git operation failed: ${(error as Error).message}`,
    };
  }
}

/**
 * Resolve a branch name to a comparable ref.
 *
 * `preferRemote` mirrors fleet bare clones: their `refs/heads/*` stay frozen at
 * clone time because the fetch refspec writes only `refs/remotes/origin/*`, so
 * a base branch resolved local-first makes upstream commits look like work the
 * feature branch produced. Feature branches keep local-first so a branch that
 * only exists remotely still resolves. An explicit `origin/` prefix always
 * means the remote ref: it never falls back to `refs/heads/<name>`, so a
 * qualified base with no remote ref is unverifiable rather than silently
 * compared against an unrelated local branch.
 */
async function resolveComparingRef(
  name: string,
  gitOpts: GitOptions | undefined,
  preferRemote: boolean,
): Promise<string | undefined> {
  const qualified = name.startsWith("origin/");
  const bare = qualified ? name.slice("origin/".length) : name;
  const local = `refs/heads/${bare}`;
  const remote = `refs/remotes/origin/${bare}`;
  const candidates = qualified ? [remote] : preferRemote ? [remote, local] : [local, remote];
  for (const ref of candidates) {
    if (await Utils.gitRefExists(ref, gitOpts)) return ref;
  }
  return undefined;
}

/**
 * Best-effort description of work already landed on `branch` relative to a base
 * (commits and a diff stat). Returns undefined when either ref is missing or git
 * fails, so callers never treat absence as proof of no work.
 *
 * `basePreference` follows the checkout the branch was cut from: fleet bare
 * clones need a remote-first base (their local refs stay frozen), while a
 * normal CLI checkout cuts feature branches from the local base.
 */
export async function collectLandedWork(
  branch: string,
  baseBranch: string,
  options?: { cwd?: string; basePreference?: "remote-first" | "local-first" },
): Promise<string | undefined> {
  const gitOpts = options?.cwd ? { cwd: options.cwd } : undefined;
  const preferRemoteBase = (options?.basePreference ?? "remote-first") === "remote-first";
  try {
    const [baseRef, branchRef] = await Promise.all([
      resolveComparingRef(baseBranch, gitOpts, preferRemoteBase),
      resolveComparingRef(branch, gitOpts, false),
    ]);
    if (!baseRef || !branchRef) return undefined;

    const [log, stat] = await Promise.all([
      Utils.executeGitCommand(
        ["log", "--oneline", "--no-decorate", `${baseRef}..${branchRef}`],
        gitOpts,
      ),
      Utils.executeGitCommand(["diff", "--stat", `${baseRef}...${branchRef}`], gitOpts),
    ]);
    const sections: string[] = [];
    if (log.success && log.output.trim()) {
      sections.push(`Commits:\n${log.output.trim()}`);
    }
    if (stat.success && stat.output.trim()) {
      sections.push(`Changes:\n${stat.output.trim()}`);
    }

    // An interrupted fleet run keeps its worktree, and that worktree may hold
    // edits the agent never committed. Surface them here so the resumed prompt
    // does not present the branch as covering only its committed state.
    const held = await findWorktreeHoldingPath(branch, gitOpts);
    if (held) {
      const status = uncommittedWorkStatus(held);
      if (status.success && status.output.trim()) {
        sections.push(
          `Uncommitted changes left in the interrupted worktree ` +
            `(preserved and restored when the branch is resumed):\n${status.output.trim()}`,
        );
      }
    }
    return sections.length > 0 ? sections.join("\n\n") : undefined;
  } catch {
    return undefined;
  }
}

/** Where a new feature branch starts. */
interface FeatureBase {
  targetBranch: string;
  /** The base is not checked out: branch from `origin/<target>` instead. */
  createFromRemote: boolean;
  /** Exact commit of `origin/<target>` to branch from, in a worker. */
  remoteCommit?: string;
}

/**
 * Pick the base branch and bring it up to date. A worker checkout branches from
 * the fetched remote commit without checking out or moving the local base.
 */
async function prepareFeatureBase(
  baseBranch: string | undefined,
  options: { cwd?: string; startFromRemote?: boolean } | undefined,
): Promise<FeatureBase | { error: string }> {
  const cwd = options?.cwd;
  const gitOpts = cwd ? { cwd } : undefined;
  const targetBranch = baseBranch
    ? await Utils.resolveDefaultBranch(baseBranch, { cwd })
    : await Utils.getMainBranchName({ cwd });
  const invalid = branchNameError(targetBranch);
  if (invalid) return { error: `Invalid base branch name: ${invalid}` };

  if (options?.startFromRemote) {
    console.log(`📥 Fetching latest '${targetBranch}' from remote...`);
    const tip = await Utils.fetchRemoteTip(targetBranch, { cwd });
    if (tip.success) return { targetBranch, createFromRemote: false, remoteCommit: tip.commit };
    console.log(`⚠️  Failed to fetch '${targetBranch}': ${tip.error}`);
    // Not the local branch: in a bare clone it never advances past clone time.
    const lastFetched = await Utils.executeGitCommand(
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${targetBranch}^{commit}`],
      gitOpts,
    );
    if (lastFetched.success) {
      console.log(`   Continuing with the last fetched 'origin/${targetBranch}'...`);
      return { targetBranch, createFromRemote: false, remoteCommit: lastFetched.output.trim() };
    }
    console.log("   Continuing with local version of the branch...");
  }

  const base = await checkoutFeatureBase(targetBranch, baseBranch, cwd);
  // A worker with no remote-tracking ref keeps the local branch as it is.
  if (!("error" in base) && (base.createFromRemote || !options?.startFromRemote)) {
    await syncFeatureBaseBranch(base.targetBranch, base.createFromRemote, gitOpts);
  }
  return base;
}

/** Check out the base branch, tolerating worktree-locked branches. */
async function checkoutFeatureBase(
  resolvedBranch: string,
  baseBranch: string | undefined,
  cwd: string | undefined,
): Promise<FeatureBase | { error: string }> {
  let targetBranch = resolvedBranch;
  const currentBranch = await Utils.getCurrentBranch(cwd);

  // Track whether we should create branch from remote ref instead of local checkout
  let createFromRemote = false;

  if (currentBranch !== targetBranch) {
    let switchResult = await Utils.checkoutBranch(targetBranch, { cwd });

    // If checkout failed and we're trying a default branch (not user-specified),
    // try the alternative default branch
    if (!switchResult.success && !baseBranch) {
      const alternativeBranch = targetBranch === "main" ? "master" : "main";
      const alternativeExists =
        (await Utils.gitRefExists(`refs/heads/${alternativeBranch}`, { cwd })) ||
        (await Utils.gitRefExists(`refs/remotes/origin/${alternativeBranch}`, { cwd }));

      if (alternativeExists) {
        console.log(`⚠️  Branch '${targetBranch}' not found, trying '${alternativeBranch}'...`);
        targetBranch = alternativeBranch;
        switchResult = await Utils.checkoutBranch(alternativeBranch, { cwd });
      }
    }

    // Handle worktree conflict - target branch is locked by another worktree
    if (!switchResult.success && isWorktreeConflictMessage(switchResult.error)) {
      console.log(
        `⚠️  Target branch '${targetBranch}' is locked by a worktree, will create branch from remote...`,
      );
      createFromRemote = true;
    } else if (!switchResult.success) {
      return {
        error: `Failed to switch to ${targetBranch} branch: ${switchResult.error}`,
      };
    }
  }

  return { targetBranch, createFromRemote };
}

/** Fetch or pull the resolved base branch before branching from it. */
async function syncFeatureBaseBranch(
  targetBranch: string,
  createFromRemote: boolean,
  gitOpts: GitOptions,
): Promise<void> {
  if (createFromRemote) {
    // Fetch the target branch from remote without checking it out
    console.log(`📥 Fetching latest '${targetBranch}' from remote...`);
    const fetchResult = await Utils.executeGitCommand(
      ["fetch", "origin", remoteBranchRefspec(targetBranch)],
      gitOpts,
    );
    if (!fetchResult.success) {
      console.log(`⚠️  Failed to fetch '${targetBranch}': ${fetchResult.error}`);
      console.log("   Will try to create branch from local reference...");
    }
    return;
  }

  // Ensure target branch is up to date with remote
  console.log(`📥 Pulling latest changes for target branch '${targetBranch}'...`);
  const pullResult = await Utils.pullWithoutLeftovers(targetBranch, gitOpts);
  if (!pullResult.success) {
    console.log(`⚠️  Failed to pull latest changes for '${targetBranch}': ${pullResult.error}`);
    console.log("   Continuing with local version of the branch...");
  }
}

/**
 * Find an available branch name by checking for existing branches.
 *
 * Remote refs count as taken too: on a fresh clone, a previous attempt's
 * branch (and its PR) exists only as origin/<name>.
 */
async function findAvailableFeatureBranchName(
  baseBranchName: string,
  gitOpts: GitOptions,
): Promise<{ branchName: string; attemptCounter: number }> {
  let branchName = baseBranchName;
  let attemptCounter = 1;

  while (true) {
    const localExists = await Utils.executeGitCommand(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      gitOpts,
    );
    const remoteExists = localExists.success
      ? { success: true }
      : await Utils.executeGitCommand(
          ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branchName}`],
          gitOpts,
        );

    if (!localExists.success && !remoteExists.success) {
      // Branch doesn't exist, we can use this name
      break;
    }

    // Branch exists, try next attempt
    attemptCounter++;
    branchName = `${baseBranchName}-attempt-${attemptCounter}`;
  }

  return { branchName, attemptCounter };
}

/** Locate the worktree path holding `branchName` from `worktree list --porcelain`. */
function findWorktreePathForBranch(porcelain: string, branchName: string): string | null {
  const lines = porcelain.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("worktree ")) continue;

    const path = lines[i].substring("worktree ".length);
    // Check if this worktree has our branch
    for (let j = i + 1; j < lines.length && !lines[j].startsWith("worktree "); j++) {
      if (lines[j] === `branch refs/heads/${branchName}`) {
        return path;
      }
    }
  }
  return null;
}

/** Whether a failed checkout was refused because a worktree holds the branch. */
function isWorktreeConflict(result: GitCommandResult): boolean {
  return isWorktreeConflictMessage(result.error) || isWorktreeConflictMessage(result.output);
}

/**
 * Whether git output says a branch is held by another worktree. Git >= 2.42
 * words it `'<b>' is already used by worktree at '<path>'`; older git (e.g.
 * 2.39 on Debian 12) says `'<b>' is already checked out at '<path>'`.
 */
export function isWorktreeConflictMessage(message: string | undefined): boolean {
  return (
    typeof message === "string" &&
    (message.includes("already used by worktree") || message.includes("already checked out"))
  );
}

/** Worktree path named in a branch-conflict message (either git wording), if any. */
export function extractConflictWorktreePath(message: string | undefined): string | null {
  if (!message) return null;
  const match = message.match(/already (?:used by worktree|checked out) at '([^']+)'/);
  return match ? match[1] : null;
}

/** Path of the worktree currently holding `branchName`, if any. */
async function findWorktreeHoldingPath(
  branchName: string,
  gitOpts: GitOptions,
): Promise<string | null> {
  const worktreeListResult = await Utils.executeGitCommand(
    ["worktree", "list", "--porcelain"],
    gitOpts,
  );
  if (!worktreeListResult.success) {
    return null;
  }
  return findWorktreePathForBranch(worktreeListResult.output, branchName);
}

/** Outcome of freeing a branch from the worktree that held it. */
interface FreeWorktreeResult {
  /** True only when the worktree was actually removed. */
  removed: boolean;
  /** Stash message of uncommitted work preserved from the worktree, if any. */
  preservedStash?: string;
}

/**
 * Outcome of trying to preserve a worktree's uncommitted work before removal.
 *
 * `unpreservable` means the state could not be checked, or dirty work could
 * not be stashed. Removal would risk discarding the edits pickup protects.
 */
type PreserveResult =
  | { kind: "clean" }
  | { kind: "preserved"; stash: string }
  | { kind: "unpreservable" };

/**
 * Preserve uncommitted changes left in `worktreePath` by stashing them. Stash
 * entries live in the repository shared by every worktree, so they outlive the
 * worktree's removal and can be restored on the resumed branch.
 *
 * @returns "preserved" with the stash message when work was stashed, "clean"
 * when the worktree had nothing to lose, and "unpreservable" when its state
 * could not be checked or dirty work could not be stashed.
 */
async function preserveUncommittedWork(
  worktreePath: string,
  branchName: string,
): Promise<PreserveResult> {
  // Not `git status --porcelain` / a plain `stash -u`: the worktree's sandbox
  // excludes file hides real new files at placeholder paths (a new
  // `.claude/skills/...`) from both, and the removal below would delete them.
  const work = hasUncommittedWork(worktreePath);
  if (!work.success) {
    return { kind: "unpreservable" };
  }
  if (!work.dirty) {
    return { kind: "clean" };
  }

  const message = `devintern: recovered uncommitted work from worktree holding ${branchName}`;
  const stashArgs = realWorkStashArgs(worktreePath, message);
  const stash = stashArgs.success
    ? await Utils.executeGitCommand(stashArgs.args, { cwd: stashArgs.cwd })
    : { success: false, error: stashArgs.error };
  if (!stash.success) {
    console.warn(
      `⚠️  Could not preserve uncommitted changes in ${worktreePath}: ${
        stash.error ?? "stash failed"
      }`,
    );
    return { kind: "unpreservable" };
  }
  console.log(`💾 Preserved uncommitted work from ${worktreePath} as stash: ${message}`);
  return { kind: "preserved", stash: message };
}

/** Restore a stash preserved by {@link preserveUncommittedWork} onto the current branch. */
async function restorePreservedStash(
  message: string | undefined,
  gitOpts: GitOptions,
): Promise<void> {
  if (!message) {
    return;
  }
  const list = await Utils.executeGitCommand(["stash", "list"], gitOpts);
  const entry = list.output.split("\n").find((line) => line.includes(message));
  const ref = entry?.split(":")[0]?.trim();
  if (!ref) {
    console.warn(`⚠️  Preserved work stash not found; it remains available via 'git stash list'`);
    return;
  }
  const pop = await Utils.executeGitCommand(["stash", "pop", ref], gitOpts);
  if (pop.success) {
    console.log(`✅ Restored preserved uncommitted work from stash ${ref}`);
  } else {
    console.warn(`⚠️  Could not restore preserved work from ${ref}: ${pop.error ?? "pop failed"}`);
    console.warn("   It is still available via 'git stash list'.");
  }
}

/**
 * Remove the worktree holding `branchName` so the branch can be checked out,
 * without deleting the branch ref itself (resume must keep its commits).
 *
 * Any uncommitted edits the interrupted attempt left behind are stashed first
 * so force-removing the worktree does not silently discard them. When the tree
 * is dirty and stashing fails, the removal is aborted and the holder is left in
 * place: losing the edits is worse than failing to resume.
 *
 * @returns whether the worktree was actually removed, plus the preserved stash.
 */
async function removeWorktreeHoldingBranch(
  branchName: string,
  gitOpts: GitOptions,
  ownedWorktreeRoot: string | undefined,
): Promise<FreeWorktreeResult> {
  const worktreeToRemove = await findWorktreeHoldingPath(branchName, gitOpts);
  if (!worktreeToRemove) {
    return { removed: false };
  }

  // Only disposable fleet worktrees may be removed. A primary checkout has a
  // .git directory; linked worktrees have a .git file. Resolve paths to prevent
  // a symlink inside the owned root from granting ownership of another tree.
  try {
    if (
      !ownedWorktreeRoot ||
      dirname(realpathSync(worktreeToRemove)) !== realpathSync(ownedWorktreeRoot) ||
      isPersistentBaseCheckout(basename(worktreeToRemove)) ||
      !lstatSync(join(worktreeToRemove, ".git")).isFile()
    ) {
      return { removed: false };
    }
  } catch {
    return { removed: false };
  }

  console.log(`⚠️  Branch '${branchName}' is checked out in ${worktreeToRemove}, freeing it...`);
  const preservation = await preserveUncommittedWork(worktreeToRemove, branchName);
  if (preservation.kind === "unpreservable") {
    console.warn(
      `⚠️  Refusing to remove worktree at ${worktreeToRemove}: it holds uncommitted ` +
        `changes that could not be stashed. Leaving it in place to avoid data loss.`,
    );
    return { removed: false };
  }
  const preservedStash = preservation.kind === "preserved" ? preservation.stash : undefined;

  const removeResult = await Utils.executeGitCommand(
    ["worktree", "remove", worktreeToRemove, "--force"],
    gitOpts,
  );
  if (!removeResult.success) {
    // Git can refuse removal of a primary, locked, or submodule-containing
    // checkout. Never bypass that refusal with a recursive filesystem delete.
    return { removed: false, ...(preservedStash ? { preservedStash } : {}) };
  }

  // Report the real outcome: the holder must actually be gone, otherwise the
  // caller cannot check the branch out and must not be told it was freed.
  const stillHeld = await findWorktreeHoldingPath(branchName, gitOpts);
  const removed = !stillHeld;
  if (removed) {
    console.log(`✅ Freed branch '${branchName}' from worktree at ${worktreeToRemove}`);
  } else {
    console.warn(`⚠️  Could not free branch '${branchName}' from worktree at ${worktreeToRemove}`);
  }
  return { removed, ...(preservedStash ? { preservedStash } : {}) };
}

/** Remove any worktree currently holding `branchName`, then drop the branch. */
async function cleanupWorktreeHoldingBranch(
  branchName: string,
  gitOpts: GitOptions,
): Promise<void> {
  const worktreeListResult = await Utils.executeGitCommand(
    ["worktree", "list", "--porcelain"],
    gitOpts,
  );

  if (
    !worktreeListResult.success ||
    !worktreeListResult.output.includes(`branch refs/heads/${branchName}`)
  ) {
    return;
  }

  console.log(`⚠️  Branch '${branchName}' is checked out in a worktree, cleaning up...`);
  const worktreeToRemove = findWorktreePathForBranch(worktreeListResult.output, branchName);

  if (worktreeToRemove) {
    const removeResult = await Utils.executeGitCommand(
      ["worktree", "remove", worktreeToRemove, "--force"],
      gitOpts,
    );

    if (!removeResult.success) {
      // Try to forcibly delete the worktree directory and prune
      try {
        rmSync(worktreeToRemove, { recursive: true, force: true });
      } catch {
        // Ignore deletion errors
      }
      await Utils.executeGitCommand(["worktree", "prune"], gitOpts);
    }
    console.log(`✅ Cleaned up worktree at ${worktreeToRemove}`);
  }

  // Delete the branch if it still exists (it might after worktree removal)
  await Utils.executeGitCommand(["branch", "-D", branchName], gitOpts);
}

/** Create `branchName` from the target ref, recovering from worktree conflicts. */
async function createFeatureBranchRef(
  branchName: string,
  { targetBranch, createFromRemote, remoteCommit }: FeatureBase,
  gitOpts: GitOptions,
): Promise<GitCommandResult> {
  // When createFromRemote is true, we couldn't checkout targetBranch (worktree
  // conflict), so create from the remote or local reference instead.
  const createFromRef = remoteCommit ?? (createFromRemote ? `origin/${targetBranch}` : undefined); // undefined means create from HEAD (current branch)

  let createResult = await createBranchWithoutTracking(branchName, createFromRef, gitOpts);

  // If creating from remote ref failed, try the local branch ref
  if (!createResult.success && createFromRemote) {
    console.log(`⚠️  Failed to create from origin/${targetBranch}, trying local ref...`);
    createResult = await createBranchWithoutTracking(branchName, targetBranch, gitOpts);
  }

  // Handle worktree conflict that wasn't caught by the proactive check
  if (!createResult.success && isWorktreeConflictMessage(createResult.error)) {
    console.log(`⚠️  Branch '${branchName}' is still locked by a worktree, forcing cleanup...`);

    // Extract worktree path from error message
    const worktreePath = extractConflictWorktreePath(createResult.error);
    if (worktreePath) {
      // Force remove the worktree
      await Utils.executeGitCommand(["worktree", "remove", worktreePath, "--force"], gitOpts);

      // Also try to delete directory if still exists
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch {
        // Ignore
      }

      // Prune worktree registry
      await Utils.executeGitCommand(["worktree", "prune"], gitOpts);

      // Delete the branch
      await Utils.executeGitCommand(["branch", "-D", branchName], gitOpts);

      console.log(`✅ Force cleaned up worktree at ${worktreePath}`);

      // Retry branch creation with same ref strategy
      createResult = await createBranchWithoutTracking(branchName, createFromRef, gitOpts);
    }
  }

  return createResult;
}

/**
 * Create and check out `branchName` at `startRef` (HEAD when omitted) without
 * writing any upstream tracking config.
 *
 * With git's default `branch.autoSetupMerge`, `checkout -b <name> origin/<x>`
 * records `branch.<name>.remote/merge` in the config. Fleet worktrees share one
 * bare clone's config, and git fails that write immediately when another
 * process holds `config.lock` — after the ref is already created, leaving HEAD
 * detached. `--no-track` avoids the shared write altogether (tracking the base
 * branch is wrong for a feature branch anyway; the first push sets the real
 * upstream). As defense in depth, a lock failure is retried with backoff, and
 * a branch the failed command half-created is checked out instead of failing.
 */
async function createBranchWithoutTracking(
  branchName: string,
  startRef: string | undefined,
  gitOpts: GitOptions,
): Promise<GitCommandResult> {
  const cwd = gitOpts?.cwd;
  const existedBefore = await Utils.gitRefExists(`refs/heads/${branchName}`, { cwd });
  const startCommit = await resolveCommit(startRef ?? "HEAD", gitOpts);

  // `-b` refuses an existing name, so after a lock failure that left the ref
  // behind the retry fails differently and recovery below takes over.
  const args = ["checkout", "--no-track", "-b", branchName, ...(startRef ? [startRef] : [])];
  const result = await executeGitCommandWithConfigLockRetry(args, gitOpts);
  if (result.success || existedBefore || !startCommit) {
    return result;
  }

  const recovered = await recoverHalfCreatedBranch(branchName, startCommit, gitOpts);
  return recovered ?? result;
}

/**
 * Check out a branch a failed `checkout -b` created but did not switch to.
 * Only a branch still pointing at the intended start commit qualifies, so a
 * branch carrying any other commits is never adopted. Returns undefined when
 * there is nothing safe to recover.
 */
async function recoverHalfCreatedBranch(
  branchName: string,
  startCommit: string,
  gitOpts: GitOptions,
): Promise<GitCommandResult | undefined> {
  const branchCommit = await resolveCommit(`refs/heads/${branchName}`, gitOpts);
  if (branchCommit !== startCommit) {
    return undefined;
  }
  if ((await Utils.getCurrentBranch(gitOpts?.cwd)) === branchName) {
    return { success: true, output: "" };
  }
  console.log(`⚠️  Branch '${branchName}' was created but not checked out, recovering...`);
  const checkout = await executeGitCommandWithConfigLockRetry(["checkout", branchName], gitOpts);
  return checkout.success ? checkout : undefined;
}

/** Resolve `ref` to a full commit id, or undefined when it does not resolve. */
async function resolveCommit(ref: string, gitOpts: GitOptions): Promise<string | undefined> {
  const result = await Utils.executeGitCommand(
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    gitOpts,
  );
  const commit = result.output.trim();
  return result.success && commit ? commit : undefined;
}

/**
 * Whether `branch` carries commits that are not reachable from `baseBranch`.
 *
 * Used by session pickup to recognise legacy/interrupted runs that left real
 * work on their recorded branch but no saved implementation report. The base is
 * resolved remote-first by default: fleet bare clones never advance
 * `refs/heads/*` (the fetch refspec writes only `refs/remotes/origin/*`), so a
 * stale local base would report upstream commits as the branch's own work. A
 * normal CLI checkout cuts feature branches from the *local* base, so callers
 * there pass `basePreference: "local-first"`; comparing against a remote base
 * that has not received local commits would present unrelated local commits as
 * landed work. The feature branch keeps local-first so a branch only present
 * remotely still counts. Any missing ref or git failure reports false: an
 * unverifiable branch is never treated as resumable.
 *
 * @param branch - Feature branch to inspect
 * @param baseBranch - Target/base branch the work would be merged into
 * @param options - Optional working directory and base-ref preference
 */
export async function hasCommitsAhead(
  branch: string,
  baseBranch: string,
  options?: { cwd?: string; basePreference?: "remote-first" | "local-first" },
): Promise<boolean> {
  const gitOpts = options?.cwd ? { cwd: options.cwd } : undefined;
  const preferRemoteBase = (options?.basePreference ?? "remote-first") === "remote-first";
  try {
    const baseRef = await resolveComparingRef(baseBranch, gitOpts, preferRemoteBase);
    const branchRef = await resolveComparingRef(branch, gitOpts, false);
    if (!baseRef || !branchRef) return false;

    const result = await Utils.executeGitCommand(
      ["rev-list", "--count", `${baseRef}..${branchRef}`],
      gitOpts,
    );
    if (!result.success) return false;
    const value = result.output.trim();
    return /^\d+$/.test(value) && Number(value) > 0;
  } catch {
    return false;
  }
}

Object.assign(Utils, {
  createFeatureBranch,
  continueFeatureBranch,
  collectLandedWork,
  hasCommitsAhead,
});
