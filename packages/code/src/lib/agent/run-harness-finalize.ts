import { writeFileSync } from "fs";
import { isTrialRun } from "../automation/trial-env";
import { dirname, join } from "path";
import {
  buildHarnessInvocation,
  buildPromptArgs,
  resolveExecutablePathWithRetry,
  UsageLimitError,
} from "@devintern/agent-harness";
import { captureError } from "@devintern/utils";
import { runContext } from "../cli/context";
import { isShuttingDown } from "../cli/shutdown-state";
import { reportAgentSessionOpeningPullRequest } from "../task/agent-session-report";
import { RunArtifactRegistry } from "../artifacts/registry";
import { resolveOutputDir, taskOutputDir } from "../config/output-dir";
import {
  filterByPriority,
  getPRDiff,
  parseReviewFeedback,
  runAgentPrompt,
  runAutoReviewLoop,
} from "../review/auto-review-loop";
import { autoReviewStage, formatOpenReviewFindings } from "../review/auto-review-result";
import { noteRunFailure, recordRunStage } from "../state/run-recorder";
import {
  failureFromError,
  failureStageName,
  formatFailureCause,
  tagOutcomeClass,
} from "../state/run-outcome";
import type { RunFailure } from "../state/run-outcome";
import { Utils } from "../utils";
import { isCommitAlreadyComplete, runAgentHarnessToFixGitHook } from "./git-hook-fixer";
import { resolveAgentEffort, resolveAgentModel } from "./model";
import { createPlanImplementationPrompt, detectPlanOnlyBehavior, logHookErrorToFile } from "./plan";
import {
  createGitHelpers,
  headAdvancedDuringRun,
  headMovedOntoExistingWork,
  readHeadCommit,
} from "./run-harness-git";
import type { AutoReviewOutcome, FinalizeContext } from "./run-harness-git";
import { agentSandboxPolicy, getSandbox } from "./sandbox";
import { agentTimeoutMinutes, runAgentProcess } from "./agent-process";
import { completedSummaryBeforeLimit, hasCompleteSummary } from "./completed-before-limit";
import { harnessSpawnEnv } from "./spawn";
import { createHarnessLogSink, harnessRoundLabel } from "../observability/harness-logs";
import { currentAgentRound, nextAgentRound } from "./agent-rounds";
import type { AgentRounds } from "./agent-rounds";
import { runTaskSteps } from "../task/step-runner";
import { skipCompletedSteps } from "../task/skip-completed-steps";
import { restoreDeliveryCheckpoint, withDeliveryCheckpoint } from "../task/delivery-checkpoint";
import type { TaskStep, TaskStepResult } from "../task/step-runner";
import type { ReviewFeedback } from "../../types/auto-review";
import type { StepAgentOptions } from "../../types/settings";
import type { AutoReviewStepConfig } from "../task/pipeline-config";
import { repairModel } from "./step-agent";
import type { PipelineContext } from "../task/pipeline-registry";
import { isHarnessDeferralError, throwIfProviderBlocked } from "./provider-block";
import { buildRepairPrompt, verifyDependencies, verifyImplementation } from "./verify";
import { withImplementationSummary } from "./implementation-summary";
import {
  noopOutcomeReason,
  parseImplementationOutcome,
  trimAfterFinalReport,
} from "./implementation-outcome";
import { DeliveryBriefing } from "./delivery-summary";
import { resolveRunIdentity } from "../task/run-identity";
import { describeMissingStackBase, ensureStackBase } from "./stack-base-guard";
import { isConfidentialTask } from "../task/confidential";
import { neutralizeTaskCommits } from "../task/confidential-commits";
import { rewordWipCommits } from "../task/wip-commit-message";
import { confidentialPushHold } from "./confidential-push-hold";
import { prepareArtifactPublication, recordArtifactPublication } from "./pr-artifacts";
import { reportPipelineHalt } from "./pipeline-halt-report";
import { finishTrialDelivery } from "./trial-delivery";
import type { RunStackDeps } from "../dependencies/stack-run";
import { recordDeliveredHead } from "./run-delivery-head";
import { postDeliverySummary, willPostTicketComment } from "./run-delivery-summary-comment";

type GitHelpers = ReturnType<typeof createGitHelpers>;

export interface DeliveryState extends PipelineContext {
  context: FinalizeContext;
  helpers: GitHelpers;
  planRetry: boolean;
  autoReviewOutcome: AutoReviewOutcome | null;
  hookValidated: boolean;
  /**
   * Set when the push failed for a reason that is the user's setup (a
   * pre-push hook the agent could not satisfy, a remote refusal), so the
   * halt must not reach error tracking as a DevIntern defect.
   */
  pushFailureIsUserSide?: boolean;
  pendingFeedback?: ReviewFeedback;
  failedPlugin?: boolean;
  implementationStepSeen: boolean;
  /**
   * Set when a delivery with nothing to commit was accepted: by
   * `--allow-no-changes`, or by the agent's `noop`/`blocked` marker on an
   * ad-hoc or automation run.
   */
  noChanges: boolean;
  /** Set when the stacked base closed unmerged mid-run (see `stack-base-guard.ts`). */
  stackBlocked?: string;
  /** Host configuration that made the commit fail (no git identity, broken signing). */
  commitConfigError?: string;
  /** Original implementation summary plus every later pass (PR body, stage report). */
  briefing: DeliveryBriefing;
  /** Rounds run so far per repeated agent role (`verify`, `implementation retry`). */
  agentRounds: AgentRounds;
  /** Plugin step running now: the default label of its `runAgentPrompt` transcripts. */
  activeStep?: string;
}

/** Commit once, allowing the agent to repair pre-commit hook failures. */
async function commitWithHookRetry(ctx: FinalizeContext, taskKey: string, taskSummary: string) {
  let attempt = 0;
  while (attempt <= ctx.hookRetries) {
    attempt++;
    const result = await Utils.commitChanges(taskKey, taskSummary, {
      verbose: runContext.options.verbose,
      author: ctx.gitAuthor,
      confidential: isConfidentialTask(ctx.task),
    });
    if (result.success) {
      console.log(`✅ ${result.message}`);
      return { success: true, result };
    }
    if (result.configError) {
      // Host configuration, not a hook: an agent cannot fix it, so fail fast.
      console.log(`\n❌ ${result.message}`);
      return { success: false, result };
    }
    if (result.hookError && attempt <= ctx.hookRetries) {
      console.log(`\n⚠️  Git hook failed (attempt ${attempt}/${ctx.hookRetries + 1})`);
      const fixed = await runAgentHarnessToFixGitHook(
        "commit",
        ctx.harness,
        ctx.executablePath,
        ctx.maxTurns,
        { hookError: result.hookError },
      );
      logHookErrorToFile(taskKey, "commit", attempt, result.hookError, fixed !== false);
      if (fixed) {
        if (await isCommitAlreadyComplete()) {
          console.log("✅ Commit already completed during hook fix");
          return {
            success: true,
            result: { message: `Successfully committed changes for ${taskKey} (via hook fix)` },
          };
        }
        console.log("\n🔄 Retrying commit after Agent fixed the issues...");
        continue;
      }
      console.log("\n❌ Could not fix git hook errors automatically");
      return { success: false, result };
    }
    if (attempt > ctx.hookRetries) {
      console.log(`\n❌ Max retries (${ctx.hookRetries}) exceeded for git hook fixes`);
    }
    console.log(`⚠️  ${result.message}`);
    return { success: false, result };
  }
  return { success: false, result: { message: "Max retries exceeded" } };
}

/** Retry a plan-only agent once and commit its implementation. */
async function implementPlan(
  ctx: FinalizeContext,
  taskKey: string,
  taskSummary: string,
  planPath: string,
): Promise<string | undefined> {
  console.log(
    "\n🔄 Agent created a plan but didn't implement it. Re-running to execute the plan...",
  );
  if (planPath !== "PLAN_DETECTED_NO_PATH") console.log(`   Plan file detected: ${planPath}`);
  const prompt = withImplementationSummary(
    createPlanImplementationPrompt(planPath, ctx.taskContent),
    // A plan retry only comments when it opens a PR (see postDeliverySummary).
    { postsTicketComment: ctx.createPr && willPostTicketComment(ctx) },
  );
  const resolvedPath = await resolveExecutablePathWithRetry(ctx.executablePath, {
    displayName: ctx.harness.displayName,
  });
  const model = resolveAgentModel(ctx.harness.name);
  const effort = resolveAgentEffort();
  const { args, env: agentEnv } = await buildHarnessInvocation(ctx.harness, resolvedPath, {
    maxTurns: ctx.maxTurns,
    skipPermissions: true,
    workingDir: process.cwd(),
    model,
    effort,
  });
  const spawnArgs = [...args, ...buildPromptArgs(ctx.harness, prompt)];
  const exit = await runAgentProcess(
    {
      resolvedPath,
      args: spawnArgs,
      spawnOptions: { stdio: ["ignore", "pipe", "pipe"], env: harnessSpawnEnv(agentEnv) },
      sandbox: await getSandbox(ctx.harness.name),
      policy: agentSandboxPolicy(),
      sink: createHarnessLogSink({
        harness: ctx.harness,
        label: "plan-retry",
        taskKey,
        cwd: process.cwd(),
        command: [resolvedPath, ...spawnArgs],
      }),
    },
    {
      harness: ctx.harness,
      call: { step: "implement", model, effort },
      timeoutMinutes: agentTimeoutMinutes(),
      echo: true,
      completedOutput: completedSummaryBeforeLimit,
      completeResult: hasCompleteSummary,
    },
  );
  if (exit.kind === "usage_limited") {
    throw new UsageLimitError(exit.usage.resetsAt, exit.usage.period, exit.usage.source);
  }
  if (exit.kind === "spawn_error") {
    console.error(`❌ Failed to re-run Agent: ${exit.error.message}`);
    return undefined;
  }
  if (exit.kind === "exited") throwIfProviderBlocked(ctx.harness, { ...exit, exitCode: exit.code });
  console.log("\n" + "=".repeat(60));
  if (exit.kind === "timed_out" || exit.code !== 0) {
    console.log("⚠️  Plan implementation failed");
    return undefined;
  }
  const output = exit.stdout;

  console.log("✅ Plan implementation completed");
  if (output.trim()) {
    try {
      const summaryFile = join(dirname(ctx.taskFile), "implementation-summary.md");
      const report = trimAfterFinalReport(output);
      writeFileSync(summaryFile, `# Plan Implementation Output\n\n${report}`, "utf8");
      console.log(`\n💾 Updated implementation summary: ${summaryFile}`);
    } catch (error) {
      console.warn(`⚠️  Failed to save implementation summary: ${error}`);
    }
  }
  console.log("\n📝 Committing plan implementation changes...");
  const result = await Utils.commitChanges(taskKey, taskSummary, {
    verbose: runContext.options.verbose,
    author: ctx.gitAuthor,
    confidential: isConfidentialTask(ctx.task),
  });
  if (result.success) {
    console.log(`✅ ${result.message}`);
    return output;
  }
  if (result.message === "No changes to commit" && (await hasAgentCommitsToDeliver(ctx))) {
    // The plan agent committed its own work, so the tree is clean even though
    // the branch now holds the implementation. Deliver those commits instead
    // of failing the run for lacking an extra pipeline commit.
    console.log("✅ Delivering implementation commits created by the plan agent");
    return output;
  }
  console.log(`⚠️  ${result.message}`);
  console.log(
    'You can commit changes manually with: git add . && git commit -m "feat: implement task"',
  );
  return undefined;
}

/**
 * Whether the branch already carries commits the pipeline should deliver
 * instead of requiring an extra commit for a clean-tree assumption.
 *
 * The agent (or the plan retry) may have committed its own work. The branch is
 * created from the PR target, so commits ahead of it are this run's
 * implementation; a protected or target branch is never accepted.
 *
 * @param ctx - Delivery context providing the PR target branch.
 */
async function hasAgentCommitsToDeliver(ctx: FinalizeContext): Promise<boolean> {
  const currentBranch = await Utils.getCurrentBranch();
  const targetBranch = ctx.prTargetBranch.replace(/^origin\//, "");
  if (!currentBranch || currentBranch === targetBranch) return false;
  if (await Utils.isProtectedBranch(currentBranch)) return false;
  return (await commitsAheadOfTarget(ctx)) > 0;
}

/**
 * Count commits on the current branch that are not on the PR target branch.
 *
 * @param ctx - Delivery context (provides the PR target branch).
 * @returns Commit count, or 0 when the base ref cannot be resolved.
 */
async function commitsAheadOfTarget(ctx: FinalizeContext): Promise<number> {
  const branchName = ctx.prTargetBranch.replace(/^origin\//, "");
  const remoteBase = `refs/remotes/origin/${branchName}`;
  const base = (await Utils.gitRefExists(remoteBase)) ? remoteBase : `refs/heads/${branchName}`;
  const result = await Utils.executeGitCommand(["rev-list", "--count", `${base}..HEAD`]);
  if (!result.success) return 0;
  const value = result.output.trim();
  return /^\d+$/.test(value) ? Number(value) : 0;
}

/**
 * Whether this run may take the agent's own outcome marker as the reason a
 * delivery has nothing to commit: ad-hoc tasks (`devintern worker add`, origin
 * `local`) and scheduled or manual automation runs. Tracker-ticket runs are
 * deliberately excluded: a no-op there raises its own questions (ticket
 * transition, comment), so they still need `--allow-no-changes`.
 */
function acceptsReportedNoChangeOutcome(): boolean {
  const { origin } = resolveRunIdentity(process.env);
  return origin === "local" || origin === "scheduled" || origin === "manual";
}

/**
 * Accept a delivery with nothing to commit on the agent's outcome marker.
 *
 * `noop` is a no-op (`noop: …` reason); `done` (goal met outside the repo) is a
 * plain success that stats count as shipped; `blocked` stops delivery so the run
 * escalates. No marker and `partial` still fail without `--allow-no-changes`.
 *
 * @returns True when the no-change delivery was accepted
 */
function acceptReportedNoChangeOutcome(state: DeliveryState): boolean {
  if (!acceptsReportedNoChangeOutcome()) return false;
  const reported = parseImplementationOutcome(state.output);
  if (reported?.status === "noop") {
    state.noChanges = true;
    const reason = noopOutcomeReason(reported);
    if (runContext.activeTaskContext) runContext.activeTaskContext.noopDeliveryReason = reason;
    console.log(
      `✅ The agent reported nothing to change; recording a successful no-op (${reason})`,
    );
    return true;
  }
  if (reported?.status !== "done" && reported?.status !== "blocked") return false;
  state.noChanges = true;
  console.log(
    reported.status === "done"
      ? "✅ The agent reported the goal met without repository changes"
      : "🛑 The agent reported the goal as blocked and made no changes",
  );
  return true;
}

/**
 * Give WIP commits saved by a stopped run the implementation message, before
 * verify and auto-review record the head. `HEAD` moving here is not the agent
 * committing, so an untouched pre-run baseline moves with it.
 */
async function rewordSavedWork(ctx: FinalizeContext): Promise<void> {
  const { taskKey, taskSummary } = ctx;
  if (!(taskKey && taskSummary)) return;
  const head = await readHeadCommit();
  await rewordWipCommits({
    taskKey,
    taskSummary,
    confidential: isConfidentialTask(ctx.task),
    baseBranch: ctx.prTargetBranch,
  });
  if (head !== undefined && head === ctx.headBeforeRun) {
    ctx.headBeforeRun = (await readHeadCommit()) ?? head;
  }
}

/**
 * Commit the implementation, including the existing plan-only retry. Saved WIP
 * commits get the implementation message, and a confidential task's commits,
 * including any the agent made itself, are left with neutral messages.
 */
export async function commitImplementation(state: DeliveryState): Promise<boolean> {
  if (!(await commitImplementationChanges(state))) return false;
  if (state.committed && !state.noChanges) await rewordSavedWork(state.context);
  const { taskKey, task, prTargetBranch } = state.context;
  if (!(taskKey && isConfidentialTask(task))) return true;
  return (await neutralizeTaskCommits({ taskKey, baseBranch: prTargetBranch })).success;
}

async function commitImplementationChanges(state: DeliveryState): Promise<boolean> {
  const ctx = state.context;
  const { taskKey, taskSummary } = ctx;
  if (!(ctx.enableGit && taskKey && taskSummary)) return false;
  console.log("\n📝 Committing changes...");
  const outcome = await commitWithHookRetry(ctx, taskKey, taskSummary);
  if (outcome.success) {
    state.committed = true;
    return true;
  }
  if ("configError" in outcome.result && outcome.result.configError) {
    state.commitConfigError = outcome.result.configError;
    return false;
  }

  const noChanges = outcome.result.message === "No changes to commit";
  const headAdvanced = noChanges && (await headAdvancedDuringRun(ctx));
  // HEAD moved only onto another branch's commits: none are this run's work.
  const borrowed = headAdvanced && (await headMovedOntoExistingWork(ctx));

  // The agent committed its own work during this run. A clean tree only means
  // the pipeline has nothing left to commit, so deliver those commits instead
  // of misreading the completion summary as plan-only work.
  if (noChanges && headAdvanced && !borrowed && (await hasAgentCommitsToDeliver(ctx))) {
    state.committed = true;
    console.log("✅ Delivering implementation commits created by the agent");
    return true;
  }

  // Only a run whose HEAD never moved can be plan-only. Plan language in the
  // transcript is otherwise just part of an ordinary completion report.
  // A resumed delivery ran no agent session: its output is the earlier report.
  const planPath =
    noChanges && !headAdvanced && !ctx.resumeFromStep ? detectPlanOnlyBehavior(state.output) : null;
  if (planPath && !ctx.isPlanRetry) {
    const output = await implementPlan(ctx, taskKey, taskSummary, planPath);
    if (output !== undefined) {
      state.output = state.briefing.rebase(output);
      state.planRetry = true;
      state.committed = true;
      return true;
    }
    return false;
  }

  if (noChanges && !borrowed) {
    // Fallback when the pre-run HEAD could not be captured: agents sometimes
    // commit their own work. The branch starts at the PR target, so commits
    // ahead of it are this run's implementation; deliver them rather than
    // requiring an extra commit. A protected or target branch is never accepted.
    const currentBranch = await Utils.getCurrentBranch();
    const targetBranch = ctx.prTargetBranch.replace(/^origin\//, "");
    if (
      currentBranch &&
      currentBranch !== targetBranch &&
      !(await Utils.isProtectedBranch(currentBranch)) &&
      (await commitsAheadOfTarget(ctx)) > 0
    ) {
      state.committed = true;
      console.log(
        ctx.resumeBranch === currentBranch
          ? "✅ Delivering implementation commits inherited from the prior attempt"
          : "✅ Delivering implementation commits created by the agent",
      );
      return true;
    }
  }

  if (noChanges && acceptReportedNoChangeOutcome(state)) return true;

  if (outcome.result.message === "No changes to commit" && ctx.allowNoChanges) {
    // Recurring jobs can legitimately decide there is nothing to do. Record
    // the delivery as a successful no-op so the run does not fail merely
    // because there is no commit to publish.
    state.noChanges = true;
    console.log("✅ No changes were required; treating the run as a successful no-op");
    return true;
  }

  console.log(
    'You can commit changes manually with: git add . && git commit -m "feat: implement task"',
  );
  return false;
}

/** Validate hooks and run optional local auto-review before the push. */
export async function reviewImplementation(
  state: DeliveryState,
  config: AutoReviewStepConfig = {},
): Promise<boolean> {
  const ctx = state.context;
  if (!(ctx.enableGit && ctx.createPr && ctx.task)) return true;
  console.log("\n🔍 Validating pre-push hook locally (before pushing)...");
  const initial = await state.helpers.validatePrePushHook(
    state.planRetry ? "plan implementation validation" : "initial validation",
  );
  if (!initial.success) {
    console.log("   Cannot proceed without passing pre-push hook validation");
    return false;
  }
  state.hookValidated = true;
  if (state.planRetry) return true;

  const branch = await Utils.getCurrentBranch();
  if (!(ctx.autoReview && branch)) return true;
  const reviewStartedAt = Date.now();
  try {
    console.log("\n🔄 Running auto-review loop (without pushing)...");
    const baseOutputDir = resolveOutputDir();
    const taskDir = ctx.taskKey
      ? taskOutputDir(ctx.taskKey)
      : join(baseOutputDir, `auto-review-${Date.now()}`);
    const result = await runAutoReviewLoop({
      repository: "local/repo",
      prNumber: 0,
      prBranch: branch,
      baseBranch: ctx.prTargetBranch,
      harness: ctx.harness,
      executablePath: ctx.executablePath,
      stepAgent: config,
      maxIterations: config.maxIterations ?? ctx.autoReviewIterations,
      minPriority: config.minSeverity ?? "medium",
      workingDir: process.cwd(),
      outputDir: taskDir,
      onArtifact: async (artifact) => {
        await state.artifacts.addFile(artifact);
      },
      skipPush: true,
      ...(ctx.operatorReply ? { operatorReply: ctx.operatorReply } : {}),
      reportedBlocker: state.briefing.reportedBlocker(),
    });
    const summaryPath = join(taskDir, "auto-review-summary.json");
    writeFileSync(summaryPath, JSON.stringify(result, null, 2));
    await state.artifacts.addFile({
      key: "auto-review",
      path: summaryPath,
      title: "Auto-review summary",
      kind: "verification",
      mediaType: "application/json",
    });
    console.log(`\n📄 Auto-review summary saved to: ${summaryPath}`);
    recordRunStage("auto_review", autoReviewStage(result, reviewStartedAt));
    state.autoReviewOutcome = {
      unresolvedFindings: result.unresolved.length,
      openFindings: formatOpenReviewFindings(result),
    };
    state.briefing.recordAutoReview(result);
    console.log("\n🔍 Re-validating pre-push hook after auto-review improvements...");
    const postReview = await state.helpers.validatePrePushHook("post auto-review validation");
    if (!postReview.success) {
      console.log("   Cannot proceed - auto-review changes failed pre-push hook validation");
      return false;
    }
    state.hookValidated = true;
  } catch (error) {
    if (isHarnessDeferralError(error)) throw error;
    state.hookValidated = false;
    recordRunStage("auto_review", autoReviewStage(error, reviewStartedAt));
    console.warn(
      `\n⚠️  Auto-review loop failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.log("   Continuing with push and PR creation...");
  }
  return true;
}

/**
 * Classify a failed push: a pre-push hook the agent could not satisfy is the
 * agent's work failing; any other push failure is DevIntern's git step (or
 * the environment, for credentials and network).
 *
 * `hookError` alone does not prove a hook ran: the push helper sets it for
 * every failure except divergence, so the repo must also have a pre-push
 * hook. A hook failure is classed `agent` without the environment check,
 * because the hook's test output can mention `ECONNREFUSED` or `429`. A
 * server-side refusal (`remoteRejection`) is the user's setup: `environment`.
 */
async function notePushFailure(result: {
  message?: string;
  hookError?: unknown;
  remoteRejection?: unknown;
}): Promise<boolean> {
  const error = new Error(`push failed: ${result.message ?? "unknown error"}`);
  if (result.remoteRejection) {
    // The remote's own rule (token scope, branch protection) refused it.
    tagOutcomeClass(error, "environment", { definite: true });
  } else if (result.hookError && (await Utils.hasPrePushHook())) {
    tagOutcomeClass(error, "agent", { definite: true });
  }
  const failure = failureFromError(error, "publish");
  noteRunFailure(failure);
  return failure.outcomeClass === "agent" || failure.outcomeClass === "environment";
}

const INTERRUPTED_BEFORE_PUBLISH: TaskStepResult = {
  kind: "halt",
  haltKind: "stop",
  reason: "Interrupted before publishing",
};

/** Push, comment, and create a PR after the commit/review phases. */
export async function publishImplementation(state: DeliveryState): Promise<TaskStepResult | void> {
  const ctx = state.context;
  const { taskKey, taskSummary } = ctx;
  if (!(ctx.enableGit && taskKey && taskSummary)) return;
  if (isTrialRun()) return finishTrialDelivery(state);
  if (ctx.createPr && ctx.task) {
    // The briefing carries the final outcome: auto-review can have resolved a blocker.
    const held =
      isConfidentialTask(ctx.task) &&
      (await confidentialPushHold(ctx.task, state.briefing.render(state.output)));
    if (held) {
      noteRunFailure({ outcomeClass: "agent", stage: "publish", cause: held });
      await reportPipelineHalt(state, held);
      // Not a rejection: the run settles as escalated, which keeps the work.
      return { kind: "halt", haltKind: "noop", reason: held };
    }
    await reportAgentSessionOpeningPullRequest();
    if (!state.hookValidated) {
      console.log("\n🔍 Validating pre-push hook locally (before pushing)...");
      const validation = await state.helpers.validatePrePushHook("pre-publish validation");
      if (!validation.success) {
        console.log("   Cannot proceed without passing pre-push hook validation");
        return { kind: "halt", haltKind: "stop", reason: "Pre-push validation failed" };
      }
      state.hookValidated = true;
    }
    if (isShuttingDown()) return INTERRUPTED_BEFORE_PUBLISH;
    const pushed = await state.helpers.pushWithHookRetry();
    if (!pushed.success) {
      state.pushFailureIsUserSide = await notePushFailure(pushed.result);
      console.log("   Cannot create PR without pushing branch to remote");
      return { kind: "halt", haltKind: "stop", reason: "Push failed" };
    }
    await recordDeliveredHead();
  }

  await postDeliverySummary(ctx, state);
  if (ctx.createPr && ctx.task) return openPullRequest(state);
}

/** Create the pull request for a pushed branch, unless the run is being stopped. */
async function openPullRequest(state: DeliveryState): Promise<TaskStepResult | void> {
  if (isShuttingDown()) return INTERRUPTED_BEFORE_PUBLISH;
  const comment = await prepareArtifactPublication(state);
  const result = await state.helpers.createPrAndTransition(
    state.briefing.render(state.output),
    state.autoReviewOutcome,
    comment?.body,
  );
  recordArtifactPublication(state, comment, result?.artifactPublication);
  if (!result && isShuttingDown()) return INTERRUPTED_BEFORE_PUBLISH;
}

async function repairImplementation(state: DeliveryState, step: StepAgentOptions | undefined) {
  const feedback = state.pendingFeedback;
  if (!feedback) return;
  state.pendingFeedback = undefined;
  if (!state.context.runRepair) {
    return { kind: "halt" as const, reason: "Implementation repair is unavailable" };
  }
  const result = await state.context.runRepair(
    buildRepairPrompt(state.context.taskContent, feedback, state.briefing.remainingWork()),
    harnessRoundLabel("verify fix", currentAgentRound(state, "verify")),
    "verify-fix",
    repairModel(step, state.context.harness.name),
  );
  if (result.kind === "halted") {
    return { kind: "halt" as const, reason: "Agent could not complete verification repairs" };
  }
  state.output = state.briefing.record("Verification fix", result.stdout);
  if (!(await commitImplementation(state))) {
    return { kind: "halt" as const, reason: "Verification repairs were not committed" };
  }
  return;
}

const commitStep: TaskStep<DeliveryState> = {
  name: "commit",
  run: async (state) => {
    if (!(state.enableGit && state.taskKey && state.taskSummary)) {
      return { kind: "continue", data: { skipped: true } };
    }
    if (!(await commitImplementation(state))) {
      return {
        kind: "halt",
        reason: state.commitConfigError
          ? `Implementation was not committed: ${state.commitConfigError}`
          : "Implementation was not committed",
      };
    }
    if (state.noChanges) {
      // Nothing to commit means there is also nothing to verify, review, or
      // publish. Stop the delivery pipeline as a completed no-op. The ticket
      // still gets the summary the agent's prompt promised it.
      if (willPostTicketComment(state.context)) await postDeliverySummary(state.context, state);
      return { kind: "halt", reason: "No changes were required", haltKind: "noop" };
    }
    return;
  },
};

const implementStep: TaskStep<DeliveryState> = {
  name: "implement",
  run: async (state) => {
    if (!state.implementationStepSeen) {
      state.implementationStepSeen = true;
      return;
    }
    if (!state.context.runRepair) {
      return { kind: "halt", reason: "Implementation retry is unavailable" };
    }
    const prompt = state.loopbackFeedback
      ? buildRepairPrompt(state.taskContent, state.loopbackFeedback)
      : `Continue implementing this task and address the following finding: ${state.loopbackReason ?? "The previous check requested changes."}\n\nOriginal task:\n${state.taskContent}\n\nDo not commit or push; the task runner handles delivery.`;
    state.loopbackFeedback = undefined;
    state.loopbackReason = undefined;
    const result = await state.context.runRepair(
      prompt,
      harnessRoundLabel("implementation retry", nextAgentRound(state, "implementation retry")),
      "implement",
    );
    if (result.kind === "halted") {
      return { kind: "halt", reason: "Agent could not complete implementation retry" };
    }
    state.output = state.briefing.record("Implementation retry", result.stdout);
    state.committed = false;
    state.hookValidated = false;
    return;
  },
};

const reviewStep: TaskStep<DeliveryState> = {
  name: "auto-review",
  run: async (state) =>
    (await reviewImplementation(state))
      ? undefined
      : { kind: "halt", reason: "Pre-push validation failed" },
};

const publishStep: TaskStep<DeliveryState> = { name: "publish", run: publishImplementation };

/**
 * Re-resolve a stacked run's base before a step that reads it (a diff, the
 * push, or the PR target), so a base that merged mid-run is followed instead
 * of failing on its deleted branch.
 */
function withStackBase(step: TaskStep<DeliveryState>): TaskStep<DeliveryState> {
  return {
    name: step.name,
    run: async (state) => (await ensureStackBase(state)) ?? step.run(state),
  };
}

/**
 * Stack-base check before the commit step. Its "agent committed its own work"
 * fallback counts commits ahead of the PR target, which a merged base's pruned
 * branch cannot answer, so the run moves to the merge target first (the
 * rebase autostashes uncommitted work).
 *
 * The rebase moves `HEAD`, which would read as the agent committing. When the
 * agent had not moved `HEAD`, the rebased head becomes the pre-run baseline so
 * plan-only detection still applies.
 */
export async function ensureStackBaseBeforeCommit(
  state: DeliveryState,
  deps?: RunStackDeps,
): Promise<{ kind: "halt"; reason: string } | void> {
  const ctx = state.context;
  const untouched =
    ctx.stackBase !== undefined &&
    ctx.headBeforeRun !== undefined &&
    (await readHeadCommit()) === ctx.headBeforeRun;
  const halt = await ensureStackBase(state, deps);
  if (halt) return halt;
  if (untouched) ctx.headBeforeRun = (await readHeadCommit()) ?? ctx.headBeforeRun;
}

function deliverySteps(state: DeliveryState): readonly TaskStep<DeliveryState>[] {
  const steps = unguardedDeliverySteps(state);
  // Once publish opened the PR, the stack maintainer follows its base; a
  // guard on a later step would rebase and re-push a branch under review.
  const publishIndex = steps.indexOf(publishStep);
  return steps.map((step, index): TaskStep<DeliveryState> => {
    if (
      step === implementStep ||
      step.name.startsWith("__repair-") ||
      step.name === "repair" ||
      (publishIndex !== -1 && index > publishIndex)
    ) {
      return step;
    }
    if (step !== commitStep) return withStackBase(step);
    return {
      name: step.name,
      run: async (current) => (await ensureStackBaseBeforeCommit(current)) ?? step.run(current),
    };
  });
}

function unguardedDeliverySteps(state: DeliveryState): readonly TaskStep<DeliveryState>[] {
  const configured = state.context.pipelineSteps;
  if (!configured) {
    return state.context.verify
      ? [
          implementStep,
          commitStep,
          {
            name: "repair",
            run: (current) => repairImplementation(current, current.context.verify),
          },
          {
            name: "verify",
            run: (current) => verifyImplementation(current, verifyDependencies(current)),
          },
          reviewStep,
          publishStep,
        ]
      : [implementStep, commitStep, reviewStep, publishStep];
  }
  return [
    implementStep,
    ...configured.flatMap((entry, index): TaskStep<DeliveryState>[] => {
      switch (entry.use) {
        case "commit":
          return [commitStep];
        case "auto-review":
          return [
            {
              name: "auto-review",
              run: (current) =>
                reviewImplementation(current, entry.config).then((ok) =>
                  ok ? undefined : { kind: "halt" as const, reason: "Pre-push validation failed" },
                ),
            },
          ];
        case "finalize":
          return [publishStep];
        case "verify": {
          const repairName = `__repair-${index}`;
          return [
            { name: repairName, run: (current) => repairImplementation(current, entry.config) },
            {
              name: `__verify-${index}`,
              run: (current) =>
                verifyImplementation(
                  current,
                  verifyDependencies(current),
                  entry.config,
                  repairName,
                ),
            },
          ];
        }
        case "plugin":
          return [
            {
              name: entry.step.name,
              run: async (current) => {
                let result: TaskStepResult | void;
                current.activeStep = entry.step.name;
                try {
                  result = await entry.step.run(current);
                } catch (error) {
                  if (!(error instanceof Error && error.name === "StepExecutionError")) {
                    current.failedPlugin = true;
                  }
                  throw error;
                } finally {
                  current.activeStep = undefined;
                }
                return result;
              },
            },
          ];
      }
    }),
  ];
}

/**
 * Classify a delivery halt for the run record. A closed stacked base is a
 * hold for a human (not breakage); any other halt is the agent's work
 * stopping short (findings it could not fix, a hook it could not satisfy,
 * nothing committed). DevIntern-side failures (verify machinery, push) are
 * noted earlier at their own catch sites, and the first note wins.
 *
 * @param step - Step that halted
 * @param reason - Halt reason
 * @param stackBlocked - Why the stacked base blocks the run, when it does
 */
export function deliveryHaltFailure(
  step: string,
  reason: string,
  stackBlocked: string | undefined,
): RunFailure {
  if (stackBlocked) return { outcomeClass: "review_hold", stage: "stack_base" };
  const cause = formatFailureCause(reason);
  return {
    outcomeClass: "agent",
    stage: failureStageName(step),
    ...(cause ? { cause } : {}),
  };
}

/** Run the existing commit, review, and publish flow as separate steps. */
export function finalizeAgentRun(ctx: FinalizeContext): void {
  const outputDir = ctx.taskKey ? taskOutputDir(ctx.taskKey) : dirname(ctx.taskFile);
  const state: DeliveryState = {
    artifacts: new RunArtifactRegistry(process.cwd(), outputDir),
    context: ctx,
    helpers: createGitHelpers(ctx),
    taskKey: ctx.taskKey,
    taskSummary: ctx.taskSummary,
    task: ctx.task,
    tracker: ctx.tracker,
    projectSettings: ctx.projectSettings,
    taskContent: ctx.taskContent,
    taskFile: ctx.taskFile,
    workingDir: process.cwd(),
    pipelineDir: ctx.pipelineDir,
    outputDir,
    prTargetBranch: ctx.prTargetBranch,
    enableGit: ctx.enableGit,
    createPr: ctx.createPr,
    allowNoChanges: ctx.allowNoChanges,
    skipComments: ctx.skipComments,
    autoReview: ctx.autoReview,
    autoReviewIterations: ctx.autoReviewIterations,
    maxTurns: ctx.maxTurns,
    warnings: [],
    results: [],
    agentRounds: new Map(),
    runAgentPrompt: (prompt, options) =>
      runAgentPrompt(prompt, process.cwd(), ctx.harness, ctx.executablePath, {
        ...options,
        label: options?.label ?? state.activeStep ?? "agent",
      }),
    getDiff: () => {
      try {
        return getPRDiff(ctx.prTargetBranch, process.cwd());
      } catch (error) {
        const base = ctx.stackBase;
        if (base && ctx.prTargetBranch.replace(/^origin\//, "") === base.branch) {
          throw describeMissingStackBase(base, error as Error);
        }
        throw error;
      }
    },
    parseReviewFeedback,
    filterByPriority,
    output: ctx.stdoutOutput,
    committed: false,
    planRetry: false,
    autoReviewOutcome: null,
    hookValidated: false,
    implementationStepSeen: false,
    noChanges: false,
    briefing: new DeliveryBriefing(ctx.stdoutOutput, ctx.taskKey ? outputDir : undefined),
  };
  restoreDeliveryCheckpoint(state, ctx.resumeCheckpoint);
  const steps = skipCompletedSteps(deliverySteps(state), ctx.resumeFromStep, {
    resultsRestored: ctx.resumeCheckpoint !== undefined,
  });
  runTaskSteps(withDeliveryCheckpoint(steps, ctx.taskKey ? outputDir : undefined, state), state)
    .then(async (result) => {
      if (
        result.kind === "halted" &&
        result.haltKind !== "noop" &&
        (result.haltKind !== "stop" ||
          state.stackBlocked ||
          ["commit", "auto-review", "publish"].includes(result.step))
      ) {
        noteRunFailure(deliveryHaltFailure(result.step, result.reason, state.stackBlocked));
      }
      // A stacked base that closed unmerged is an escalation from any step:
      // the work is fine, it has no base to land on. `settleImplementationRun`
      // escalates on `activeTaskContext.stackBlocked` (set by the guard) even
      // when the halt report is skipped during shutdown.
      if (result.kind === "halted" && state.stackBlocked) {
        await reportPipelineHalt(state, state.stackBlocked, { countAttempt: false });
        ctx.resolve();
        return;
      }
      if (
        result.kind === "halted" &&
        result.haltKind !== "noop" &&
        ["commit", "auto-review", "publish"].includes(result.step)
      ) {
        const haltError = new Error(result.reason);
        if (state.pushFailureIsUserSide && result.step === "publish") {
          Object.assign(haltError, { reportToErrorTracking: false });
        }
        ctx.reject(haltError);
        return;
      }
      if (
        result.kind === "halted" &&
        result.haltKind !== "stop" &&
        result.haltKind !== "noop" &&
        !["commit", "auto-review", "publish"].includes(result.step)
      ) {
        await reportPipelineHalt(state, result.reason);
      }
      ctx.resolve();
    })
    .catch((error: unknown) => {
      if (isHarnessDeferralError(error) || state.failedPlugin || state.committed) {
        ctx.reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      console.log(`⚠️  Failed to commit changes: ${(error as Error).message}`);
      console.log(
        'You can commit changes manually with: git add . && git commit -m "feat: implement task"',
      );
      captureError(error, { taskKey: ctx.taskKey, stage: "commit" });
      ctx.resolve();
    });
}
