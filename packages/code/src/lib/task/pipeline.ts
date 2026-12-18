import { appendFileSync, chmodSync, mkdirSync, unlinkSync } from "fs";
import { basename, join } from "path";
import { resolveJiraSiteUrl } from "../trackers/jira/auth";
import { UsageLimitError } from "@devintern/agent-harness";
import { isMarkdownFilePath } from "@devintern/task-trackers";
import { runAnalysisWithFallback } from "../agent/analysis-mode";
import { postClarityComment, runClarityCheck } from "../agent/clarity";
import { resolveExecutionPreferences } from "../agent/execution-preferences";
import type { EffectiveExecutionPreferences } from "../agent/execution-preferences";
import type { readImplementationReport } from "../agent/implementation-report";
import { recordImplementationStage } from "./implementation-stage";
import { resolveAgentEffort, resolveAgentModel } from "../agent/model";
import { getAgentRuntimeOverrides, setAgentRuntimeOverrides } from "../agent/runtime-overrides";
import type { AgentRuntimeOverrides } from "../agent/runtime-overrides";
import { runAgentHarness } from "../agent/run-harness";
import {
  delegatedRunContext,
  reportAgentSessionChecking,
  reportAgentSessionNeedsDetails,
  reportAgentSessionRunStarted,
  reportAgentSessionStarted,
} from "./agent-session-report";
import { appendLinearGuidance } from "./linear-guidance";
import { confidentialPromptSection, isConfidentialTask } from "./confidential";
import { moveToInProgress } from "./in-progress-transition";
import { isShuttingDown } from "../cli/shutdown-state";
import { runContext } from "../cli/context";
import type { PrDeliveryFailure } from "../cli/context";
import { GitHubAppAuth } from "../code-host/github/app-auth";
import { ensureOutputDir } from "../config/output-dir";
import {
  getInProgressStatusForProject,
  loadProjectSettings,
  resolveProjectKey,
} from "../config/project-settings";
import { validateEnvironment } from "../config/validate-environment";
import { DEFAULT_AUTO_REVIEW_ITERATIONS } from "../review/auto-review-config";
import { shouldSkipRetry } from "../state/retry-gate";
import { clearRetryState, getRetryState } from "../state/retry-state";
import { actionedSourceKeyFromEnv, recordTaskActioned } from "./actioned-state";
import { recordActionedWithoutPr } from "./actioned-without-pr";
import { WorkerState } from "../state/worker-state";
import { QUEUE_CLAIM_ENV } from "../workspace/queue-failure-reason";
import {
  RunStore,
  beginRun,
  getActiveRunContext,
  recordRunBranch,
  recordRunHarness,
  recordRunStage,
  recordRunTicket,
} from "../state/run-recorder";
import { failureFromError } from "../state/run-outcome";
import { pickupSelection, resolveSessionPickup } from "../state/session-pickup";
import type { SessionPickupDecision, SessionPickupOptions } from "../state/session-pickup";
import { finishTaskRun } from "../state/task-run";
import {
  deliveryDispositionFailure,
  deliveryRunDisposition,
  noopOutcomeReason,
  outcomeRunDisposition,
} from "../agent/implementation-outcome";
import { TaskFormatter } from "../task/formatter";
import type { StackBase } from "../dependencies/gate";
import {
  renderStackedOnSection,
  resetStackBaseRelease,
  stackBaseFromEnv,
  takeStackBaseFromEnv,
} from "../dependencies/stacked-base";
import { resolveDeliveryResume, resolveSessionResume } from "./deferred-resume";
import { setAsideUnresumedWork } from "./set-aside-kept-work";
import { finishUnfinishedRun } from "./preserve-work";
import { dropUnusedStackBase, recordConfirmedStackBase, runStackBase } from "./stack-base-run";
import { deferredChangeRequestPickupOption, reopenSucceededPickupOption } from "./reopen-pickup";
import type { RetryPromptContext } from "../task/formatter";
import { buildTicketUrl } from "../task/ticket-url";
import type { TaskTrackerClient } from "../trackers/client";
import { TaskTrackerManager } from "../trackers/manager";
import { isMarkdownTaskTracker } from "../trackers/markdown/markdown-task-tracker-client";
import type { MarkdownTaskRaw } from "../trackers/markdown/markdown-task-tracker-client";
import { Utils } from "../utils";
import { TASK_SKIP_EXIT_CODE, isWorkerChild } from "../worker/usage-limit-protocol";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { resolveWorkspaceDir, worktreesDir } from "../workspace/paths";
import { handleTaskFailure } from "./task-failure";
import { resolveRunIdentity } from "./run-identity";
import { runTaskSteps } from "./step-runner";
import { downloadTaskAttachments } from "./task-attachments";
import type { TaskStep } from "./step-runner";
import { hasGitHubCredential } from "../code-host/github/auth";
import {
  assertGitHubConnectionUsable,
  isGitHubHttpsRemote,
} from "../code-host/github/reauth-guard";
import { commitIdentityReauthError } from "../utils/git-identity";

/** Inputs for {@link runFeasibilityCheck}. */
interface FeasibilityCheckInput {
  taskDetails: ReturnType<TaskTrackerClient["formatTaskDetails"]>;
  workflowKey: string;
  tracker: TaskTrackerClient;
  attachmentMap: Map<string, string> | undefined;
  totalTasks: number;
}

/**
 * Run the pre-implementation feasibility assessment, aborting single-task runs
 * that fail it. Usage limits propagate so the worker can fail over.
 */
async function runFeasibilityCheck(input: FeasibilityCheckInput): Promise<void> {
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
  } catch (clarityError) {
    // Account-global usage limits must abort the run so the worker can
    // fail over. Swallowing them here used to launch implementation on
    // the same exhausted harness (Grok 402 during the clarity check).
    if (clarityError instanceof UsageLimitError) {
      throw clarityError;
    }
    // A harness that could not start will fail implementation too. Let the
    // worker fail over/defer instead of continuing on the same broken binary.
    if (clarityError instanceof Error && clarityError.name === "HarnessUnavailableError") {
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
  });
  const resumeSession = resumeDelivery
    ? undefined
    : await resolveSessionResume({
        pickup: input.pickup,
        harness: resolvedAgent.harness,
        comments: taskDetails.comments,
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
 * Mark a markdown task actioned, re-reading the file this run read: ad-hoc and
 * automation task files live outside `MARKDOWN_TASKS_DIR`, where the key alone
 * does not resolve.
 */
async function recordMarkdownTaskActioned(
  tracker: TaskTrackerClient,
  task: ImplementationInput["task"],
  taskKey: string,
): Promise<void> {
  const workerState = new WorkerState();
  try {
    await recordTaskActioned({
      workerState,
      source: actionedSourceKeyFromEnv(),
      tracker,
      taskKey,
      rereadRef: (task.raw as MarkdownTaskRaw | undefined)?.filePath,
      fallbackTask: task,
    });
  } finally {
    workerState.close();
  }
}

/**
 * The run's disposition when delivery was not halted.
 *
 * @param outcome - The agent's outcome marker, when it wrote one
 */
function settledRunDisposition(outcome: ReturnType<typeof readImplementationReport>["outcome"]) {
  // The agent's own outcome marker decides between success and escalation
  // for a clean run, and a requested PR that failed after the push turns it
  // into a failure. Resolve it before any tracker transition so a blocked or
  // undelivered markdown task is not written as Done.
  // A no-change delivery accepted on the agent's `noop` marker keeps its
  // `noop: …` reason so those runs stay queryable, and so does a `noop` run
  // with git off (an automation that opens no PR), which delivers nothing
  // either way. A git run that delivered changes keeps a plain success.
  const options = runContext.options as typeof runContext.options | undefined;
  const gitOff = options !== undefined && !(options.git && options.autoCommit);
  const noopDeliveryReason =
    runContext.activeTaskContext?.noopDeliveryReason ??
    (gitOff && outcome?.status === "noop" ? noopOutcomeReason(outcome) : undefined);
  const disposition = deliveryRunDisposition(
    noopDeliveryReason === undefined
      ? outcomeRunDisposition(outcome)
      : { status: "succeeded", reason: noopDeliveryReason },
    runContext.activeTaskContext?.prDeliveryFailure?.message,
  );
  return disposition;
}

/** Finishing outcome for a delivered attempt, with any PR failure cause. */
function deliveryRunOutcome(
  status: "succeeded" | "escalated" | "failed",
  prFailure: PrDeliveryFailure | undefined,
) {
  return {
    failure: deliveryDispositionFailure(status, prFailure?.message, prFailure?.permanent === true),
    ...(prFailure?.failureCode ? { prFailureCode: prFailure.failureCode } : {}),
  };
}

/**
 * Finish the run record after the agent session and clear the active task
 * context: mark a markdown task Done only on success, record a delivered
 * ticket (or a halted markdown task) as actioned, and end the run with the disposition from the agent's outcome
 * marker and any PR delivery failure the harness left on
 * `runContext.activeTaskContext`. Exported for pipeline-level tests.
 */
export async function settleImplementationRun(input: {
  tracker: TaskTrackerClient;
  task: ImplementationInput["task"];
  workflowKey: string;
  taskDir: string;
  incomplete: boolean;
  /** Why the agent session stopped before delivery, when it did. */
  haltReason?: string;
  outcome: ReturnType<typeof readImplementationReport>["outcome"];
}): Promise<void> {
  const { tracker, task, workflowKey, taskDir, haltReason, outcome } = input;
  // The in-memory halt flag backs up the incomplete-summary file, which may
  // have failed to write.
  const implementationIncomplete =
    input.incomplete ||
    haltReason !== undefined ||
    runContext.activeTaskContext?.deliveryHalt !== undefined;
  const disposition = settledRunDisposition(outcome);
  // A closed stacked base escalates even without the incomplete summary (skipped during shutdown).
  const stackBlocked = runContext.activeTaskContext?.stackBlocked;
  // A stopped or interrupted run never settles as delivered: a halted step
  // (verification) can still resolve to here. As in `handleTaskFailure`, the
  // shutdown handler reports and exits; returning would race its exit.
  if (isShuttingDown() && !implementationIncomplete && !stackBlocked) {
    return new Promise<never>(() => {});
  }
  if (
    isMarkdownTaskTracker(tracker) &&
    disposition.status === "succeeded" &&
    !implementationIncomplete &&
    !runContext.activeTaskContext?.hasRemainingWork
  ) {
    await tracker.markDoneIfSuccessful(workflowKey, taskDir);
  }
  if (implementationIncomplete || stackBlocked) {
    // Markdown tasks have no retry gate, and the run's own In Progress write
    // changes the file's stamp: without a marker a query that ignores status
    // re-runs a halted task on every poll.
    if (haltReason !== undefined && isMarkdownTaskTracker(tracker)) {
      await recordMarkdownTaskActioned(tracker, task, workflowKey);
    }
    // Default classes for this path; a failure noted where it happened (the
    // verify machinery, a push) wins and names its stage and cause instead.
    await finishUnfinishedRun(
      "escalated",
      stackBlocked
        ? `implementation handed back to a human: ${stackBlocked}`
        : (haltReason ?? "implementation incomplete; handed back to a human"),
      stackBlocked
        ? { outcomeClass: "review_hold", stage: "stack_base" }
        : { outcomeClass: "agent", stage: "implementation" },
    );
  } else {
    // Markdown tasks have no remote PR, so `applyActionedTransition` is a
    // no-op for them; record the file (Done, or left open when blocked) as
    // actioned here so a sweep does not re-implement it until the file changes.
    if (isMarkdownTaskTracker(tracker)) {
      await recordMarkdownTaskActioned(tracker, task, workflowKey);
    } else {
      await recordActionedWithoutPr({
        tracker,
        task,
        taskKey: workflowKey,
        prCreationFailure: runContext.activeTaskContext?.prCreationFailure,
      });
    }
    // A blocked run keeps the remaining success side effects above (actioned
    // record, PR status, retry-state reset) so polling does not re-dispatch
    // it; a markdown task stays out of Done so the file still shows it open.
    if (disposition.status === "escalated") {
      console.log(`\n🛑 Agent reported the goal as not met (${disposition.reason})`);
    } else if (disposition.status === "failed") {
      console.log(`\n❌ Run not delivered: ${disposition.reason}`);
    } else if (disposition.reason) {
      console.log(`\nℹ️  Agent reported the goal as ${disposition.reason}`);
    }
    // The run delivered (pushed, PR attempted), so there is nothing to preserve.
    await finishTaskRun(
      disposition.status,
      disposition.reason,
      deliveryRunOutcome(disposition.status, runContext.activeTaskContext?.prDeliveryFailure),
    );
    // A later reopen of the ticket starts with a clean retry slate.
    clearRetryState(workflowKey);
  }
  runContext.activeTaskContext = null;
}

/** Resolved task/tracker context for one pipeline run. */
interface PreparedTask {
  taskPrefix: string;
  markdownInput: boolean;
  tracker: TaskTrackerClient;
  task: Awaited<ReturnType<TaskTrackerClient["getTask"]>>;
  workflowKey: string;
  comments: Awaited<ReturnType<TaskTrackerClient["getComments"]>>;
  linkedResources: ReturnType<TaskTrackerClient["extractLinkedResources"]>;
  relatedIssues: Awaited<ReturnType<TaskTrackerClient["getRelatedWorkItems"]>>;
  taskDetails: ReturnType<TaskTrackerClient["formatTaskDetails"]>;
  projectSettings: ReturnType<typeof loadProjectSettings>;
  projectKey: string;
  descriptionText: ReturnType<TaskTrackerClient["extractDescriptionText"]>;
  priorRetryState: ReturnType<typeof getRetryState>;
}

/**
 * Validate the environment, fetch the task and its context, apply the retry
 * gate, and open the run record. Returns `null` when the retry gate skips a
 * batch task; single-task skips exit directly (with
 * {@link TASK_SKIP_EXIT_CODE} in a worker child, 0 otherwise).
 */
async function prepareTask(input: {
  taskKey: string;
  taskIndex: number;
  totalTasks: number;
}): Promise<PreparedTask | null> {
  const { taskKey, taskIndex, totalTasks } = input;
  const options = runContext.options;
  const resolvedAgent = runContext.resolvedAgent;

  const taskPrefix = totalTasks > 1 ? `[${taskIndex + 1}/${totalTasks}] ` : "";
  const markdownInput = isMarkdownFilePath(taskKey);

  if (!markdownInput) {
    await validateEnvironment();
  }

  const tracker = new TaskTrackerManager().getClient(taskKey);

  if (options.verbose && !markdownInput) {
    console.log("📥 Fetching task details...");
  }

  if (!markdownInput) {
    console.log(`${taskPrefix}🔍 Fetching task: ${taskKey}`);
  }

  const task = await tracker.getTask(taskKey);
  const workflowKey = task.key;

  if (markdownInput && isMarkdownTaskTracker(tracker)) {
    const raw = task.raw as MarkdownTaskRaw;
    console.log(`${taskPrefix}📄 Processing markdown file: ${raw.filePath}`);
  }

  // Load project settings to get status transitions
  const projectSettings = loadProjectSettings();
  const projectKey = resolveProjectKey(workflowKey, task);
  runContext.activeTaskContext = {
    taskKey: workflowKey,
    tracker,
    projectKey,
    summary: task.summary,
    movedToInProgress: false,
    confidential: isConfidentialTask(task),
  };

  // Fetch comments before the retry gate: a new comment since the last
  // incomplete attempt counts as a clarification and unlocks a retry.
  if (!isMarkdownTaskTracker(tracker)) {
    console.log("💬 Fetching comments...");
  }
  const comments = await tracker.getComments(workflowKey);
  if (!isMarkdownTaskTracker(tracker)) {
    console.log(`✅ Successfully fetched ${comments.length} comments`);
  }

  const retry = await applyRetryGate({ tracker, task, workflowKey, comments, totalTasks });
  if (!retry) return null;
  const { descriptionText, priorRetryState } = retry;

  // Structured run record for this attempt (skips above are not attempts).
  // Scheduled automations run through this same pipeline with their prompt
  // materialized as a markdown task; env markers attribute those runs.
  // Dashboard "Run now" triggers use the same markers with a `manual`
  // origin so run history distinguishes them from scheduled runs.
  const scheduledAutomationId = process.env.DEVINTERN_AUTOMATION_ID;
  const trackerName = process.env.TASK_TRACKER || "jira";
  const identity = resolveRunIdentity(process.env);
  beginRun({
    origin: identity.origin,
    queueClaim: process.env[QUEUE_CLAIM_ENV],
    taskKey: workflowKey,
    tracker: identity.tracker,
    team: identity.team,
    repo: identity.repo,
    // The harness that will implement this run (resolved at startup).
    harness: resolvedAgent.harness.name,
    ...(identity.automationId ? { automationId: identity.automationId } : {}),
    // Ticket link for remote trackers only: markdown-file inputs and
    // materialized automation prompts have no tracker page, and deriving
    // URLs from their synthetic keys would point nowhere.
    ticketUrl:
      markdownInput || scheduledAutomationId ? undefined : buildTicketUrl(trackerName, workflowKey),
  });
  await reportAgentSessionRunStarted();

  if (!isMarkdownTaskTracker(tracker)) {
    console.log("🔗 Extracting linked resources...");
  }
  const linkedResources = tracker.extractLinkedResources(task);
  if (!isMarkdownTaskTracker(tracker)) {
    console.log(`✅ Successfully extracted ${linkedResources.length} linked resources`);
  }

  if (!isMarkdownTaskTracker(tracker)) {
    console.log("🔗 Fetching related work items...");
  }
  const relatedIssues = await tracker.getRelatedWorkItems(task);
  if (!isMarkdownTaskTracker(tracker)) {
    console.log(`✅ Successfully fetched ${relatedIssues.length} related work items`);
  }

  if (!isMarkdownTaskTracker(tracker)) {
    console.log("📝 Formatting task details...");
    console.log(
      "🔍 Task structure:",
      JSON.stringify(
        {
          key: task.key,
          summary: task.summary,
          issueType: task.issueType,
        },
        null,
        2,
      ),
    );
  }

  let taskDetails;
  try {
    taskDetails = tracker.formatTaskDetails(task, comments, linkedResources, relatedIssues);
    console.log("✅ Successfully formatted task details");
  } catch (formatError) {
    console.error("❌ Error formatting task details:", formatError);
    throw formatError;
  }

  // A tracker ticket the worker stacked on an unmerged blocker's branch: the
  // worker passes the base via env because the ticket's own description lives
  // in the tracker.
  if (!markdownInput) {
    const stackedOn = takeStackBaseFromEnv(descriptionText, (message) =>
      console.warn(`⚠️  ${message}`),
    );
    if (stackedOn) {
      taskDetails.stackedOnSection = renderStackedOnSection(stackedOn);
      console.log(
        `🧱 Stacked on ${stackedOn.taskKey} PR #${stackedOn.prNumber} (${stackedOn.branch})`,
      );
    }
  }

  // Snapshot the ticket's description as markdown for the run record so the
  // dashboard shows what was asked even if the ticket changes or is deleted.
  recordRunTicket({
    description: TaskFormatter.buildTaskDescriptionMarkdown(taskDetails),
  });
  return {
    taskPrefix,
    markdownInput,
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
  };
}

/** Result of the retry gate: the state needed downstream when not skipped. */
interface RetryGateResult {
  descriptionText: ReturnType<TaskTrackerClient["extractDescriptionText"]>;
  priorRetryState: ReturnType<typeof getRetryState>;
}

/**
 * Skip an unchanged incomplete task. Returns `null` when the task should be
 * skipped (batch returns, single exits with {@link TASK_SKIP_EXIT_CODE} for a
 * worker child); otherwise returns the retry state.
 */
async function applyRetryGate(input: {
  tracker: TaskTrackerClient;
  task: Awaited<ReturnType<TaskTrackerClient["getTask"]>>;
  workflowKey: string;
  comments: Awaited<ReturnType<TaskTrackerClient["getComments"]>>;
  totalTasks: number;
}): Promise<RetryGateResult | null> {
  const { tracker, task, workflowKey, comments, totalTasks } = input;
  const options = runContext.options;

  // Retry gate: skip only when a previous attempt was reported incomplete
  // and nothing about the ticket has changed since (see lib/retry-gate.ts).
  const descriptionText = tracker.extractDescriptionText(task);
  const priorRetryState = isMarkdownTaskTracker(tracker) ? null : getRetryState(workflowKey);
  if (!isMarkdownTaskTracker(tracker)) {
    console.log("🔍 Checking for previous incomplete implementation attempts...");

    const decision = await shouldSkipRetry({
      taskKey: workflowKey,
      state: priorRetryState,
      description: descriptionText,
      comments,
      tracker,
      force: options.force,
    });

    if (decision.skip) {
      console.log(`\n⏭️  Skipping ${workflowKey} - ${decision.reason}`);
      console.log();

      // For batch processing, just return to continue with next task
      // For single task processing, this will end execution
      if (totalTasks > 1) {
        return null;
      }
      // Release lock before exiting
      if (runContext.lockManager) {
        runContext.lockManager.release();
      }
      // A worker child must not report a skip as success: exit 0 makes the
      // poller log "completed" and the fleet tear down the worktree even
      // though no run happened. Interactive runs keep a plain zero exit.
      process.exit(isWorkerChild() ? TASK_SKIP_EXIT_CODE : 0);
    }

    if (priorRetryState) {
      console.log(`🔁 Retrying ${workflowKey}: ${decision.reason}`);
    }
  }
  return { descriptionText, priorRetryState };
}

/** Print the fetched task summary and linked/related items. */
function displayTaskSummary(input: {
  taskDetails: ReturnType<TaskTrackerClient["formatTaskDetails"]>;
  tracker: TaskTrackerClient;
  linkedResources: ReturnType<TaskTrackerClient["extractLinkedResources"]>;
  relatedIssues: Awaited<ReturnType<TaskTrackerClient["getRelatedWorkItems"]>>;
  comments: Awaited<ReturnType<TaskTrackerClient["getComments"]>>;
}): void {
  const { taskDetails, tracker, linkedResources, relatedIssues, comments } = input;
  const options = runContext.options;

  // Display summary
  console.log("\n📋 Task Summary:");
  console.log(`   Key: ${taskDetails.key}`);
  console.log(`   Summary: ${taskDetails.summary}`);
  console.log(`   Type: ${taskDetails.issueType}`);
  console.log(`   Status: ${taskDetails.status}`);
  if (!isMarkdownTaskTracker(tracker)) {
    console.log(`   Priority: ${taskDetails.priority || "Not specified"}`);
    console.log(`   Assignee: ${taskDetails.assignee || "Unassigned"}`);
  }

  if (linkedResources.length > 0) {
    console.log(`   Linked Resources: ${linkedResources.length} found`);
    if (options.verbose) {
      linkedResources.forEach((resource) => {
        if (resource.url) {
          console.log(`     - ${resource.description}: ${resource.url}`);
        } else if (resource.issueKey) {
          console.log(`     - ${resource.linkType}: ${resource.issueKey}`);
        }
      });
    }
  }

  if (relatedIssues.length > 0) {
    console.log(`   Related Work Items: ${relatedIssues.length} found`);
    if (options.verbose) {
      relatedIssues.forEach((relatedIssue) => {
        console.log(
          `     - ${relatedIssue.linkType}: ${relatedIssue.key} - ${relatedIssue.summary} (${relatedIssue.status})`,
        );
      });
    }
  }

  if (comments.length > 0) {
    console.log(`   Comments: ${comments.length} found`);
  }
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
 * Build the retry/prompt context handed to the formatter, or undefined when
 * there is nothing to tell the agent.
 *
 * The resume branch, prior report, and landed-work summary are only claimed
 * when git delivery is enabled: {@link ensureFeatureBranch} skips the checkout
 * under `--no-git`, so the prompt must not tell the agent a branch was resumed
 * when it will not be.
 *
 * @param input.pickup - Session pickup decision from the run store
 * @param input.priorRetryState - Prior incomplete-attempt state, when retrying
 * @param input.gitEnabled - Whether the feature branch will be checked out
 * @param input.lastFailureSummary - Fallback failure summary for a plain retry
 */
export function buildRetryPromptContext(input: {
  pickup: SessionPickupDecision;
  priorRetryState: ReturnType<typeof getRetryState>;
  gitEnabled: boolean;
  lastFailureSummary?: string;
}): RetryPromptContext | undefined {
  const { pickup, priorRetryState, gitEnabled, lastFailureSummary } = input;
  if (!priorRetryState && pickup.kind !== "resume") {
    return undefined;
  }
  const priorAttempt = pickup.kind === "resume" ? pickup.session.attempt : undefined;
  const retryContext: RetryPromptContext = {
    attempt: priorRetryState ? priorRetryState.attemptCount + 1 : (priorAttempt ?? 1) + 1,
    newSinceMs: priorRetryState?.reportedAt,
  };
  if (pickup.kind === "resume") {
    if (gitEnabled) {
      retryContext.resumeBranch = pickup.session.branch;
      retryContext.previousReport = pickup.session.report;
      retryContext.landedWork = pickup.session.landed;
    }
    retryContext.previousFailureSummary = pickup.session.outcomeReason;
  } else {
    retryContext.previousFailureSummary = lastFailureSummary;
  }
  return retryContext;
}

/**
 * Create the task output directory, download direct and embedded attachments,
 * and write the agent prompt file (including retry context when applicable).
 */
async function materializeTaskPrompt(input: {
  task: Awaited<ReturnType<TaskTrackerClient["getTask"]>>;
  taskDetails: ReturnType<TaskTrackerClient["formatTaskDetails"]>;
  tracker: TaskTrackerClient;
  relatedIssues: Awaited<ReturnType<TaskTrackerClient["getRelatedWorkItems"]>>;
  workflowKey: string;
  priorRetryState: ReturnType<typeof getRetryState>;
  pickup: SessionPickupDecision;
}): Promise<{ taskDir: string; outputFile: string; attachmentMap: Map<string, string> }> {
  const { task, taskDetails, tracker, relatedIssues, workflowKey, priorRetryState, pickup } = input;

  // Create unified task-specific directory structure
  const baseOutputDir = ensureOutputDir();
  const taskDir = join(baseOutputDir, workflowKey.toLowerCase());
  const taskFileName = "task-details.md";

  // Create task directory if it doesn't exist
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });

  const outputFile = join(taskDir, taskFileName);
  const attachmentDir = join(taskDir, "attachments");

  // Download attachments automatically - both direct attachments and embedded ones
  if (!isMarkdownTaskTracker(tracker)) {
    console.log("\n🔍 Scanning content for embedded attachments...");
  }
  const attachmentMap = await downloadTaskAttachments({
    tracker,
    taskKey: workflowKey,
    taskDetails,
    relatedIssues,
    attachmentDir,
  });

  if (attachmentMap.size > 0) {
    console.log(`✅ Downloaded ${attachmentMap.size} total attachments to: ${attachmentDir}`);
  }

  // On a retry, tell the agent it is a retry, why the last attempt
  // stopped, and which comments arrived since. When the prior attempt left
  // resumable state (a branch and its own report), session pickup hands that
  // to the agent so it continues instead of re-deriving it.
  let retryContext: RetryPromptContext | undefined;
  if (priorRetryState || pickup.kind === "resume") {
    let lastFailureSummary: string | undefined;
    if (pickup.kind !== "resume") {
      try {
        const lastRun = new RunStore()
          .listRuns({ taskKey: workflowKey, limit: 10 })
          .find((run) => run.status === "escalated" || run.status === "failed");
        lastFailureSummary = lastRun?.outcomeReason;
      } catch {
        // Prompt context only — proceed without it.
      }
    }
    retryContext = buildRetryPromptContext({
      pickup,
      priorRetryState,
      gitEnabled: Boolean(runContext.options.git),
      lastFailureSummary,
    });
  }

  if (isMarkdownTaskTracker(tracker)) {
    // Local task files (including `worker add` ad-hoc tasks) get the same
    // resume guidance, so a re-queued task continues its inherited branch.
    tracker.writeAgentPrompt(
      outputFile,
      task,
      retryContext ? TaskFormatter.formatRetrySection(retryContext) : undefined,
    );
    console.log(`\n💾 Saved task details to: ${outputFile}`);
  } else {
    console.log(`\n💾 Saving formatted task details to: ${outputFile}`);
    TaskFormatter.saveFormattedTask(
      taskDetails,
      outputFile,
      resolveJiraSiteUrl(process.env)!,
      attachmentMap,
      undefined,
      retryContext,
    );
  }
  appendLinearGuidance(outputFile, delegatedRunContext());
  if (isConfidentialTask(task)) {
    appendFileSync(outputFile, confidentialPromptSection(workflowKey), "utf8");
  }
  // A rewritten file keeps its old mode; the prompt holds ticket content.
  chmodSync(outputFile, 0o600);
  return { taskDir, outputFile, attachmentMap };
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
    const branchResult = await Utils.createFeatureBranch(workflowKey, effectiveTargetBranch);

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
  attachmentMap: Map<string, string>;
  projectSettings: ReturnType<typeof loadProjectSettings>;
  projectKey: string;
  /** Recorded branch to inherit via session pickup, when resuming. */
  resumeBranch?: string;
  relatedIssues: Awaited<ReturnType<TaskTrackerClient["getRelatedWorkItems"]>>;
  priorRetryState: ReturnType<typeof getRetryState>;
  pickup: SessionPickupDecision;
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
    run: async ({
      taskDetails,
      workflowKey,
      tracker,
      attachmentMap,
      totalTasks,
      skipClarityCheck,
      pickup,
    }) => {
      if (pickup?.kind === "resume" && pickup.session.deferred?.feasibilityDone) {
        console.log("\n⏭️  Feasibility check passed before the run was deferred; skipping");
        return;
      }
      if (!skipClarityCheck) {
        await runFeasibilityCheck({ taskDetails, workflowKey, tracker, attachmentMap, totalTasks });
      }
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
    }) =>
      runImplementation({
        pickup,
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
        projectSettings,
        projectKey,
        resumeBranch: pickup.kind === "resume" ? pickup.session.branch : undefined,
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
