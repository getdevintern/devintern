// The branches a task run works with: the PR target branch it is cut from and
// the feature branch the agent commits to, resumed from a prior attempt when
// session pickup found one.
import { join } from "path";
import { isWorkerTaskProcess, runContext } from "../cli/context";
import { failureFromError } from "../state/run-outcome";
import { recordRunBranch } from "../state/run-recorder";
import { finishTaskRun } from "../state/task-run";
import { Utils } from "../utils";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { resolveWorkspaceDir, worktreesDir } from "../workspace/paths";
import { setAsideUnresumedWork } from "./set-aside-kept-work";

/**
 * Resolve the PR target branch: per-task override from the description, else the
 * CLI option, validated against the remote default branch.
 */
export async function resolveEffectiveTargetBranch(
  descriptionText: string | undefined,
  stackedBranch?: string,
): Promise<string> {
  const options = runContext.options;

  // Extract target branch from task description if present
  // This allows per-task branch targeting via patterns like "Target branch: develop"
  // Falls back to --pr-target-branch CLI option (default: main)
  let effectiveTargetBranch = options.prTargetBranch;
  const extractedBranch = Utils.extractTargetBranch(descriptionText) ?? stackedBranch ?? null;

  if (extractedBranch) {
    console.log(
      Utils.extractTargetBranch(descriptionText)
        ? `   🎯 Detected target branch from description: ${extractedBranch}`
        : `   🎯 Using stacked base branch: ${extractedBranch}`,
    );
    if (options.verbose) {
      // Show context around the match for debugging
      const lines = descriptionText?.split("\n") || [];
      const matchingLine = lines.find(
        (line) =>
          line.toLowerCase().includes("target branch") ||
          line.toLowerCase().includes("base branch"),
      );
      if (matchingLine) {
        console.log(
          `      Context: "${matchingLine.substring(0, 100)}${matchingLine.length > 100 ? "..." : ""}"`,
        );
      }
    }
    effectiveTargetBranch = extractedBranch;
  } else {
    console.log(`   🎯 Using target branch: ${effectiveTargetBranch} (from CLI option)`);
  }

  // Validate the target branch actually exists on the remote. A wrong or missing
  // target (e.g. `--pr-target-branch main` on a `master` repo) otherwise makes GitHub
  // reject the PR with "Validation Failed", leaving a pushed branch and no PR. Fall
  // back to the repo's real default branch so the PR target, the feature-branch base,
  // and the auto-review diff base all stay consistent.
  if (
    options.git &&
    !(await Utils.remoteBranchExists(effectiveTargetBranch, { verbose: options.verbose }))
  ) {
    const defaultBranch = await Utils.getMainBranchName();
    if (defaultBranch !== effectiveTargetBranch) {
      console.log(
        `   ⚠️  Target branch '${effectiveTargetBranch}' not found on remote, falling back to '${defaultBranch}'`,
      );
      effectiveTargetBranch = defaultBranch;
    }
  }
  return effectiveTargetBranch;
}

/**
 * Create (or resume) the feature branch before the agent runs, and prepare the
 * fleet worktree when one is configured. Exits when branch creation fails.
 */
export async function ensureFeatureBranch(input: {
  taskKey: string;
  workflowKey: string;
  effectiveTargetBranch: string;
  resumeBranch?: string;
}): Promise<boolean> {
  const { taskKey, workflowKey, effectiveTargetBranch, resumeBranch } = input;
  const options = runContext.options;

  // Create feature branch before running Agent (unless disabled)
  if (options.git) {
    // Session pickup: a prior attempt's branch is inherited when it still
    // exists, so already-landed work survives. A missing branch falls back to
    // the normal fresh-branch path below.
    // Before any checkout: uncommitted work of a deferred run belongs to its
    // branch, and neither another branch nor the fresh-branch cleanup gets it.
    await setAsideOrAbandon(resumeBranch);
    if (resumeBranch) {
      console.log(`\n♻️  Resuming prior attempt's branch '${resumeBranch}'...`);
      const repo = process.env[WORKSPACE_REPO_ENV];
      const resumed = await Utils.continueFeatureBranch(resumeBranch, {
        ownedWorktreeRoot: repo ? join(worktreesDir(resolveWorkspaceDir()), repo) : undefined,
      });
      if (resumed.success) {
        console.log(`✅ ${resumed.message}`);
        recordRunBranch(resumed.branchName);
        // A deferred run's keep marker stays until its work is committed
        // (releaseSavedDeferredKeep): this run can still be stopped first.
        if (process.env[WORKSPACE_REPO_ENV]) {
          await Utils.prepareWorktreeForAgent(process.cwd());
        }
        return true;
      }
      console.warn(`⚠️  ${resumed.message}; starting a fresh branch instead`);
      await setAsideOrAbandon(undefined);
    }

    console.log("\n🌿 Creating feature branch...");
    const branchResult = await Utils.createFeatureBranch(workflowKey, effectiveTargetBranch, {
      startFromRemote: isWorkerTaskProcess(),
    });

    if (branchResult.success) {
      console.log(`✅ ${branchResult.message}`);
      // Record the actual branch (it can gain an attempt suffix) so the
      // dashboard shows which branch a run worked on.
      recordRunBranch(branchResult.branchName);
    } else {
      // Branch creation failed - this is critical for safety
      console.error(`\n❌ Failed to create feature branch: ${branchResult.message}`);

      if (branchResult.message.includes("uncommitted changes")) {
        console.error("Please commit or stash your changes before running devintern.");
        console.error('You can use: git add . && git commit -m "your commit message"');
      } else {
        console.error(
          "Cannot proceed without a feature branch to prevent accidental commits to main/master.",
        );
        console.error(`\nPlease create a feature branch manually:`);
        console.error(`   git checkout -b feature/${workflowKey.toLowerCase()}`);
        console.error(`\nThen run devintern again with --no-git flag:`);
        console.error(`   devintern ${taskKey} --no-git`);
      }

      await finishTaskRun("abandoned", "feature branch creation failed", {
        failure: failureFromError(new Error(branchResult.message), "branch"),
      });
      // Release lock before exiting
      if (runContext.lockManager) {
        runContext.lockManager.release();
      }
      process.exit(1);
    }
  }

  // Fleet worktrees are created at the repository's default branch, while
  // the task may target another base branch. Install only after branch
  // preparation so dependencies match the checkout the agent will inspect.
  // This subprocess already carries the workspace/repo/team environment,
  // including private-registry credentials. The same placement also makes
  // persistent automation worktrees reinstall on every occurrence and keeps
  // dependency directories out of the destructive pre-branch cleanup.
  if (process.env[WORKSPACE_REPO_ENV]) {
    await Utils.prepareWorktreeForAgent(process.cwd());
  }
  return false;
}

/**
 * {@link setAsideUnresumedWork}, ending the run when the work could not be
 * moved out of the way: going on would clean it away.
 */
async function setAsideOrAbandon(resumeBranch: string | undefined): Promise<void> {
  const result = await setAsideUnresumedWork(resumeBranch);
  if (result.ok) return;
  console.error(`\n❌ ${result.message}`);
  await finishTaskRun("abandoned", "could not set aside a deferred run's uncommitted work", {
    failure: failureFromError(new Error(result.message), "branch"),
  });
  runContext.lockManager?.release();
  process.exit(1);
}
