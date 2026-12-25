// The agent prompt file for a task run: its output directory, downloaded
// attachments, and the retry and resume context a repeated attempt is told.
import { appendFileSync, chmodSync, mkdirSync } from "fs";
import { join } from "path";
import { runContext } from "../cli/context";
import { ensureOutputDir, taskOutputDir } from "../config/output-dir";
import type { getRetryState } from "../state/retry-state";
import { RunStore } from "../state/run-recorder";
import type { SessionPickupDecision } from "../state/session-pickup";
import type { TaskTrackerClient } from "../trackers/client";
import { resolveJiraSiteUrl } from "../trackers/jira/auth";
import { isMarkdownTaskTracker } from "../trackers/markdown/markdown-task-tracker-client";
import { delegatedRunContext } from "./agent-session-report";
import { confidentialPromptSection, isConfidentialTask } from "./confidential";
import { TaskFormatter } from "./formatter";
import type { RetryPromptContext } from "./formatter";
import { appendLinearGuidance } from "./linear-guidance";
import { appendApprovedPlan } from "./plan-approval/prompt-section";
import type { PlanGate } from "./plan-approval/gate";
import { PLAN_WAIT_REASON } from "./plan-approval/outcome";
import { downloadTaskAttachments } from "./task-attachments";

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
    // A plan that waited for approval says nothing about the work on the branch.
    if (pickup.session.outcomeReason !== PLAN_WAIT_REASON) {
      retryContext.previousFailureSummary = pickup.session.outcomeReason;
    }
  } else {
    retryContext.previousFailureSummary = lastFailureSummary;
  }
  return retryContext;
}

/**
 * Create the task output directory, download direct and embedded attachments,
 * and write the agent prompt file (including retry context when applicable).
 */
export async function materializeTaskPrompt(input: {
  task: Awaited<ReturnType<TaskTrackerClient["getTask"]>>;
  taskDetails: ReturnType<TaskTrackerClient["formatTaskDetails"]>;
  tracker: TaskTrackerClient;
  relatedIssues: Awaited<ReturnType<TaskTrackerClient["getRelatedWorkItems"]>>;
  workflowKey: string;
  priorRetryState: ReturnType<typeof getRetryState>;
  pickup: SessionPickupDecision;
  /** Replies section of a re-queued ad-hoc task (`formatOperatorReplies`), or `""`. */
  operatorReply: string;
  /** The approved plan goes into the prompt. */
  planGate?: PlanGate;
}): Promise<{ taskDir: string; outputFile: string; attachmentMap: Map<string, string> }> {
  const { task, taskDetails, tracker, relatedIssues, workflowKey, priorRetryState, pickup } = input;

  // Create unified task-specific directory structure
  ensureOutputDir();
  const taskDir = taskOutputDir(workflowKey);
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
    const retrySection = retryContext ? TaskFormatter.formatRetrySection(retryContext) : "";
    tracker.writeAgentPrompt(
      outputFile,
      task,
      [retrySection.trim(), input.operatorReply].filter(Boolean).join("\n\n"),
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
  appendApprovedPlan(outputFile, input.planGate);
  appendLinearGuidance(outputFile, delegatedRunContext());
  if (isConfidentialTask(task)) {
    appendFileSync(outputFile, confidentialPromptSection(workflowKey), "utf8");
  }
  // A rewritten file keeps its old mode; the prompt holds ticket content.
  chmodSync(outputFile, 0o600);
  return { taskDir, outputFile, attachmentMap };
}
