import type { DeliveryCheckpoint } from "../task/delivery-checkpoint";
import { captureError, redactText } from "@devintern/utils";
import type { AgentHarness } from "@devintern/agent-harness";
import { isWorkerTaskProcess, runContext } from "../cli/context";
import type { PrDeliveryFailure } from "../cli/context";
import { PRManager } from "../code-host";
import type { ApprovedPlan, ApprovedPlanSectionInput } from "../code-host/approved-plan-section";
import { isFinalPrDeliveryAttempt, MAX_PR_DELIVERY_ATTEMPTS } from "../task/actioned-without-pr";
import { loadProjectSettings } from "../config/project-settings";
import { applyActionedTransition } from "../task/actioned-transition";
import { linkPullRequestToTask } from "../task/link-pull-request";
import { recordRunPr, recordRunPrFailure, recordRunPush } from "../state/run-recorder";
import { isShuttingDown } from "../cli/shutdown-state";
import { countChangedLines } from "../utils/git-diff-size";
import { readHeadSha } from "../utils/git-head";
import { reportAgentSessionPullRequest } from "../task/agent-session-report";
import { markPullRequestOpened } from "../observability/setup-funnel";
import { parseGitHubPrUrl, recordAgentPrFromUrl } from "../state/worker-state";
import type { TaskTrackerClient } from "../trackers/client";
import type { Task } from "../../types/task-tracker";
import { Utils } from "../utils";
import { findRemoteRefSha } from "../utils/git-remote-branch";
import type { AgentUsageStep } from "../state/run-agent-usage";
import { runAgentHarnessToFixGitHook } from "./git-hook-fixer";
import { logHookErrorToFile } from "./plan";
import type { VerifyConfig } from "./verify";
import type { ResolvedPipelineStep } from "../task/pipeline-config";
import type { StackBase } from "../dependencies/gate";
import { isConfidentialTask } from "../task/confidential";
import { neutralizeTaskCommits } from "../task/confidential-commits";

/** What the local auto-review loop left behind, for the post-PR log line. */
export interface AutoReviewOutcome {
  /** Blocking findings the final review still reported. */
  unresolvedFindings: number;
  /** Markdown list of those findings and why the loop stopped, for the PR body. */
  openFindings?: string;
}

export interface FinalizeContext {
  taskFile: string;
  taskContent: string;
  stdoutOutput: string;
  harness: AgentHarness;
  executablePath: string;
  maxTurns: number;
  taskKey?: string;
  taskSummary?: string;
  enableGit: boolean;
  /** Branch successfully inherited from a prior attempt. */
  resumeBranch?: string;
  /**
   * Set when delivery resumes a deferred run whose implementation had
   * completed: the delivery step that run was in. Earlier steps are skipped.
   */
  resumeFromStep?: string;
  /** What the skipped delivery steps had produced; absent when it was not saved. */
  resumeCheckpoint?: DeliveryCheckpoint;
  task?: Task;
  createPr: boolean;
  /** Treat a run that makes no repository changes as a successful no-op. */
  allowNoChanges: boolean;
  /**
   * PR target and diff base. Starts as the stack base for a stacked run and
   * is switched to the base's merge target when the base merges mid-run
   * (`stack-base-guard.ts`), so read it at use time.
   */
  prTargetBranch: string;
  /** The PR this run is stacked on, when its target is that PR's branch. */
  stackBase?: StackBase;
  /** The operator's replies on a re-queued ad-hoc task, for auto-review prompts. */
  operatorReply?: string;
  /** The plan a person approved on the ticket, when the run implements one. */
  approvedPlan?: ApprovedPlan;
  tracker?: TaskTrackerClient;
  skipComments: boolean;
  hookRetries: number;
  gitAuthor?: { name: string; email: string };
  autoReview: boolean;
  autoReviewIterations: number;
  isPlanRetry: boolean;
  /**
   * `HEAD` captured before the implementation agent started. When it differs
   * after the run, the agent committed its own work, so a clean tree means
   * "nothing left for the pipeline to commit", not "the agent only planned".
   */
  headBeforeRun?: string;
  /**
   * Branch checked out before the implementation agent started. Publish
   * refuses to push when `HEAD` has since moved to another branch, which is
   * the state a stray branch left behind by a misbehaving test produces.
   * Captured locally so the guard works even when the remote probe fails.
   */
  startedBranch?: string;
  /**
   * `origin/<branch>` captured before the implementation agent started, when
   * the run resumed a branch DevIntern had already published. Publish may
   * rewrite that branch with a lease if the agent rebased or amended it.
   */
  publishedBeforeRun?: { branch: string; sha: string };
  prTargetBranchExplicit: boolean;
  requestedPrTargetBranch?: string;
  verify?: VerifyConfig;
  pipelineSteps?: ResolvedPipelineStep[];
  /**
   * Exposed to plugins as `PipelineContext.pipelineDir`; `null` for the built-in
   * default. Required so the compiler rejects a caller that forgets to wire it:
   * an omission would silently send every plugin `null`.
   */
  pipelineDir: string | null;
  artifactPolicy?: import("../artifacts/types").ArtifactPolicy;
  artifactUploader?: import("../artifacts/upload").LoadedArtifactUploader;
  /** Re-run the implementation agent; `label` names its transcript. */
  runRepair?: (
    prompt: string,
    label: string,
    step: AgentUsageStep,
    /** Model for this repair only; default: the implementation's. */
    model?: string,
  ) => Promise<{ kind: "complete"; stdout: string } | { kind: "halted" }>;
  projectSettings: ReturnType<typeof loadProjectSettings>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Read the current `HEAD` commit.
 *
 * @returns `HEAD` SHA as reported by git, or `undefined` when the working
 * directory is not a git repository (or git is unavailable)
 */
export async function readHeadCommit(): Promise<string | undefined> {
  const result = await Utils.executeGitCommand(["rev-parse", "HEAD"]);
  const head = result.output.trim();
  return result.success && head ? head : undefined;
}

/**
 * Read the branch and commit `origin/<current branch>` points at, when this
 * branch is already published and the run's starting HEAD contains it. A
 * resumed run starts from this commit and branch; publish may rewrite that
 * branch with a lease if the agent rebases or amends it.
 *
 * Only `feature/` branches can use the lease, so other branches are not even
 * probed. A fresh branch has no remote-tracking ref, so the network probe is
 * skipped too. When origin has commits HEAD lacks, `undefined` is returned:
 * publishing must report divergence instead of overwriting work the run did
 * not start from.
 *
 * @param options - Optional git working directory
 * @returns The published branch and commit SHA, or `undefined` when they
 *   cannot be used
 */
export async function readPublishedBranch(options?: {
  cwd?: string;
}): Promise<{ branch: string; sha: string } | undefined> {
  const cwd = options?.cwd;
  const branch = await Utils.getCurrentBranch(cwd);
  if (!branch || !branch.startsWith("feature/")) return undefined;
  if (!(await Utils.gitRefExists(`refs/remotes/origin/${branch}`, { cwd }))) return undefined;

  const remote = await Utils.executeGitCommand(
    ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    {
      cwd,
      timeoutMs: 5000,
      env: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
    },
  );
  if (!remote.success) return undefined;
  const sha = findRemoteRefSha(remote.output, `refs/heads/${branch}`);
  if (!sha) return undefined;

  const ancestor = await Utils.executeGitCommand(["merge-base", "--is-ancestor", sha, "HEAD"], {
    cwd,
  });
  return ancestor.success ? { branch, sha } : undefined;
}

/**
 * Whether the implementation agent advanced `HEAD` during this run.
 *
 * Agents sometimes commit their own work and leave a clean tree, which the
 * pipeline's follow-up commit reports as "No changes to commit". Comparing
 * `HEAD` against the value captured before the agent started tells that apart
 * from a plan-only run, which changes nothing.
 *
 * @param ctx - Delivery context carrying the pre-run `HEAD`
 */
export async function headAdvancedDuringRun(ctx: FinalizeContext): Promise<boolean> {
  if (!ctx.headBeforeRun) return false;
  const current = await readHeadCommit();
  return current !== undefined && current !== ctx.headBeforeRun;
}

/**
 * Whether the agent moved `HEAD` only onto commits another remote branch
 * already holds, committing nothing of its own: it checked out or
 * fast-forwarded to existing work, such as a pull request it was asked to
 * verify. Delivering that `HEAD` would open a second PR carrying the other
 * branch's commits.
 *
 * Fetches `origin` first (best effort) so a branch the agent fetched without a
 * tracking ref is still known. The run's own branch on `origin` does not
 * count: commits the agent pushed there are its own work.
 *
 * @param ctx - Delivery context carrying the pre-run `HEAD`
 */
export async function headMovedOntoExistingWork(ctx: FinalizeContext): Promise<boolean> {
  if (!ctx.headBeforeRun) return false;
  const branch = await Utils.getCurrentBranch();
  if (!branch) return false;
  await Utils.executeGitCommand(["fetch", "--quiet", "origin"], {
    timeoutMs: 60_000,
    env: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
  });
  const own = await Utils.executeGitCommand([
    "rev-list",
    "--count",
    "HEAD",
    "--not",
    ctx.headBeforeRun,
    `--exclude=origin/${branch}`,
    "--remotes=origin",
  ]);
  const borrowed = own.success && own.output.trim() === "0";
  if (borrowed) {
    console.log(
      "ℹ️  The agent moved the branch onto commits another remote branch already has and " +
        "committed nothing of its own; they are not delivered as this run's work",
    );
  }
  return borrowed;
}

export function createGitHelpers(ctx: FinalizeContext) {
  const {
    harness,
    executablePath,
    maxTurns,
    taskKey,
    task,
    tracker,
    skipComments,
    hookRetries,
    prTargetBranchExplicit,
    requestedPrTargetBranch,
    projectSettings,
  } = ctx;
  const publishTarget = () => ({
    // A resumed run may have rewritten the commit it started from; the
    // hook-fix verification dry-run and the publish push must both use the
    // same lease so that branch is accepted instead of rejected as
    // non-fast-forward. `expectedBranch` makes a branch switch fail loudly
    // instead of publishing a stray branch. It comes from the branch this run
    // started on, not from the remote probe: the probe returns nothing when
    // `ls-remote` times out or origin moved, and the guard must still hold.
    expectedBranch:
      ctx.startedBranch && ctx.startedBranch.startsWith("feature/")
        ? ctx.startedBranch
        : ctx.publishedBeforeRun?.branch,
    lease: ctx.publishedBeforeRun,
  });
  // Recorded before anything that may push: a stop can kill this process after
  // the remote took the commits and before it gets to say so.
  const recordPushIntent = async () => {
    const branch = await Utils.getCurrentBranch();
    const sha = readHeadSha();
    if (!branch || !sha) return undefined;
    const published = ctx.publishedBeforeRun;
    const push = { branch, sha, before: published?.branch === branch ? published.sha : undefined };
    recordRunPush(push);
    return push;
  };
  const validatePrePushHook = async (phase: string) => {
    let attempt = 0;
    while (attempt <= hookRetries) {
      attempt++;
      const hookResult = await Utils.runPrePushHookLocally({
        verbose: runContext.options.verbose,
      });
      if (hookResult.success) {
        if (attempt === 1) {
          console.log(`✅ ${hookResult.message}`);
        } else {
          console.log(`✅ Pre-push hook passed after ${attempt} attempt(s)`);
        }
        return { success: true, result: hookResult };
      }
      if (hookResult.hookError && attempt <= hookRetries) {
        console.log(
          `\n⚠️  Pre-push hook failed during ${phase} (attempt ${attempt}/${hookRetries + 1})`,
        );
        const target = publishTarget();
        // The fix agent is told to re-run `git push`, so it can publish.
        await recordPushIntent();
        const fixed = await runAgentHarnessToFixGitHook("push", harness, executablePath, maxTurns, {
          hookError: hookResult.hookError,
          expectedBranch: target.expectedBranch,
          lease: target.lease,
        });
        logHookErrorToFile(
          taskKey ?? "unknown",
          "push-local-validation",
          attempt,
          hookResult.hookError,
          fixed !== false,
        );
        if (fixed === "published") {
          console.log(
            `✅ Skipping the pre-push hook re-run: ${harness.displayName} pushed this commit and the hook passed`,
          );
          return { success: true, result: hookResult };
        }
        if (fixed) {
          console.log(
            `\n🔄 Retrying local hook validation after ${harness.displayName} fixed the issues...`,
          );
          continue;
        } else {
          console.log("\n❌ Could not fix pre-push hook errors automatically");
          return { success: false, result: hookResult };
        }
      } else {
        if (attempt > hookRetries) {
          console.log(`\n❌ Max retries (${hookRetries}) exceeded for pre-push hook fixes`);
        }
        console.log(`⚠️  ${hookResult.message}`);
        return { success: false, result: hookResult };
      }
    }
    return {
      success: false,
      result: { message: "Max retries exceeded" },
    };
  };

  const pushWithHookRetry = async () => {
    console.log("\n📤 Pushing branch to remote...");
    let attempt = 0;
    while (attempt <= hookRetries) {
      attempt++;
      // Before every attempt: a hook fix may have added commits of its own.
      if (taskKey && isConfidentialTask(task)) {
        const neutral = await neutralizeTaskCommits({ taskKey, baseBranch: ctx.prTargetBranch });
        if (!neutral.success) return { success: false, result: { message: neutral.error } };
      }
      // Stays unconfirmed through a hook fix, whose agent may push an amended commit.
      const intent = await recordPushIntent();
      const pushResult = await Utils.pushCurrentBranch({
        verbose: runContext.options.verbose,
        ...publishTarget(),
      });
      if (pushResult.success) {
        if (intent) recordRunPush({ ...intent, confirmed: true });
        console.log(`✅ ${pushResult.message}`);
        return { success: true, result: pushResult };
      }
      if (pushResult.hookError && attempt <= hookRetries) {
        console.log(
          `\n⚠️  Git pre-push hook failed during push (attempt ${attempt}/${hookRetries + 1})`,
        );
        const target = publishTarget();
        const fixed = await runAgentHarnessToFixGitHook("push", harness, executablePath, maxTurns, {
          hookError: pushResult.hookError,
          expectedBranch: target.expectedBranch,
          lease: target.lease,
        });
        logHookErrorToFile(
          taskKey ?? "unknown",
          "push",
          attempt,
          pushResult.hookError,
          fixed !== false,
        );
        if (fixed) {
          console.log(
            `\n🔄 Retrying push after ${harness.displayName} fixed and amended the commit...`,
          );
          continue;
        } else {
          console.log("\n❌ Could not fix git pre-push hook errors automatically");
          return { success: false, result: pushResult };
        }
      } else {
        if (attempt > hookRetries) {
          console.log(`\n❌ Max retries (${hookRetries}) exceeded for git hook fixes`);
        }
        console.log(`⚠️  ${pushResult.message}`);
        return { success: false, result: pushResult };
      }
    }
    return {
      success: false,
      result: { message: "Max retries exceeded" },
    };
  };

  // A PR failure on a supported code host tells the tracker so a person can
  // see the branch is pushed without a PR. A retryable failure also flags the
  // run so the worker leaves the ticket unmarked and re-runs it (bounded by
  // MAX_PR_DELIVERY_ATTEMPTS); a permanent one (missing config, 4xx
  // validation) is left unflagged so the ticket is marked actioned. The
  // comment only promises worker re-runs inside a worker process; an
  // interactive CLI run gets neutral re-run guidance instead.
  const notePrCreationFailure = async (
    message: string,
    options: {
      branch?: string;
      permanent?: boolean;
      failureCode?: PrDeliveryFailure["failureCode"];
    } = {},
  ) => {
    // Always on the run record (permanent or not): positive evidence for the
    // dashboard that this run asked for a PR and did not get one (so its branch
    // is worth re-queueing), and a succeeded run without a PR must not read as
    // "nothing to deliver" to a dependent task's gate.
    recordRunPrFailure(message);
    if (runContext.activeTaskContext) {
      runContext.activeTaskContext.prDeliveryFailure = {
        message,
        permanent: options.permanent === true,
        ...(options.failureCode ? { failureCode: options.failureCode } : {}),
      };
      if (!options.permanent) runContext.activeTaskContext.prCreationFailure = message;
    }
    if (!(taskKey && tracker) || skipComments) return;
    const { branch } = options;
    try {
      await tracker.postComment(taskKey, {
        format: "markdown",
        body: [
          "⚠️ **Pull request could not be created**",
          "",
          `${branch ? `The branch \`${branch}\` was pushed, but the` : "The"} pull request failed: ${redactText(message)}`,
          "",
          !isWorkerTaskProcess()
            ? options.permanent
              ? "This needs a configuration or repository fix. Re-run with `--create-pr` after fixing the cause."
              : "Re-run with `--create-pr` after fixing the cause."
            : options.permanent
              ? "This needs a configuration or repository fix, so the worker will not run this ticket again until it changes."
              : isFinalPrDeliveryAttempt(taskKey)
                ? `This was the last of ${MAX_PR_DELIVERY_ATTEMPTS} attempts, so the worker will not re-run this ticket. Edit the ticket to retry.`
                : `The worker will re-run the whole ticket on its next poll (a new agent session), up to ${MAX_PR_DELIVERY_ATTEMPTS} attempts in total, then stop until the ticket changes.`,
        ].join("\n"),
      });
    } catch (error) {
      console.warn(`⚠️  Failed to post PR failure comment: ${(error as Error).message}`);
    }
  };

  const createPrAndTransition = async (
    implementationOutput: string,
    autoReviewOutcome: AutoReviewOutcome | null = null,
    artifactComment?: string,
    approvedPlan?: ApprovedPlanSectionInput,
  ) => {
    console.log("\n🔀 Creating pull request...");
    try {
      if (!task) {
        console.log("⚠️  No task available; skipping pull request creation");
        return;
      }
      const prManager = new PRManager();
      const branchForPr = await Utils.getCurrentBranch();

      if (!branchForPr) {
        console.log("⚠️  Could not determine current branch for PR creation");
        return;
      }
      if (await Utils.isProtectedBranch(branchForPr)) {
        console.error(`\n❌ Cannot create PR from protected branch '${branchForPr}'`);
        console.error("   This indicates a bug - feature branch was not created properly.");
        return;
      }

      // Ensure the PR target branch actually exists on the remote. A wrong or
      // missing target (e.g. `--pr-target-branch main` on a `master` repo) makes
      // GitHub reject the PR with "Validation Failed", leaving a pushed branch
      // and no PR. Fall back to the repo's real default branch in that case.
      const prTargetBranch = ctx.prTargetBranch;
      let effectivePrTargetBranch = prTargetBranch;
      if (
        !(await Utils.remoteBranchExists(prTargetBranch, {
          verbose: runContext.options.verbose,
        }))
      ) {
        const defaultBranch = await Utils.getMainBranchName();
        if (defaultBranch !== prTargetBranch) {
          console.log(
            `⚠️  Target branch '${prTargetBranch}' not found on remote, falling back to '${defaultBranch}'`,
          );
          effectivePrTargetBranch = defaultBranch;
        }
      }

      const prResult = await prManager.createPullRequest(
        task,
        branchForPr,
        effectivePrTargetBranch,
        implementationOutput,
        {
          targetBranchExplicit: prTargetBranchExplicit,
          requestedTargetBranch: requestedPrTargetBranch,
          artifactComment,
          openReviewFindings: autoReviewOutcome?.openFindings,
          approvedPlan,
          isCancelled: isShuttingDown,
        },
      );

      if (prResult.cancelled) {
        console.log("⏹️  Stopping: pull request creation was called off");
        return;
      }

      if (prResult.success) {
        const changeLabel =
          prResult.changeRequest?.provider === "gitlab" ? "Merge request" : "Pull request";
        console.log(`✅ ${changeLabel} created: ${prResult.url}`);
        for (const warning of prResult.warnings ?? []) {
          console.warn(`⚠️  ${warning}`);
        }

        // Register the PR so worker review-polling watches it automatically.
        if (prResult.url) {
          markPullRequestOpened();
          recordAgentPrFromUrl(
            prResult.url,
            branchForPr,
            taskKey,
            prResult.changeRequest,
            countChangedLines(effectivePrTargetBranch),
          );
          const runChange = prResult.changeRequest
            ? {
                repo: prResult.changeRequest.projectPath,
                prNumber: prResult.changeRequest.number,
              }
            : parseGitHubPrUrl(prResult.url);
          recordRunPr({ ...runChange, url: prResult.url });
          await reportAgentSessionPullRequest(prResult.url, changeLabel);
          // Before the actioned transition, whose marker must include this write.
          if (taskKey && tracker) {
            await linkPullRequestToTask({
              tracker,
              taskKey,
              summary: task.summary,
              url: prResult.url,
              skipComments,
            });
          }
        }

        if (taskKey && tracker) {
          // Move the ticket to its actioned status (when configured) and record
          // a local actioned marker so the next sweep does not re-implement it.
          // Never allowed to fail the run that just created the PR.
          await applyActionedTransition({
            tracker,
            task,
            taskKey,
            skipComments,
            projectSettings,
          });
        } else if (skipComments) {
          console.log("\n⏭️  Skipping task tracker status transition (--skip-comments)");
        }

        if (autoReviewOutcome) {
          const { unresolvedFindings } = autoReviewOutcome;
          console.log(
            unresolvedFindings > 0
              ? `\n⚠️  Auto-review ended with ${unresolvedFindings} unresolved finding(s) before push (see summary file for details)`
              : "\n✅ Auto-review was completed before push (see summary file for details)",
          );
        }
        return prResult;
      } else {
        console.log(`⚠️  PR creation failed: ${prResult.message}`);
        // An `origin` on no supported code host is the user's setup, not a
        // fault: nothing to report, flag, or comment on.
        if (!prResult.unsupportedPlatform) {
          // A missing GitHub credential is likewise the user's setup: it is
          // flagged on the run below, but is not a DevIntern error to report.
          if (prResult.failureCode !== "github_not_configured") {
            // prResult.message can quote API errors; captureError redacts
            // token-like substrings.
            captureError(new Error(prResult.message || "PR creation failed"), {
              taskKey,
              stage: "create-pr",
            });
          }
          await notePrCreationFailure(prResult.message || "PR creation failed", {
            branch: branchForPr,
            permanent: prResult.permanent === true,
            ...(prResult.failureCode ? { failureCode: prResult.failureCode } : {}),
          });
        }
      }
    } catch (prError) {
      console.log(`⚠️  PR creation failed: ${(prError as Error).message}`);
      captureError(prError, { taskKey, stage: "create-pr" });
      await notePrCreationFailure((prError as Error).message || "PR creation failed");
    }
    return undefined;
  };
  // --- End shared helpers ---

  return { validatePrePushHook, pushWithHookRetry, createPrAndTransition };
}
