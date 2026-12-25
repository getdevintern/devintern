// Preparing one task for the pipeline: validating the environment, fetching
// the task and its comments, links, and related items, applying the retry
// gate, opening the run record, and formatting the task details.
import { isMarkdownFilePath } from "@devintern/task-trackers";
import { runContext } from "../cli/context";
import { loadProjectSettings, resolveProjectKey } from "../config/project-settings";
import { validateEnvironment } from "../config/validate-environment";
import { renderStackedOnSection, takeStackBaseFromEnv } from "../dependencies/stacked-base";
import { shouldSkipRetry } from "../state/retry-gate";
import { getRetryState } from "../state/retry-state";
import { beginRun, recordRunTicket } from "../state/run-recorder";
import { TaskFormatter } from "./formatter";
import { buildTicketUrl } from "./ticket-url";
import type { TaskTrackerClient } from "../trackers/client";
import { TaskTrackerManager } from "../trackers/manager";
import { isMarkdownTaskTracker } from "../trackers/markdown/markdown-task-tracker-client";
import type { MarkdownTaskRaw } from "../trackers/markdown/markdown-task-tracker-client";
import { TASK_SKIP_EXIT_CODE, isWorkerChild } from "../worker/usage-limit-protocol";
import { QUEUE_CLAIM_ENV } from "../workspace/queue-failure-reason";
import { reportAgentSessionRunStarted } from "./agent-session-report";
import { endStoppedPlanRun, openPlanGate, unansweredPlanReason } from "./plan-approval/gate";
import type { PlanGate } from "./plan-approval/gate";
import { isConfidentialTask } from "./confidential";
import { writeRunOutcomeHint } from "../worker/run-outcome-protocol";
import { resolveTriggerLabels } from "./trigger-labels";
import { resolveRunIdentity } from "./run-identity";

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
  /** Where the ticket's plan approval stands. */
  planGate: PlanGate;
}

/**
 * Validate the environment, fetch the task and its context, apply the retry
 * gate, and open the run record. Returns `null` when the retry gate skips a
 * batch task; single-task skips exit directly (with
 * {@link TASK_SKIP_EXIT_CODE} in a worker child, 0 otherwise).
 */
export async function prepareTask(input: {
  taskKey: string;
  taskIndex: number;
  totalTasks: number;
}): Promise<PreparedTask | null> {
  const { taskKey, taskIndex, totalTasks } = input;
  const options = runContext.options;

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
  if (await applyRunHold({ tracker, task, totalTasks })) return null;

  beginTaskRun(workflowKey, markdownInput);
  await reportAgentSessionRunStarted();

  const { linkedResources, relatedIssues, taskDetails } = await collectTaskDetails(
    tracker,
    task,
    comments,
  );

  // A tracker ticket the worker stacked on an unmerged blocker's branch: the
  // worker passes the base via env because the ticket's own description lives
  // in the tracker.
  if (!markdownInput) {
    applyStackedOnSection(taskDetails, descriptionText);
  }

  // Snapshot the ticket's description as markdown for the run record so the
  // dashboard shows what was asked even if the ticket changes or is deleted.
  recordRunTicket({
    description: TaskFormatter.buildTaskDescriptionMarkdown(taskDetails),
  });
  const planGate = openPlanGate({
    tracker,
    task,
    taskKey: workflowKey,
    comments,
    descriptionText,
  });
  if (planGate.kind === "stop") {
    await endStoppedPlanRun(workflowKey, planGate.reason);
    return null;
  }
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
    // Posting a plan was not an incomplete attempt, so the prompt must not say so.
    priorRetryState: planGate.afterPlan ? null : priorRetryState,
    planGate,
  };
}

/**
 * Open the structured run record for this attempt (retry-gate skips are not
 * attempts).
 */
function beginTaskRun(workflowKey: string, markdownInput: boolean): void {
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
    harness: runContext.resolvedAgent.harness.name,
    ...(identity.automationId ? { automationId: identity.automationId } : {}),
    // Ticket link for remote trackers only: markdown-file inputs and
    // materialized automation prompts have no tracker page, and deriving
    // URLs from their synthetic keys would point nowhere.
    ticketUrl:
      markdownInput || scheduledAutomationId ? undefined : buildTicketUrl(trackerName, workflowKey),
  });
}

/**
 * Fetch the task's linked resources and related work items and format the
 * task details the prompt is built from.
 */
async function collectTaskDetails(
  tracker: TaskTrackerClient,
  task: PreparedTask["task"],
  comments: PreparedTask["comments"],
): Promise<Pick<PreparedTask, "linkedResources" | "relatedIssues" | "taskDetails">> {
  const remoteTracker = !isMarkdownTaskTracker(tracker);
  if (remoteTracker) {
    console.log("🔗 Extracting linked resources...");
  }
  const linkedResources = tracker.extractLinkedResources(task);
  if (remoteTracker) {
    console.log(`✅ Successfully extracted ${linkedResources.length} linked resources`);
  }

  if (remoteTracker) {
    console.log("🔗 Fetching related work items...");
  }
  const relatedIssues = await tracker.getRelatedWorkItems(task);
  if (remoteTracker) {
    console.log(`✅ Successfully fetched ${relatedIssues.length} related work items`);
  }

  if (remoteTracker) {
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
  return { linkedResources, relatedIssues, taskDetails };
}

/** Add the "stacked on" section when the worker stacked this ticket on a blocker's PR. */
function applyStackedOnSection(
  taskDetails: PreparedTask["taskDetails"],
  descriptionText: PreparedTask["descriptionText"],
): void {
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
      const planReason = unansweredPlanReason(workflowKey);
      console.log(`\n⏭️  Skipping ${workflowKey} - ${planReason ?? decision.reason}`);
      console.log();
      // Lets the worker log the same reason for its skip.
      if (planReason) writeRunOutcomeHint({ status: "escalated", reason: planReason });

      endSkippedRun(totalTasks);
      return null;
    }

    if (priorRetryState) {
      console.log(`🔁 Retrying ${workflowKey}: ${decision.reason}`);
    }
  }
  return { descriptionText, priorRetryState };
}

/**
 * For batch processing, returns so the caller continues with the next task.
 * For a single task, ends the process.
 */
function endSkippedRun(totalTasks: number): void {
  if (totalTasks > 1) return;
  // Release lock before exiting
  if (runContext.lockManager) {
    runContext.lockManager.release();
  }
  // A worker child must not report a skip as success: exit 0 makes the
  // poller log "completed" and the fleet tear down the worktree even
  // though no run happened. Interactive runs keep a plain zero exit.
  process.exit(isWorkerChild() ? TASK_SKIP_EXIT_CODE : 0);
}

/**
 * Skip a task the tracker holds back (see `checkRunHold`). `--force` does not
 * lift a hold: only a maintainer re-applying the label does.
 *
 * @returns Whether the task is held (a single held task exits instead).
 */
async function applyRunHold(input: {
  tracker: TaskTrackerClient;
  task: PreparedTask["task"];
  totalTasks: number;
}): Promise<boolean> {
  const { tracker, task, totalTasks } = input;
  if (!tracker.checkRunHold) return false;
  const reason = await tracker.checkRunHold(task, {
    triggerLabels: resolveTriggerLabels(runContext.options.query),
    notify: !runContext.options.skipComments,
  });
  if (!reason) return false;
  console.log(`\n⏸️  Holding ${task.key} - ${reason}`);
  console.log();
  // Lets the worker log why it skipped; no run record, as nothing ran.
  writeRunOutcomeHint({ status: "escalated", reason: `held: ${reason}` });
  endSkippedRun(totalTasks);
  return true;
}

/** Print the fetched task summary and linked/related items. */
export function displayTaskSummary(input: {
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
