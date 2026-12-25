// Settling a task run after the agent session: choosing the run's disposition
// from the agent's outcome marker and any PR delivery failure, marking the task
// Done or actioned, and finishing the run record.
import type { readImplementationReport } from "../agent/implementation-report";
import {
  deliveryDispositionFailure,
  deliveryRunDisposition,
  noopOutcomeReason,
  outcomeRunDisposition,
} from "../agent/implementation-outcome";
import { isShuttingDown } from "../cli/shutdown-state";
import { runContext } from "../cli/context";
import type { PrDeliveryFailure } from "../cli/context";
import { clearRetryState } from "../state/retry-state";
import { WorkerState } from "../state/worker-state";
import { finishTaskRun } from "../state/task-run";
import type { TaskTrackerClient } from "../trackers/client";
import { isMarkdownTaskTracker } from "../trackers/markdown/markdown-task-tracker-client";
import type { MarkdownTaskRaw } from "../trackers/markdown/markdown-task-tracker-client";
import { actionedSourceKeyFromEnv, recordTaskActioned } from "./actioned-state";
import { recordActionedWithoutPr } from "./actioned-without-pr";
import { clearPlanRecord } from "./plan-approval/record";
import { finishUnfinishedRun } from "./preserve-work";

type TrackerTask = Awaited<ReturnType<TaskTrackerClient["getTask"]>>;

/**
 * Mark a markdown task actioned, re-reading the file this run read: ad-hoc and
 * automation task files live outside `MARKDOWN_TASKS_DIR`, where the key alone
 * does not resolve.
 */
async function recordMarkdownTaskActioned(
  tracker: TaskTrackerClient,
  task: TrackerTask,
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
  task: TrackerTask;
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
    await settleHandedBackRun({ tracker, task, workflowKey, haltReason, stackBlocked });
  } else {
    await settleDeliveredRun({ tracker, task, workflowKey, disposition });
  }
  runContext.activeTaskContext = null;
}

/** What a run settles: the task it worked on and the tracker it came from. */
interface SettledTask {
  tracker: TaskTrackerClient;
  task: TrackerTask;
  workflowKey: string;
}

/**
 * Settle a run the agent handed back to a human (incomplete, halted, or
 * blocked by a closed stacked base): escalate it, preserving its work.
 */
async function settleHandedBackRun(
  input: SettledTask & { haltReason: string | undefined; stackBlocked: string | undefined },
): Promise<void> {
  const { tracker, task, workflowKey, haltReason, stackBlocked } = input;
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
}

/**
 * Settle a run that delivered (pushed, PR attempted): record the task as
 * actioned and finish the run with the agent's reported disposition.
 */
async function settleDeliveredRun(
  input: SettledTask & { disposition: ReturnType<typeof settledRunDisposition> },
): Promise<void> {
  const { tracker, task, workflowKey, disposition } = input;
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
  // A later edit of the ticket starts with a new plan. A failed or blocked run
  // keeps the approval, so its retry does not ask again.
  if (disposition.status === "succeeded" && !isMarkdownTaskTracker(tracker)) {
    clearPlanRecord(workflowKey);
  }
  // A later reopen of the ticket starts with a clean retry slate.
  clearRetryState(workflowKey);
}
