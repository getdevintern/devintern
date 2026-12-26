/**
 * Failure handling for a single task attempt, split out of `pipeline.ts`.
 */

import { ProviderBlockedError, UsageLimitError } from "@devintern/agent-harness";
import { isTrialRun } from "../automation/trial-env";
import { captureError, flushErrorTracking } from "@devintern/utils";
import { adoptAgentCreatedChangeRequest } from "../agent/adopt-change-request";
import {
  AGENT_START_STAGE,
  agentStartFixHint,
  agentStartMaxAttempts,
  agentStartReason,
} from "../agent/agent-start-failure";
import { HarnessUnavailableError } from "../agent/harness-startup";
import { flushAnalyticsAndExit } from "../cli/bootstrap";
import { isWorkerTaskProcess, runContext } from "../cli/context";
import { isShuttingDown } from "../cli/shutdown-state";
import { getActiveTrackerType } from "../config/project-settings";
import { readAgentStartFailureStreak } from "../observability/agent-start-health";
import { flushAnalytics, trackInteractiveTaskRun } from "../observability/analytics";
import { failureFromError, formatFailureCause } from "../state/run-outcome";
import { currentRunStep, getActiveRunContext } from "../state/run-recorder";
import { resolveQueueDbPath } from "../state/webhook-queue";
import {
  exitIfWorkerProviderBlocked,
  HARNESS_UNAVAILABLE_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  isWorkerChild,
  writeUsageLimitHint,
} from "../worker/usage-limit-protocol";
import { reportDevInternDefect } from "./defect-report";
import { finishDeferredRun } from "./preserve-deferred-work";
import { finishUnfinishedRun } from "./preserve-work";
import { reportProcessingFailure, returnDeferredTaskToReady } from "./processing-failure";

/** Identifies the task attempt for failure handling. */
export interface TaskAttempt {
  taskKey: string;
  taskIndex: number;
  totalTasks: number;
}

/** Record and flush the analytics of a failed run a person started. */
async function flushInteractiveFailure(): Promise<void> {
  if (isWorkerTaskProcess()) return;
  await trackInteractiveTaskRun({
    tracker: getActiveTrackerType(),
    outcome: "failed",
    taskCount: 1,
    runMode: runContext.options.query ? "query" : "tasks",
  });
  await flushAnalytics();
}

/**
 * The provider refused this host's network: not the task's failure and not an
 * attempt. A worker child hands the ticket back, exits, and lets the parent
 * retry later. Interactive runs keep the normal failure path.
 */
async function handleProviderBlock(error: unknown): Promise<void> {
  if (!(error instanceof ProviderBlockedError) || !isWorkerChild()) return;
  await finishDeferredRun(error.message);
  await returnDeferredTaskToReady();
  runContext.lockManager?.release();
  exitIfWorkerProviderBlocked(error);
}

/**
 * Handle a failed task attempt. Usage limits defer without failing the task;
 * other errors record tracker feedback and either rethrow (batch) or exit.
 */
export async function handleTaskFailure(error: unknown, attempt: TaskAttempt): Promise<never> {
  // A termination signal kills the agent too, so its failure is not the task's.
  // The shutdown handler reports the interruption and exits; reporting, saving,
  // or pushing from here would race it.
  if (isShuttingDown()) return new Promise<never>(() => {});

  const { taskKey, taskIndex, totalTasks } = attempt;
  const options = runContext.options;

  if (error instanceof UsageLimitError) {
    // Before anything else: the retry continues from the work saved here.
    await finishDeferredRun(error.message);
    if (isWorkerChild()) {
      console.warn(`\n⏳ ${error.message}. Signaling worker to fail over.`);
      await returnDeferredTaskToReady();
      if (runContext.lockManager) {
        runContext.lockManager.release();
      }
      writeUsageLimitHint(error);
      await flushAnalyticsAndExit(USAGE_LIMIT_EXIT_CODE);
    }
    console.warn(`\n⏳ ${error.message}. Stopping; will retry on the next scheduled run.`);
    try {
      await reportProcessingFailure(taskKey, `${error.message} (usage limit)`);
    } catch {
      /* best-effort */
    }
    if (totalTasks > 1) {
      throw error;
    }
    if (runContext.lockManager) {
      runContext.lockManager.release();
    }
    await flushAnalyticsAndExit(0);
  }

  await handleProviderBlock(error);

  // A harness that could not start is a configuration problem, not a task
  // attempt. In a worker child, signal the parent to fail over/defer without
  // posting a failure comment or recording retry state. A deferral hands the
  // ticket back to its ready status, so the next poll's query sees it again.
  // Interactive runs keep the normal failure path below.
  if (error instanceof HarnessUnavailableError && isWorkerChild()) {
    // Bound the loop: an agent CLI that exits at once (bad API key, missing
    // login) would otherwise be deferred and retried forever. After the
    // budget the run settles `failed` (environment), which raises a
    // notification and keeps the ticket out of the sweep until it changes.
    const activeRun = getActiveRunContext();
    const attempt =
      (activeRun?.taskKey
        ? readAgentStartFailureStreak(resolveQueueDbPath(), activeRun.taskKey, activeRun.id)
        : 0) + 1;
    const maxAttempts = agentStartMaxAttempts();
    if (attempt >= maxAttempts) {
      await finishDeferredRun(agentStartReason(error.message), {
        outcomeClass: "environment",
        stage: AGENT_START_STAGE,
        cause: formatFailureCause(error.message),
      });
      console.error(
        `\n❌ ${error.message}. The agent CLI failed to start ${attempt} time(s) in a row; ` +
          "giving up on this task until it is retried. See `devintern worker status`.",
      );
      if (runContext.lockManager) {
        runContext.lockManager.release();
      }
      await flushAnalyticsAndExit(1);
    }
    await finishDeferredRun(agentStartReason(error.message));
    console.warn(
      `\n🛠️  ${error.message}. Start attempt ${attempt}/${maxAttempts}; ` +
        "signaling worker to try the next harness or retry later.",
    );
    await returnDeferredTaskToReady();
    if (runContext.lockManager) {
      runContext.lockManager.release();
    }
    await flushAnalyticsAndExit(HARNESS_UNAVAILABLE_EXIT_CODE);
  }

  const err = error as Error;
  // Captured before the run ends so a defect report can be attached to it.
  const failedRunId = getActiveRunContext()?.id;
  const failedStep = currentRunStep();
  // A failed run may still have pushed a branch and opened a PR itself (agents
  // sometimes run `gh pr create`). Register and label it so review polling and
  // PR metadata stay correct; the run remains failed.
  // Before the run ends, so its Linear agent session still takes the link.
  const context = runContext.activeTaskContext;
  if (!isTrialRun())
    await adoptAgentCreatedChangeRequest({
      taskKey,
      ticket: context
        ? {
            tracker: context.tracker,
            taskKey: context.taskKey,
            summary: context.summary ?? "",
            skipComments: options.skipComments,
          }
        : undefined,
    });

  // An exception reaching here is a DevIntern step failing (or the
  // environment), unless the step that halted already classified it.
  await finishUnfinishedRun("failed", err.message, failureFromError(err, failedStep));

  const taskPrefix = totalTasks > 1 ? `[${taskIndex + 1}/${totalTasks}] ` : "";
  console.error(`${taskPrefix}❌ Error processing ${taskKey}: ${err.message}`);
  if (error instanceof HarnessUnavailableError) {
    console.error(`   Fix: ${agentStartFixHint(error.harnessName, err.message)}`);
  }
  if (options.verbose && err.stack) {
    console.error(err.stack);
  }
  captureError(error, {
    taskKey,
    tracker: process.env.TASK_TRACKER || "jira",
    stage: "process-task",
  });

  try {
    await reportProcessingFailure(taskKey, err.message);
  } catch {
    /* best-effort */
  }
  // Opt-in ([reporting] auto_report): report confirmed DevIntern defects.
  // Never throws, and runs after the failure is recorded and fed back.
  await reportDevInternDefect({
    error,
    taskKey,
    ...(failedRunId !== undefined ? { runId: failedRunId } : {}),
    ...(failedStep ? { failedStep } : {}),
  });
  runContext.activeTaskContext = null;

  if (totalTasks > 1) {
    throw error;
  }
  await flushInteractiveFailure();
  await flushErrorTracking();
  process.exit(1);
}
