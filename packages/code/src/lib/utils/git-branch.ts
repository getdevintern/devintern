import { branchNameError, remoteBranchRefspec } from "./branch-name";
import { Utils } from "./registry";

/**
 * Resolve the repository default branch, honoring a preferred name when present.
 *
 * The preferred name is kept when it exists locally or on `origin`. Otherwise
 * this falls back to {@link getMainBranchName} so callers that pass a stale
 * conventional default (`master` on a `main` repo, or the reverse) do not
 * issue a doomed `git fetch` for a ref the remote does not have.
 *
 * @param preferredBranch - Optional branch to prefer when it exists
 * @param options - Optional working directory
 */
export async function resolveDefaultBranch(
  preferredBranch?: string,
  options?: { cwd?: string },
): Promise<string> {
  if (preferredBranch) {
    if (
      (await Utils.gitRefExists(`refs/heads/${preferredBranch}`, options)) ||
      (await Utils.gitRefExists(`refs/remotes/origin/${preferredBranch}`, options))
    ) {
      return preferredBranch;
    }

    if (await Utils.remoteBranchExists(preferredBranch, { cwd: options?.cwd })) {
      return preferredBranch;
    }
  }

  return Utils.getMainBranchName(options);
}

/**
 * Detect the repository default branch from remote metadata, with local
 * conventional-branch fallbacks for repositories without a reachable origin.
 *
 * @param options - Optional working directory
 */
export async function getMainBranchName(options?: { cwd?: string }): Promise<string> {
  const gitOptions = options?.cwd ? { cwd: options.cwd } : undefined;

  let sshCommand = process.env.GIT_SSH_COMMAND;
  if (sshCommand === undefined) {
    const configuredSshCommand = await Utils.executeGitCommand(
      ["config", "--get", "core.sshCommand"],
      gitOptions,
    );
    if (!configuredSshCommand.success || !configuredSshCommand.output) {
      sshCommand = "ssh -o BatchMode=yes";
    }
  }

  // Ask the remote first. refs/remotes/origin/HEAD is only a local cache and can
  // remain pointed at `master` after the repository changes its default to `main`.
  const remoteHead = await Utils.executeGitCommand(["ls-remote", "--symref", "origin", "HEAD"], {
    ...gitOptions,
    timeoutMs: 5000,
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "Never",
      ...(sshCommand === undefined ? {} : { GIT_SSH_COMMAND: sshCommand }),
    },
  });
  if (remoteHead.success) {
    const match = remoteHead.output.match(/^ref:\s+refs\/heads\/(.+)\s+HEAD$/m);
    const branchName = match?.[1]?.trim();
    if (branchName) {
      return branchName;
    }
  }

  // Fall back to the cached remote HEAD when origin is temporarily unreachable.
  const cachedRemoteHead = await Utils.executeGitCommand(
    ["symbolic-ref", "refs/remotes/origin/HEAD"],
    gitOptions,
  );
  if (cachedRemoteHead.success) {
    const branchName = cachedRemoteHead.output.replace("refs/remotes/origin/", "").trim();
    if (branchName) {
      return branchName;
    }
  }

  for (const branch of ["main", "master"]) {
    if (await Utils.gitRefExists(`refs/heads/${branch}`, options)) {
      return branch;
    }
    if (await Utils.gitRefExists(`refs/remotes/origin/${branch}`, options)) {
      return branch;
    }
  }

  const currentBranch = await Utils.getCurrentBranch(options?.cwd);
  if (currentBranch === "main" || currentBranch === "master") {
    return currentBranch;
  }

  return "main";
}

/**
 * Detect the repository default branch from local refs only.
 *
 * Same precedence as {@link getMainBranchName} after its remote probe, without
 * ever contacting the remote. Fleet startup probes one orphaned run per repo
 * and `ls-remote` carries a 5s timeout, so an offline or slow remote would
 * serialise worker startup for minutes. The clone's cached `origin/HEAD`
 * (written by `RepoManager.ensureBareClone`) is authoritative here.
 *
 * @param options - Optional working directory
 */
export async function getCachedDefaultBranch(options?: { cwd?: string }): Promise<string> {
  const cachedRemoteHead = await Utils.executeGitCommand(
    ["symbolic-ref", "refs/remotes/origin/HEAD"],
    options?.cwd ? { cwd: options.cwd } : undefined,
  );
  if (cachedRemoteHead.success) {
    const branchName = cachedRemoteHead.output.replace("refs/remotes/origin/", "").trim();
    if (branchName) return branchName;
  }

  for (const branch of ["main", "master"]) {
    if (await Utils.gitRefExists(`refs/heads/${branch}`, options)) {
      return branch;
    }
    if (await Utils.gitRefExists(`refs/remotes/origin/${branch}`, options)) {
      return branch;
    }
  }

  return "main";
}

/**
 * Fetch a branch from `origin` so `refs/remotes/origin/<branch>` exists locally.
 *
 * @param branch - Remote branch name
 * @param options - Verbose logging and working directory
 */
export async function fetchRemoteBranch(
  branch: string,
  options?: { verbose?: boolean; cwd?: string },
): Promise<{ success: boolean; error?: string }> {
  const invalid = branchNameError(branch);
  if (invalid) return { success: false, error: `Invalid branch name: ${invalid}` };
  const gitOptions = options?.cwd ? { cwd: options.cwd, verbose: options?.verbose } : options;

  // Fully qualified and forced, like git's default fetch refspec: a tag with
  // the same name cannot be picked instead, and a force-pushed branch still
  // updates the remote-tracking ref.
  const fetch = await Utils.executeGitCommand(
    ["fetch", "origin", remoteBranchRefspec(branch)],
    gitOptions,
  );
  return fetch.success ? { success: true } : { success: false, error: fetch.error };
}

/**
 * Fetch `branch` and return the commit `origin` has for it, without touching
 * any local branch.
 */
export async function fetchRemoteTip(
  branch: string,
  options?: { verbose?: boolean; cwd?: string },
): Promise<{ success: true; commit: string } | { success: false; error?: string }> {
  const fetch = await Utils.fetchRemoteBranch(branch, options);
  if (!fetch.success) return { success: false, error: fetch.error };
  const tip = await Utils.executeGitCommand(
    ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`],
    options,
  );
  return tip.success
    ? { success: true, commit: tip.output.trim() }
    : { success: false, error: tip.error };
}

/**
 * Pull `origin/<branch>` into the checked-out branch, merging when the two
 * diverged. The explicit flags keep the host's `pull.rebase` and `pull.ff`
 * from changing the outcome. A merge this pull started and could not finish is
 * aborted, so the checkout stays clean at its local commits; one that was
 * already in progress is left alone.
 */
export async function pullWithoutLeftovers(
  branch: string,
  options?: { verbose?: boolean; cwd?: string },
): Promise<{ success: boolean; output: string; error?: string }> {
  const merging = async () =>
    (await Utils.executeGitCommand(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], options))
      .success;
  const mergingBefore = await merging();
  const pull = await Utils.executeGitCommand(
    ["pull", "--no-rebase", "--ff", "--no-edit", "origin", `refs/heads/${branch}`],
    options,
  );
  if (!pull.success && !mergingBefore && (await merging())) {
    const abort = await Utils.executeGitCommand(["merge", "--abort"], options);
    if (!abort.success) {
      console.warn(`⚠️  Could not abort the merge the pull started: ${abort.error}`);
    }
  }
  // A conflicting merge reports on stdout, leaving stderr with the fetch notes.
  return pull.success ? pull : { ...pull, error: [pull.error, pull.output].join("\n").trim() };
}

/**
 * Pull latest commits for a branch from `origin`.
 *
 * Resolves a missing preferred name to the repository default first so a
 * stale `master`/`main` request does not `git fetch` a ref the remote lacks.
 * Fetches the branch from `origin` when it is not available locally before checkout.
 *
 * @param branch - Branch to update
 * @param options - Verbose logging. `startFromRemote` (worker checkouts) only
 * fetches and detaches at the remote tip, leaving local branches where they are.
 */
export async function pullLatestChanges(
  branch: string,
  options?: {
    verbose?: boolean;
    cwd?: string;
    startFromRemote?: boolean;
  },
): Promise<{ success: boolean; message: string }> {
  const verbose = options?.verbose ?? false;
  const cwd = options?.cwd;

  try {
    // Check if we're in a git repository
    if (!(await Utils.isGitRepository(cwd))) {
      return {
        success: false,
        message: "Not in a git repository",
      };
    }

    // Check for uncommitted changes
    if (await Utils.hasUncommittedChanges(cwd)) {
      return {
        success: false,
        message:
          "There are uncommitted changes — skipping the pull. They are backed up under refs/devintern/backups/ when the feature branch is created.",
      };
    }

    const requestedBranch = branch;
    branch = await Utils.resolveDefaultBranch(requestedBranch, { cwd });
    if (verbose && branch !== requestedBranch) {
      console.log(`⚠️  Branch '${requestedBranch}' not found, trying '${branch}'...`);
    }

    const invalid = branchNameError(branch);
    if (invalid) return { success: false, message: `Invalid branch name: ${invalid}` };

    if (options?.startFromRemote) {
      return await detachAtRemoteTip(branch, { verbose, cwd });
    }

    const currentBranch = await Utils.getCurrentBranch(cwd);

    // Switch to target branch if not already on it
    if (currentBranch !== branch) {
      if (verbose) {
        console.log(`📥 Switching to branch '${branch}'...`);
      }
      let targetBranch = branch;
      let fetchedTargetBeforeCheckout = false;

      const targetExistsLocally =
        (await Utils.gitRefExists(`refs/heads/${targetBranch}`, { cwd })) ||
        (await Utils.gitRefExists(`refs/remotes/origin/${targetBranch}`, { cwd }));
      if (!targetExistsLocally) {
        if (verbose) {
          console.log(`📥 Fetching '${targetBranch}' from origin...`);
        }
        await Utils.fetchRemoteBranch(targetBranch, { verbose, cwd });
        fetchedTargetBeforeCheckout = true;
      }

      let switchResult = await Utils.checkoutBranch(targetBranch, { verbose, cwd });

      if (!switchResult.success && !fetchedTargetBeforeCheckout) {
        if (verbose) {
          console.log(`📥 Fetching '${targetBranch}' from origin...`);
        }
        await Utils.fetchRemoteBranch(targetBranch, { verbose, cwd });
        switchResult = await Utils.checkoutBranch(targetBranch, { verbose, cwd });
      }

      if (!switchResult.success) {
        const alternativeBranch = targetBranch === "main" ? "master" : "main";
        const alternativeExists =
          (await Utils.gitRefExists(`refs/heads/${alternativeBranch}`, { cwd })) ||
          (await Utils.gitRefExists(`refs/remotes/origin/${alternativeBranch}`, { cwd }));

        if (alternativeExists) {
          if (verbose) {
            console.log(`⚠️  Branch '${targetBranch}' not found, trying '${alternativeBranch}'...`);
          }
          targetBranch = alternativeBranch;
          switchResult = await Utils.checkoutBranch(targetBranch, { verbose, cwd });
        }
      }

      if (!switchResult.success) {
        return {
          success: false,
          message: `Failed to switch to branch '${branch}': ${switchResult.error}`,
        };
      }

      branch = targetBranch;
    }

    if (verbose) {
      console.log(`📥 Pulling latest changes for branch '${branch}'...`);
    }

    // Pull latest changes
    const pullResult = await pullWithoutLeftovers(branch, { verbose, cwd });

    if (pullResult.success) {
      return {
        success: true,
        message: `Successfully pulled latest changes for '${branch}'`,
      };
    }

    return {
      success: false,
      message: `Failed to pull changes: ${pullResult.error}`,
    };
  } catch (error) {
    return {
      success: false,
      message: `Git pull failed: ${(error as Error).message}`,
    };
  }
}

/** Put the checkout on what `origin` has for `branch`, on a detached HEAD. */
async function detachAtRemoteTip(
  branch: string,
  options: { verbose?: boolean; cwd?: string },
): Promise<{ success: boolean; message: string }> {
  const tip = await fetchRemoteTip(branch, options);
  const checkout = tip.success
    ? await Utils.executeGitCommand(["checkout", "--detach", tip.commit], options)
    : tip;
  return checkout.success
    ? { success: true, message: `Checked out the latest remote '${branch}'` }
    : { success: false, message: `Failed to update to remote '${branch}': ${checkout.error}` };
}

Object.assign(Utils, {
  resolveDefaultBranch,
  getMainBranchName,
  getCachedDefaultBranch,
  fetchRemoteBranch,
  fetchRemoteTip,
  pullWithoutLeftovers,
  pullLatestChanges,
});
