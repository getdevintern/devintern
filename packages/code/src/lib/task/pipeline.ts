// Task pipeline: runs one task end to end. Prepares the task, resolves its
// branch, execution preferences, and session pickup, then runs the ordered
// steps (branch, prompt, feasibility, In Progress, implementation).
import { readFileSync, unlinkSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { resolveJiraSiteUrl } from "../trackers/jira/auth";
import { UsageLimitError } from "@devintern/agent-harness";
import { runAnalysisWithFallback } from "../agent/analysis-mode";
import { postClarityComment, runClarityCheck } from "../agent/clarity";
import type { ClarityAssessment } from "../agent/clarity";
import type { TaskPrediction } from "../agent/task-prediction";
import { resolveExecutionPreferences } from "../agent/execution-preferences";
import type { EffectiveExecutionPreferences } from "../agent/execution-preferences";
import { applyModelRouting, deferredTaskPrediction } from "./apply-model-routing";
import type { PlanGate } from "./plan-approval/gate";
import { approvedPlanOf } from "./plan-approval/prompt-section";
import { runPlanStep } from "./plan-approval/step";
import type { ApprovedPlan } from "../code-host/approved-plan-section";
import { recordImplementationStage } from "./implementation-stage";
import { resolveAgentEffort, resolveAgentModel } from "../agent/model";
import { getAgentRuntimeOverrides, setAgentRuntimeOverrides } from "../agent/runtime-overrides";
import type { AgentRuntimeOverrides } from "../agent/runtime-overrides";
import { runAgentHarness } from "../agent/run-harness";
import {
  reportAgentSessionChecking,
  reportAgentSessionNeedsDetails,
  reportAgentSessionStarted,
} from "./agent-session-report";
import { moveToInProgress } from "./in-progress-transition";
import { runContext } from "../cli/context";
import { GitHubAppAuth } from "../code-host/github/app-auth";
import { getInProgressStatusForProject, loadProjectSettings } from "../config/project-settings";
import { DEFAULT_AUTO_REVIEW_ITERATIONS } from "../review/auto-review-config";
import type { getRetryState } from "../state/retry-state";
import {
  RunStore,
  getActiveRunContext,
  recordRunHarness,
  recordRunStage,
} from "../state/run-recorder";
import { pickupSelection, resolveSessionPickup } from "../state/session-pickup";
import type { SessionPickupDecision, SessionPickupOptions } from "../state/session-pickup";
import { finishTaskRun } from "../state/task-run";
import { TaskFormatter } from "../task/formatter";
import type { StackBase } from "../dependencies/gate";
import { resetStackBaseRelease, stackBaseFromEnv } from "../dependencies/stacked-base";
import { resolveDeliveryResume, resolveSessionResume } from "./deferred-resume";
import { formatOperatorReplies, lastReplyAt, loadOperatorReplies } from "./operator-replies";
import { finishUnfinishedRun } from "./preserve-work";
import { dropUnusedStackBase, recordConfirmedStackBase, runStackBase } from "./stack-base-run";
import { deferredChangeRequestPickupOption, reopenSucceededPickupOption } from "./reopen-pickup";
import type { TaskTrackerClient } from "../trackers/client";
import { isMarkdownTaskTracker } from "../trackers/markdown/markdown-task-tracker-client";
import type { MarkdownTaskRaw } from "../trackers/markdown/markdown-task-tracker-client";
import { Utils } from "../utils";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { handleTaskFailure } from "./task-failure";
import { runTaskSteps } from "./step-runner";
import type { TaskStep } from "./step-runner";
import { hasGitHubCredential } from "../code-host/github/auth";
import {
  assertGitHubConnectionUsable,
  isGitHubHttpsRemote,
} from "../code-host/github/reauth-guard";
import { commitIdentityReauthError } from "../utils/git-identity";
import { ensureFeatureBranch, resolveEffectiveTargetBranch } from "./feature-branch";
import { settleImplementationRun } from "./run-settlement";
import { displayTaskSummary, prepareTask } from "./task-preparation";
import { materializeTaskPrompt } from "./task-prompt";

// Moved out of this module; re-exported so existing imports keep working.
export { ensureFeatureBranch, resolveEffectiveTargetBranch } from "./feature-branch";
export { settleImplementationRun } from "./run-settlement";
export { buildRetryPromptContext } from "./task-prompt";

/** Inputs for {@link runFeasibilityCheck}. */
interface FeasibilityCheckInput {
  taskDetails: ReturnType<TaskTrackerClient["formatTaskDetails"]>;
  workflowKey: string;
  tracker: TaskTrackerClient;
  attachmentMap: Map<string, string> | undefined;
  totalTasks: number;
  /** The operator's replies on a re-queued ad-hoc task, or `""`. */
  operatorReply: string;
}

/**
 * Run the pre-implementation feasibility assessment, aborting single-task runs
 * that fail it. Usage limits propagate so the worker can fail over.
 *
 * @returns The assessment, for its size and traits; undefined when there is none
 */
async function runFeasibilityCheck(
  input: FeasibilityCheckInput,
): Promise<ClarityAssessment | undefined> {
  const { taskDetails, workflowKey, tracker, attachmentMap, totalTasks } = input;
  const options = runContext.options;
  const resolvedAgent = runContext.resolvedAgent;

  console.log("\n🔍 Running basic feasibility assessment...");
  console.log(
    "   (Checking for fundamental requirements only - technical details will be inferred from code)",
  );

  // Always build the assessment prompt — markdown trackers previously
  // reused task-details.md (an implement prompt), so the agent returned
  // prose instead of the required JSON assessment.
  const clarityInputFile = join(
    require("os").tmpdir(),
    `clarity-${workflowKey.toLowerCase()}-${Date.now()}.md`,
  );
  TaskFormatter.saveClarityAssessment(
    taskDetails,
    clarityInputFile,
    resolveJiraSiteUrl(process.env),
    attachmentMap,
  );
  if (input.operatorReply) {
    // Ahead of the assessment, whose closing instructions fix the output format.
    const assessment = readFileSync(clarityInputFile, "utf8");
    writeFileSync(clarityInputFile, `${input.operatorReply}\n\n${assessment}`);
  }

  const feasibilityStartedAt = Date.now();
  await reportAgentSessionChecking();
  try {
    const assessment = await runAnalysisWithFallback(resolvedAgent.harness, 10, (runOptions) =>
      runClarityCheck(
        clarityInputFile,
        resolvedAgent.harness,
        resolvedAgent.path,
        { key: workflowKey, tracker, skipComments: options.skipComments },
        runOptions,
      ),
    );

    recordRunStage("feasibility", {
      startedAt: feasibilityStartedAt,
      status: assessment ? (assessment.isImplementable ? "succeeded" : "failed") : "skipped",
      summary: assessment?.summary,
      detail: assessment ?? undefined,
    });

    if (assessment && !assessment.isImplementable) {
      if (totalTasks > 1) {
        console.log(
          `\n⚠️  Task ${workflowKey} failed clarity assessment but continuing with batch processing...`,
        );
      } else {
        if (!(await reportAgentSessionNeedsDetails(assessment)) && !options.skipComments) {
          await postClarityComment(tracker, workflowKey, assessment);
        }
        await finishTaskRun("abandoned", "failed feasibility assessment", {
          failure: { outcomeClass: "agent", stage: "feasibility" },
        });
        if (runContext.lockManager) {
          runContext.lockManager.release();
        }
        process.exit(1);
      }
    }

    try {
      require("fs").unlinkSync(clarityInputFile);
    } catch {
      /* ignore */
    }
    return assessment ?? undefined;
  } catch (clarityError) {
    // Account-global usage limits must abort the run so the worker can
    // fail over. Swallowing them here used to launch implementation on
    // the same exhausted harness (Grok 402 during the clarity check).
    if (clarityError instanceof UsageLimitError) {
      throw clarityError;
    }
    // A harness that could not start will fail implementation too. Let the
    // worker fail over/defer instead of continuing on the same broken binary.
    if (
      clarityError instanceof Error &&
      ["HarnessUnavailableError", "ProviderBlockedError"].includes(clarityError.name)
    ) {
      throw clarityError;
    }
    recordRunStage("feasibility", {
      startedAt: feasibilityStartedAt,
      status: "failed",
      summary: `assessment errored: ${(clarityError as Error).message}`,
    });
    console.warn("⚠️  Feasibility check failed, continuing with implementation:", clarityError);
    console.log("   You can skip feasibility checks with --skip-clarity-check");

    try {
      require("fs").unlinkSync(clarityInputFile);
    } catch {
      /* ignore */
    }
    return undefined;
  }
}

/** Inputs for {@link runImplementation}. */
interface ImplementationInput {
  outputFile: string;
  taskDir: string;
  workflowKey: string;
  tracker: TaskTrackerClient;
  task: Awaited<ReturnType<TaskTrackerClient["getTask"]>>;
  taskDetails: ReturnType<TaskTrackerClient["formatTaskDetails"]>;
  effectiveTargetBranch: string;
  resumeBranch?: string;
  /** The PR this run is stacked on, when `effectiveTargetBranch` is its branch. */
  stackBase?: StackBase;
  /** Session pickup decision, for resuming a deferred run's delivery. */
  pickup?: SessionPickupDecision;
  /** The operator's replies on a re-queued ad-hoc task, or `""`. */
  operatorReply: string;
  /** When the latest of those replies was sent (epoch ms). */
  repliedAt?: number;
  /** The plan a person approved for this task, when there is one. */
  approvedPlan?: ApprovedPlan;
}

/**
 * Run the agent implementation session for a prepared task, record the
 * implementation stage, and finish the run record.
 */
async function runImplementation(input: ImplementationInput): Promise<void> {
  const { outputFile, taskDir, workflowKey, tracker, task, taskDetails, effectiveTargetBranch } =
    input;
  const options = runContext.options;
  const resolvedAgent = runContext.resolvedAgent;

  // Get GitHub App author info for commits if configured
  let gitAuthor: { name: string; email: string } | undefined;
  if (options.git && options.autoCommit && !hasGitHubCredential()) {
    const githubAppAuth = GitHubAppAuth.fromEnvironment();
    if (githubAppAuth) {
      try {
        gitAuthor = await githubAppAuth.getGitAuthor();
        console.log(`🤖 Commits will be authored by: ${gitAuthor.name}`);
      } catch (error) {
        console.warn(`⚠️  Could not get GitHub App author info: ${(error as Error).message}`);
        console.log("   Commits will use local git config instead.");
      }
    }
  }

  // Read before the summary files of earlier attempts are removed below.
  const resumeDelivery = await resolveDeliveryResume({
    pickup: input.pickup,
    taskDir,
    targetBranch: effectiveTargetBranch,
    comments: taskDetails.comments,
    repliedAt: input.repliedAt,
  });
  const resumeSession = resumeDelivery
    ? undefined
    : await resolveSessionResume({
        pickup: input.pickup,
        harness: resolvedAgent.harness,
        comments: taskDetails.comments,
        operatorReply: input.operatorReply,
      });

  if (isMarkdownTaskTracker(tracker)) {
    for (const summaryName of [
      "implementation-summary.md",
      "implementation-summary-incomplete.md",
    ]) {
      try {
        unlinkSync(join(taskDir, summaryName));
      } catch {
        /* not present */
      }
    }
  }

  console.log(`\n🤖 Running ${resolvedAgent.harness.displayName} with task details...`);
  const implementationStartedAt = Date.now();
  await reportAgentSessionStarted();
  const haltReason = await runAgentHarness({
    taskFile: outputFile,
    harness: resolvedAgent.harness,
    executablePath: resolvedAgent.path,
    maxTurns: Number.parseInt(options.maxTurns),
    taskKey: workflowKey,
    taskSummary: taskDetails.summary,
    enableGit: options.git && options.autoCommit,
    task,
    createPr: options.createPr,
    allowNoChanges: options.allowNoChanges,
    prTargetBranch: effectiveTargetBranch,
    tracker,
    skipComments: options.skipComments,
    hookRetries: Number.parseInt(options.hookRetries),
    gitAuthor,
    autoReview: options.autoReview,
    autoReviewIterations: runContext.autoReviewIterationCap ?? DEFAULT_AUTO_REVIEW_ITERATIONS,
    isPlanRetry: false,
    prTargetBranchExplicit: options.prTargetBranchExplicit,
    requestedPrTargetBranch: options.requestedPrTargetBranch,
    resumeBranch: input.resumeBranch,
    stackBase: input.stackBase,
    resumeDelivery,
    resumeSession,
    operatorReply: input.operatorReply,
    approvedPlan: input.approvedPlan,
  });

  // An incomplete-summary file written during this run means the agent
  // stopped short and handed back to a human (mtime check guards against
  // stale files from earlier attempts in the same task directory).
  // The harness already records a completed implementation before commit and
  // auto-review, so an interruption in those phases still leaves resumable
  // state. Only halted sessions (which never reach that early write) and
  // storage failures fall through to the recording pass, which also corrects an
  // early success when finalize wrote the incomplete summary afterwards.
  const effectiveModel = resolveAgentModel(resolvedAgent.harness.name);
  const effectiveEffort = resolveAgentEffort();
  const { incomplete: implementationIncomplete, outcome } = recordImplementationStage(
    taskDir,
    implementationStartedAt,
    resolvedAgent.harness.displayName,
    {
      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
      ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
    },
  );

  await settleImplementationRun({
    tracker,
    task,
    workflowKey,
    taskDir,
    incomplete: implementationIncomplete,
    haltReason,
    outcome,
  });
}

/**
 * Fail a run that needs GitHub (a PR, an HTTPS github.com remote, or commits
 * only the connected user can author) before any network git command or agent
 * work when the stored connection needs re-authorization.
 */
async function assertGitHubDeliveryCredential(): Promise<void> {
  const options = runContext.options;
  if (!options.git) return;
  const origin = await Utils.executeGitCommand(["remote", "get-url", "origin"]);
  if (!origin.success) return;
  const remote = origin.output.trim();
  if (options.createPr || isGitHubHttpsRemote(remote)) {
    await assertGitHubConnectionUsable(remote, process.env);
    return;
  }
  const error = await commitIdentityReauthError(process.cwd());
  if (error) throw error;
}

/** Move the task to its In Progress status now that implementation is starting. */
async function transitionToInProgress(input: {
  tracker: TaskTrackerClient;
  task: Awaited<ReturnType<TaskTrackerClient["getTask"]>>;
  workflowKey: string;
  projectSettings: ReturnType<typeof loadProjectSettings>;
  projectKey: string;
}): Promise<void> {
  const { tracker, task, workflowKey, projectSettings, projectKey } = input;
  const options = runContext.options;

  // Transition task to "In Progress" now that we're actually starting implementation
  if (isMarkdownTaskTracker(tracker)) {
    const raw = task.raw as MarkdownTaskRaw;
    if (raw.hasStatusField) {
      try {
        console.log(`\n🔄 Updating status in ${basename(raw.filePath)} to 'In Progress'...`);
        await tracker.transitionStatus(workflowKey, "In Progress");
        // Record the previous status for a deferral only. `movedToInProgress`
        // stays false: a failed markdown run keeps the file In Progress, so a
        // task that always fails is not picked up again on every poll.
        if (runContext.activeTaskContext && runContext.activeTaskContext.taskKey === workflowKey) {
          runContext.activeTaskContext.restoreStatus = raw.frontmatter.status;
        }
      } catch (statusError) {
        console.warn(`⚠️  Failed to update status: ${(statusError as Error).message}`);
      }
    }
  } else if (!options.skipComments) {
    const moved = await moveToInProgress({
      tracker,
      taskKey: workflowKey,
      configuredStatus: getInProgressStatusForProject(projectKey, projectSettings),
    });
    if (moved && runContext.activeTaskContext?.taskKey === workflowKey) {
      runContext.activeTaskContext.movedToInProgress = true;
    }
  }
}

/** Shared inputs for the ordered phases after a task prompt is prepared. */
interface TaskExecutionContext extends ImplementationInput {
  taskKey: string;
  totalTasks: number;
  skipClarityCheck: boolean;
  /** The task description names its own harness or model. */
  agentRequested: boolean;
  attachmentMap: Map<string, string>;
  projectSettings: ReturnType<typeof loadProjectSettings>;
  projectKey: string;
  /** Recorded branch to inherit via session pickup, when resuming. */
  resumeBranch?: string;
  relatedIssues: Awaited<ReturnType<TaskTrackerClient["getRelatedWorkItems"]>>;
  priorRetryState: ReturnType<typeof getRetryState>;
  pickup: SessionPickupDecision;
  /** Where the ticket's plan approval stands. */
  planGate: PlanGate;
  /** Size and traits of the task, once the feasibility step ran. */
  prediction?: TaskPrediction;
  /** The feasibility check passed, in this run or an earlier one. */
  feasibilityPassed?: boolean;
}

export const taskSteps: readonly TaskStep<TaskExecutionContext>[] = [
  {
    name: "prepare-branch",
    run: async (context) => {
      const resumed = await ensureFeatureBranch(context);
      if (!resumed) {
        context.resumeBranch = undefined;
        if (runContext.options.git && context.pickup?.kind === "resume") {
          context.pickup = { kind: "fresh", reason: "recorded branch could not be resumed" };
        }
      }
    },
  },
  {
    name: "prepare-prompt",
    run: async (context) => {
      // Branch preparation can fall back to a fresh branch. Generate guidance
      // only after that decision, so the prompt never claims discarded work
      // has been inherited.
      Object.assign(context, await materializeTaskPrompt(context));
    },
  },
  {
    name: "feasibility",
    run: async (context) => {
      const { pickup, planGate, skipClarityCheck } = context;
      const deferred = pickup?.kind === "resume" ? pickup.session.deferred : undefined;
      if (deferred?.feasibilityDone) {
        console.log("\n⏭️  Feasibility check passed before the run was deferred; skipping");
        context.prediction = planGate?.feasibility ?? deferredTaskPrediction(pickup);
        context.feasibilityPassed = true;
      } else if (planGate?.feasibility) {
        console.log("\n⏭️  Feasibility check passed before the plan was posted; skipping");
        context.prediction = planGate.feasibility;
        context.feasibilityPassed = true;
      } else if (!skipClarityCheck) {
        const assessment = await runFeasibilityCheck(context);
        context.prediction = assessment;
        context.feasibilityPassed = assessment?.isImplementable === true;
      }
    },
  },
  {
    name: "plan-approval",
    run: async (context) => {
      const { workflowKey, planGate, agentRequested, prediction, pickup } = context;
      const waiting = await runPlanStep({
        ...context,
        gate: planGate,
        taskKey: workflowKey,
        prediction,
        feasibilityPassed: context.feasibilityPassed === true,
      });
      if (waiting) return { kind: "halt", reason: waiting };
      // A rule chooses the implementation model, so a run that stops at the plan has none.
      applyModelRouting({
        taskKey: workflowKey,
        agent: runContext.resolvedAgent,
        agentRequested,
        prediction,
        pickup,
      });
      return undefined;
    },
  },
  {
    name: "in-progress",
    run: async ({ tracker, task, workflowKey, projectSettings, projectKey }) =>
      transitionToInProgress({ tracker, task, workflowKey, projectSettings, projectKey }),
  },
  {
    name: "implement",
    run: async ({
      outputFile,
      taskDir,
      workflowKey,
      tracker,
      task,
      taskDetails,
      effectiveTargetBranch,
      resumeBranch,
      stackBase,
      pickup,
      operatorReply,
      repliedAt,
      planGate,
    }) =>
      runImplementation({
        approvedPlan: approvedPlanOf(planGate),
        pickup,
        operatorReply,
        repliedAt,
        outputFile,
        taskDir,
        workflowKey,
        tracker,
        task,
        taskDetails,
        effectiveTargetBranch,
        resumeBranch,
        stackBase,
      }),
  },
];

/**
 * Apply a task's resolved execution selection to the process-wide runtime
 * state and return a callback that restores the previous values.
 *
 * Task processing is strictly sequential, so swapping the module-level agent
 * and override slot for the duration of one task is safe. The pipeline always
 * calls the returned callback from a `finally` block, so a thrown step cannot
 * leak the selection into the next task.
 *
 * @param execution - Resolved harness/model/effort selection for this task
 * @returns Restore callback for the previous agent and overrides
 */
export function applyExecutionSelection(execution: EffectiveExecutionPreferences): () => void {
  const previousAgent = runContext.resolvedAgent;
  const previousOverrides = getAgentRuntimeOverrides();
  runContext.resolvedAgent = execution.agent;
  setAgentRuntimeOverrides(buildRuntimeOverrides(execution));
  if (execution.agent.harness.name !== previousAgent.harness.name) {
    recordRunHarness(execution.agent.harness.name);
  }
  return () => {
    runContext.resolvedAgent = previousAgent;
    setAgentRuntimeOverrides(previousOverrides);
  };
}

/**
 * Run the full implementation workflow for one JIRA task key.
 *
 * @param taskKey - JIRA issue key
 * @param taskIndex - Zero-based index in a batch run
 * @param totalTasks - Total tasks in the batch
 */
export async function processSingleTask(
  taskKey: string,
  taskIndex = 0,
  totalTasks = 1,
): Promise<void> {
  const skipClarityCheck = runContext.options.skipClarityCheck;
  try {
    const prepared = await prepareTask({ taskKey, taskIndex, totalTasks });
    if (!prepared) return;
    const {
      tracker,
      task,
      workflowKey,
      comments,
      linkedResources,
      relatedIssues,
      taskDetails,
      projectSettings,
      projectKey,
      descriptionText,
      priorRetryState,
      planGate,
    } = prepared;

    displayTaskSummary({ taskDetails, tracker, linkedResources, relatedIssues, comments });

    await assertGitHubDeliveryCredential();

    resetStackBaseRelease();
    // Set only for a tracker ticket the worker stacked (see prepareTask).
    const stackBase = stackBaseFromEnv();
    const effectiveTargetBranch = await resolveEffectiveTargetBranch(
      descriptionText,
      stackBase?.branch,
    );
    recordConfirmedStackBase(taskKey, stackBase, effectiveTargetBranch);
    if (runContext.activeTaskContext) {
      runContext.activeTaskContext.targetBranch = effectiveTargetBranch;
    }
    // Before the prompt and PR body are built, so neither claims a dropped stack.
    dropUnusedStackBase(stackBase, effectiveTargetBranch, taskDetails);

    // Per-task execution preferences (harness / model / effort), parsed from
    // an explicit `Execution preferences` section or `devintern` HTML comment
    // in the description. Trackers can expose a markdown view so headings and
    // code fences survive formatting; identity hashing keeps using the plain
    // `descriptionText` above.
    const preferenceText = tracker.extractDescriptionMarkdown?.(task) ?? descriptionText;
    // Invalid or conflicting preferences throw here and are surfaced as
    // actionable task failures instead of silently falling back.
    const execution = resolveExecutionPreferences({
      description: preferenceText,
      currentAgent: runContext.resolvedAgent,
    });
    if (execution.notes.length > 0) {
      console.log("\n🧩 Execution preferences from task description:");
      for (const note of execution.notes) {
        console.log(note);
      }
    }

    // Session pickup: reconstruct branch + prior report from the run store so a
    // restart or dashboard retry resumes instead of redoing the work. Falls
    // back to a fresh run when the recorded state is incomplete.
    // A dashboard/orphan retry pins the run it targets via env; otherwise the
    // run `prepareTask` just opened is excluded so the prior terminal attempt
    // (branch + report) is selected instead of the current in_progress run.
    const currentRunId = getActiveRunContext()?.id;
    const replies = loadOperatorReplies(workflowKey);
    const repliedAt = lastReplyAt(replies);
    const pickupStore = new RunStore();
    // Feature branches follow the checkout they were cut from: fleet task
    // worktrees branch off the fetched remote base, while a normal CLI checkout
    // branches off the local base. Comparing a local-checkout branch against a
    // remote base that has not received local commits would present unrelated
    // local commits as the branch's landed work.
    const compareOptions = {
      cwd: process.cwd(),
      basePreference: process.env[WORKSPACE_REPO_ENV]
        ? ("remote-first" as const)
        : ("local-first" as const),
    };
    let pickup: SessionPickupDecision;
    try {
      const scope: NonNullable<SessionPickupOptions["scope"]> =
        currentRunId !== undefined
          ? (pickupStore.getRun(currentRunId) ?? {})
          : {
              tracker: process.env.TASK_TRACKER || "jira",
              team: process.env.DEVINTERN_WORKSPACE_TEAM,
              repo: process.env.DEVINTERN_WORKSPACE_REPO,
            };
      pickup = await resolveSessionPickup({
        runStore: pickupStore,
        taskKey: workflowKey,
        scope,
        ...pickupSelection(currentRunId),
        // A re-queued ad-hoc task (`worker add --resume`, dashboard re-queue,
        // startup auto-resume) whose prior run of the same queue row succeeded
        // but never opened its PR, or whose PR is still open, continues on
        // that branch instead of cutting `-attempt-N`. A first run has no
        // earlier run of its row, so it never reopens one.
        ...reopenSucceededPickupOption({
          origin: scope.origin,
          gitEnabled: Boolean(runContext.options.git),
          repliedAt,
        }),
        // A deferred run may have waited past the merge or close of its
        // branch's PR; that branch is finished.
        ...deferredChangeRequestPickupOption({ gitEnabled: Boolean(runContext.options.git) }),
        branchExists: async (branch) =>
          (await Utils.gitRefExists(`refs/heads/${branch}`)) ||
          (await Utils.gitRefExists(`refs/remotes/origin/${branch}`)),
        // A legacy/interrupted run may have commits but no implementation
        // stage; reuse its branch when the commits are really there.
        hasLandedCommits: ({ branch }) =>
          Utils.hasCommitsAhead(branch, effectiveTargetBranch, compareOptions),
        describeLanded: ({ branch }) =>
          Utils.collectLandedWork(branch, effectiveTargetBranch, compareOptions),
      });
    } finally {
      pickupStore.close();
    }
    if (pickup.kind === "resume") {
      console.log(
        `\n♻️  Session pickup: resuming ${workflowKey} from run #${pickup.session.runId} ` +
          `(branch '${pickup.session.branch}')`,
      );
    } else if (priorRetryState) {
      console.log(`\n🆕 Session pickup unavailable (${pickup.reason}); starting fresh`);
    }

    // Apply the per-task selection for the duration of the steps, then restore
    // the process-wide defaults so the next task in a batch is unaffected.
    const restoreExecution = applyExecutionSelection(execution);

    let result: Awaited<ReturnType<typeof runTaskSteps>>;
    try {
      result = await runTaskSteps(taskSteps, {
        taskKey,
        totalTasks,
        skipClarityCheck,
        agentRequested: execution.agentRequested,
        outputFile: "",
        taskDir: "",
        workflowKey,
        tracker,
        task,
        taskDetails,
        effectiveTargetBranch,
        // Tracker tickets carry the base in the env, ad-hoc tasks in the
        // description marker. Delivery re-checks it in case it merges mid-run.
        stackBase: runStackBase(descriptionText, stackBase, effectiveTargetBranch),
        attachmentMap: new Map<string, string>(),
        relatedIssues,
        priorRetryState,
        pickup,
        planGate,
        projectSettings,
        projectKey,
        resumeBranch: pickup.kind === "resume" ? pickup.session.branch : undefined,
        operatorReply: formatOperatorReplies(replies),
        repliedAt,
      });
    } finally {
      restoreExecution();
    }
    if (result.kind === "halted") {
      await finishUnfinishedRun("escalated", result.reason);
      runContext.activeTaskContext = null;
    }
  } catch (error) {
    await handleTaskFailure(error, { taskKey, taskIndex, totalTasks });
  }
}

/** Translate a resolved selection into the runtime override slot (or null). */
function buildRuntimeOverrides(
  execution: EffectiveExecutionPreferences,
): AgentRuntimeOverrides | null {
  const overrides: AgentRuntimeOverrides = {};
  if (execution.modelOverride !== undefined) {
    overrides.model = execution.modelOverride;
    // A per-task model is harness-specific; pin it to the harness it was
    // resolved for so a fallback spawn does not receive it.
    overrides.harness = execution.agent.harness.name;
  }
  if (execution.effort !== undefined) {
    overrides.effort = execution.effort;
  }
  return Object.keys(overrides).length > 0 ? overrides : null;
}
