import { ProviderBlockedError } from "@devintern/agent-harness";
import type { ResolvedHarness } from "@devintern/agent-harness";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { GitHubAppAuth } from "../code-host/github/app-auth";
import { WorkerState } from "../state/worker-state";
import { Utils } from "../utils";
import { GIT_CLEAN_ARGS } from "../utils/constants";
import { readHeadSha } from "../utils/git-head";
import { switchBackKeepingWork } from "../utils/git-stage";
import { ensureWorkerFailover } from "../worker/failover";
import { WorktreeBusyError } from "../worker/usage-limit-protocol";
import { setWorktreeGitIdentity } from "../utils/worktree-setup";
import { isCommitAlreadyComplete, runAgentHarnessToFixGitHook } from "../agent/git-hook-fixer";
import type { HookFixOutcome, PushFixLease } from "../agent/git-hook-fixer";
import { retryThroughGitHook } from "../agent/git-hook-retry";
import { runAutoReviewLoop } from "../review/auto-review-loop";
import { processReviewComment } from "../code-host/github/webhook";
import type { WebhookServerConfig } from "../../types/github-webhooks";

import { debugLog, resolveActiveHarness } from "./runtime";

/** Git / config context shared by the review publish helpers. */
export interface ReviewGitContext {
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  baseBranch: string;
  worktreePath: string;
  config: WebhookServerConfig;
  gitAuthor: { name: string; email: string } | undefined;
  harness: ResolvedHarness["harness"];
  executablePath: string;
  maxTurns: number;
  hookRetries: number;
  /** PR branch and commit recorded before the agent ran, so a rebase can be published. */
  lease: PushFixLease | undefined;
}

/** Raw review comment shape accepted by {@link processReviewComment}. */
export type RawReviewComment = Parameters<typeof processReviewComment>[0];

/** Resolve the App bot identity for commit attribution, if configured. */
export async function resolveReviewGitAuthor(
  config: WebhookServerConfig,
): Promise<{ name: string; email: string } | undefined> {
  const githubAppAuth = GitHubAppAuth.fromEnvironment();
  if (!githubAppAuth) return undefined;
  try {
    const gitAuthor = await githubAppAuth.getGitAuthor();
    debugLog(config, `Commits will be authored by: ${gitAuthor.name}`);
    return gitAuthor;
  } catch (error) {
    debugLog(config, `Could not get GitHub App author info: ${(error as Error).message}`);
    return undefined;
  }
}

/** Apply the bot identity to the worktree's git config. */
export async function configureReviewGitAuthor(
  worktreePath: string,
  gitAuthor: { name: string; email: string },
  config: WebhookServerConfig,
): Promise<void> {
  // Per-worktree: concurrent reviews share the repository config.
  await setWorktreeGitIdentity(worktreePath, gitAuthor, { verbose: config.debug });
  console.log(`🤖 Git author set to: ${gitAuthor.name}`);
}

/** Drop comments this worker already addressed; returns the remaining set. */
export function filterAddressedReviewComments(
  owner: string,
  repo: string,
  allRawComments: RawReviewComment[],
): { rawComments: RawReviewComment[]; alreadyAddressed: number } {
  const workerState = new WorkerState();
  const addressedCommentIds = new Set(
    allRawComments
      .filter((c) => workerState.isCommentAddressed(`${owner}/${repo}`, "review", c.id))
      .map((c) => c.id),
  );
  workerState.close();

  const rawComments = allRawComments.filter((c) => !addressedCommentIds.has(c.id));
  return { rawComments, alreadyAddressed: allRawComments.length - rawComments.length };
}

/** Count commits that exist locally ahead of `origin/<branch>`. */
export async function countCommitsAhead(worktreePath: string, branch: string): Promise<number> {
  const result = await Utils.executeGitCommand(["rev-list", "--count", `origin/${branch}..HEAD`], {
    verbose: false,
    cwd: worktreePath,
  });
  return parseInt(result.output?.trim() || "0", 10);
}

/** Run the auto-review loop when the reviewer used an auto-review trigger. */
export async function runTriggeredAutoReview(params: {
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  baseBranch: string;
  worktreePath: string;
  config: WebhookServerConfig;
  reviewBody: string | null;
}): Promise<void> {
  const { owner, repo, prNumber, branch, baseBranch, worktreePath, config, reviewBody } = params;
  console.log(`\n🔄 Auto-review trigger detected: "${reviewBody?.trim()}"`);
  console.log("   Skipping normal review flow, running auto-review loop directly...");

  const autoReviewOutputDir = mkdtempSync(join(tmpdir(), `devintern-auto-review-${prNumber}-`));
  const { harness: reviewHarness, path: reviewPath } = resolveActiveHarness();
  try {
    const autoReviewResult = await runAutoReviewLoop({
      repository: `${owner}/${repo}`,
      prNumber,
      prBranch: branch,
      baseBranch,
      harness: reviewHarness,
      executablePath: reviewPath,
      maxIterations: config.autoReviewMaxIterations,
      minPriority: "medium",
      workingDir: worktreePath,
      outputDir: autoReviewOutputDir,
    });

    if (autoReviewResult.success) {
      console.log(
        `✅ Auto-review completed successfully after ${autoReviewResult.iterations} fix cycle(s)`,
      );
    } else {
      console.warn(
        `⚠️  Auto-review completed but some issues remain after ${autoReviewResult.iterations} fix cycle(s) (stop reason: ${autoReviewResult.stopReason}${autoReviewResult.nonConvergence ? `, ${autoReviewResult.nonConvergence}` : ""})`,
      );
    }

    console.log(`\n✅ Successfully completed auto-review for PR #${prNumber}`);
  } catch (error) {
    if (error instanceof ProviderBlockedError) throw error;
    console.error(`❌ Auto-review loop failed: ${(error as Error).message}`);
    // Don't fall through to normal flow - just return
  }
}

/** Restore the review branch if the agent checked out something else. */
export async function restoreReviewBranch(ctx: ReviewGitContext): Promise<boolean> {
  const currentBranch = await Utils.getCurrentBranch(ctx.worktreePath);
  if (!currentBranch || currentBranch === ctx.branch) {
    return true;
  }

  console.warn(
    `⚠️  Agent switched from '${ctx.branch}' to '${currentBranch}' during execution, switching back...`,
  );
  const switched = switchBackKeepingWork(ctx.worktreePath, ctx.branch);
  if (switched.stashed && !switched.restored) {
    console.warn(
      `⚠️  Could not re-apply uncommitted work; it is still in 'git stash list': ${switched.error}`,
    );
  }
  if (!switched.success) {
    console.error(`❌ Failed to switch back to branch '${ctx.branch}': ${switched.error}`);
    return false;
  }
  console.log(`✅ Switched back to '${ctx.branch}'`);
  return true;
}

/** Run the hook-fix agent in the review worktree. */
function fixReviewHook(
  ctx: ReviewGitContext,
  hookType: "commit" | "push",
  options: { hookError: string; lease?: PushFixLease },
): Promise<HookFixOutcome> {
  return runAgentHarnessToFixGitHook(hookType, ctx.harness, ctx.executablePath, ctx.maxTurns, {
    cwd: ctx.worktreePath,
    expectedBranch: ctx.branch,
    ...options,
  });
}

/** Commit changes the agent left behind, retrying through hook failures. */
export async function commitUncommittedReviewChanges(ctx: ReviewGitContext): Promise<boolean> {
  const verdict = await retryThroughGitHook({
    retries: ctx.hookRetries,
    run: () =>
      Utils.commitChanges(`PR-${ctx.prNumber}`, `Address review feedback`, {
        verbose: ctx.config.debug,
        author: ctx.gitAuthor,
        cwd: ctx.worktreePath,
      }),
    fix: async (hookError) => (await fixReviewHook(ctx, "commit", { hookError })) !== false,
    completedByFix: () => isCommitAlreadyComplete(ctx.worktreePath),
    lines: {
      hookFailed: "Git pre-commit hook failed",
      retrying: `Retrying commit after ${ctx.harness.displayName} fixed the issues...`,
      alreadyCompleted: "Commit already completed during hook fix",
      unfixable: "Could not fix git hook errors automatically",
      budget: "git hook fixes",
    },
  });

  switch (verdict.kind) {
    case "passed":
      console.log("✅ Changes committed successfully");
      return true;
    case "completed_by_fix":
      return true;
    case "failed":
      console.error(`\n❌ Failed to commit changes: ${verdict.result.message}`);
      return false;
    case "gave_up":
      console.error("❌ Failed to commit changes after retries");
      return false;
  }
}

/** Validate the pre-push hook locally, asking the agent to repair failures. */
export async function validateLocalPrePushHook(
  phase: string,
  ctx: ReviewGitContext,
): Promise<boolean> {
  let published = false;
  const verdict = await retryThroughGitHook({
    retries: ctx.hookRetries,
    run: () => Utils.runPrePushHookLocally({ verbose: ctx.config.debug, cwd: ctx.worktreePath }),
    fix: async (hookError) => {
      const outcome = await fixReviewHook(ctx, "push", { hookError, lease: ctx.lease });
      published = outcome === "published";
      return outcome !== false;
    },
    completedByFix: async () => published,
    lines: {
      alreadyCompleted: `Skipping the pre-push hook re-run: ${ctx.harness.displayName} pushed this commit and the hook passed`,
      hookFailed: `Pre-push hook failed during ${phase}`,
      retrying: `Retrying local hook validation after ${ctx.harness.displayName} fixed the issues...`,
      unfixable: "Could not fix pre-push hook errors automatically",
      budget: "pre-push hook fixes",
    },
  });

  if (verdict.kind === "passed") {
    console.log(
      verdict.attempts === 1
        ? `✅ ${verdict.result.message}`
        : `✅ Pre-push hook passed after ${verdict.attempts} attempt(s)`,
    );
    return true;
  }
  if (verdict.kind === "completed_by_fix") return true;
  if (verdict.kind === "failed") {
    console.error(`\n❌ Pre-push hook validation failed: ${verdict.result.message}`);
  }
  return false;
}

/**
 * Put the review branch back at the commit that passed the pre-push hook,
 * dropping whatever an interrupted auto-review committed or left behind.
 */
async function resetToValidatedCommit(ctx: ReviewGitContext, sha: string): Promise<boolean> {
  const git = { verbose: false, cwd: ctx.worktreePath };
  const reset = await Utils.executeGitCommand(["checkout", "-f", "-B", ctx.branch, sha], git);
  if (!reset.success) {
    console.error(`❌ Could not restore the validated commit: ${reset.error}`);
    return false;
  }
  await Utils.executeGitCommand(GIT_CLEAN_ARGS, git);
  return true;
}

/**
 * Optionally run the auto-review loop (skipPush), then re-validate the hook.
 *
 * When the provider refuses the network, only auto-review is given up: the
 * caller still pushes the already validated commit, because a rerun of the
 * event resets the worktree to the remote branch and would lose it.
 */
export async function runAutoReviewBeforePush(
  ctx: ReviewGitContext,
): Promise<{ autoReviewRan: boolean; ok: boolean }> {
  if (!ctx.config.autoReview) {
    return { autoReviewRan: false, ok: true };
  }

  console.log("\n🔄 Running auto-review loop (without pushing)...");
  const autoReviewOutputDir = mkdtempSync(join(tmpdir(), `devintern-auto-review-${ctx.prNumber}-`));
  const { harness: reviewHarness, path: reviewPath } = resolveActiveHarness();
  const validatedSha = readHeadSha(ctx.worktreePath);
  try {
    const autoReviewResult = await runAutoReviewLoop({
      repository: `${ctx.owner}/${ctx.repo}`,
      prNumber: ctx.prNumber,
      prBranch: ctx.branch,
      baseBranch: ctx.baseBranch,
      harness: reviewHarness,
      executablePath: reviewPath,
      maxIterations: ctx.config.autoReviewMaxIterations,
      minPriority: "medium",
      workingDir: ctx.worktreePath,
      outputDir: autoReviewOutputDir,
      skipPush: true, // Don't push during auto-review iterations
    });

    if (autoReviewResult.success) {
      console.log(
        `✅ Auto-review completed successfully after ${autoReviewResult.iterations} fix cycle(s)`,
      );
    } else {
      console.warn(
        `⚠️  Auto-review completed but some issues remain after ${autoReviewResult.iterations} fix cycle(s) (stop reason: ${autoReviewResult.stopReason}${autoReviewResult.nonConvergence ? `, ${autoReviewResult.nonConvergence}` : ""})`,
      );
    }

    // Re-validate local hook after auto-review (auto-review changes may have broken things)
    console.log("\n🔍 Re-validating pre-push hook after auto-review improvements...");
    if (!(await validateLocalPrePushHook("post auto-review validation", ctx))) {
      console.error("❌ Cannot proceed - auto-review changes failed pre-push hook validation");
      return { autoReviewRan: true, ok: false };
    }
    return { autoReviewRan: true, ok: true };
  } catch (error) {
    if (error instanceof ProviderBlockedError) {
      if (!validatedSha || !(await resetToValidatedCommit(ctx, validatedSha))) throw error;
      if (error.harnessName) ensureWorkerFailover().reportProviderBlocked(error.harnessName);
      console.warn(`⚠️  Skipping auto-review: ${error.message}`);
      return { autoReviewRan: false, ok: true };
    }
    console.error(`❌ Auto-review loop failed: ${(error as Error).message}`);
    // Continue with push even if auto-review fails
    return { autoReviewRan: false, ok: true };
  }
}

/** Push the reviewed commits, retrying through pre-push hook failures. */
export async function pushReviewedChanges(
  ctx: ReviewGitContext,
  finalCommitsAhead: number,
  autoReviewRan: boolean,
): Promise<boolean> {
  console.log(
    `\n📤 Pushing ${finalCommitsAhead}${autoReviewRan ? "+ auto-review" : ""} commit(s)...`,
  );

  const verdict = await retryThroughGitHook({
    retries: ctx.hookRetries,
    run: () =>
      Utils.pushCurrentBranch({
        verbose: ctx.config.debug,
        cwd: ctx.worktreePath,
        expectedBranch: ctx.branch,
        lease: ctx.lease,
      }),
    fix: async (hookError) =>
      (await fixReviewHook(ctx, "push", { hookError, lease: ctx.lease })) !== false,
    lines: {
      hookFailed: "Git pre-push hook failed during actual push",
      retrying: `Retrying push after ${ctx.harness.displayName} fixed and amended the commit...`,
      unfixable: "Could not fix git pre-push hook errors automatically",
      budget: "git hook fixes",
    },
  });

  if (verdict.kind === "passed") {
    console.log("✅ Changes pushed successfully");
    return true;
  }
  console.error(
    verdict.kind === "failed"
      ? `\n❌ Failed to push changes: ${verdict.result.message}`
      : "❌ Failed to push changes after retries",
  );
  return false;
}

/** Validate the hook, optionally auto-review, then push the reviewed commits. */
export async function publishReviewChanges(
  ctx: ReviewGitContext,
  finalCommitsAhead: number,
): Promise<boolean> {
  // Step 1: Validate pre-push hook locally BEFORE any push
  console.log("\n🔍 Validating pre-push hook locally (before pushing)...");
  if (!(await validateLocalPrePushHook("initial validation", ctx))) {
    console.error("❌ Cannot proceed without passing pre-push hook validation");
    return false;
  }

  // Step 2: Optionally auto-review locally (with skipPush) and re-validate.
  const { autoReviewRan, ok } = await runAutoReviewBeforePush(ctx);
  if (!ok) {
    return false;
  }

  // Step 3: Now do the actual push (hooks already validated, should succeed)
  return pushReviewedChanges(ctx, finalCommitsAhead, autoReviewRan);
}

/**
 * Prepare the shared review worktree checked out to a PR branch.
 *
 * @param branch - PR head branch name
 * @param verbose - Enable verbose git logging
 * @returns Worktree path, or `null` on failure
 * @throws {WorktreeBusyError} When another live job holds the worktree lease
 */
export async function prepareRepository(branch: string, verbose = false): Promise<string | null> {
  const isGitRepo = await Utils.isGitRepository();
  if (!isGitRepo) {
    console.error("❌ Not in a git repository");
    return null;
  }

  // Prepare the single reusable worktree
  console.log(`   Preparing worktree for ${branch}...`);
  const worktreeResult = await Utils.prepareReviewWorktree(branch, {
    verbose,
  });

  if (!worktreeResult.success) {
    // Another live job holds this branch's worktree: temporary contention the
    // caller defers and retries, not a failure.
    if (worktreeResult.inUse) {
      throw new WorktreeBusyError(`Review worktree busy: ${worktreeResult.error}`);
    }
    console.error(`❌ Failed to prepare worktree: ${worktreeResult.error}`);
    return null;
  }

  console.log(`   Worktree ready at: ${worktreeResult.path}`);
  return worktreeResult.path || null;
}
