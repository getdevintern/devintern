/**
 * The pipeline's plan step: when the ticket needs an approved plan and has
 * none, propose one, post it on the ticket, and stop the run there.
 */

import { runContext } from "../../cli/context";
import { isWorkerSubprocess } from "../../config/config-dir";
import { recordAttemptForRetryGate } from "../../agent/session-halt";
import type { TaskPrediction } from "../../agent/task-prediction";
import { formatFailureCause } from "../../state/run-outcome";
import { hashDescription } from "../../state/retry-state";
import { noteRunFailure, recordRunStage } from "../../state/run-recorder";
import type { TaskTrackerClient } from "../../trackers/client";
import { resolveJiraSiteUrl } from "../../trackers/jira/auth";
import { formatPlanApprovalMarkdown } from "../../trackers/shared/markdown-comment-formatter";
import type { FormattedTaskDetails, Task } from "../../../types/task-tracker";
import type { PlanGate } from "./gate";
import { needsPlan } from "./mode";
import { PLAN_APPROVAL_STAGE, PLAN_COMMENTS_OFF_REASON, PLAN_WAIT_REASON } from "./outcome";
import { formatPlanPrompt, proposePlan } from "./plan";
import { clearPlanRecord, savePlanRecord } from "./record";
import { dropUnusedBranch } from "./unused-branch";

export interface PlanStepInput {
  gate: PlanGate;
  tracker: TaskTrackerClient;
  task: Task;
  taskKey: string;
  taskDetails: FormattedTaskDetails;
  attachmentMap: Map<string, string>;
  /** What the feasibility check predicted, in this run or an earlier one. */
  prediction: TaskPrediction | undefined;
  /** The feasibility check passed, so it need not run again after the approval. */
  feasibilityPassed: boolean;
  /** Set when the run continues the branch of an earlier attempt. */
  resumeBranch?: string;
}

/** Errors that defer the run or move it to another agent; they are not the plan's failure. */
const DEFERRAL_ERRORS = new Set([
  "UsageLimitError",
  "HarnessUnavailableError",
  "ProviderBlockedError",
]);

/** Record the plan stage as failed and classify the run's failure. */
function notePlanFailure(
  error: unknown,
  startedAt: number,
  outcomeClass: "agent" | "environment",
): void {
  const { message } = error as Error;
  recordRunStage(PLAN_APPROVAL_STAGE, { startedAt, status: "failed", summary: message });
  noteRunFailure({ outcomeClass, stage: PLAN_APPROVAL_STAGE, cause: formatFailureCause(message) });
}

/** End the run as waiting for a person. */
function halt(reason: string): string {
  noteRunFailure({ outcomeClass: "review_hold", stage: PLAN_APPROVAL_STAGE });
  return reason;
}

/**
 * Post the plan on the ticket.
 *
 * @returns When it was posted. Answers are compared with this, and the tracker
 *   dates them, so its clock counts. Without one it is the time before the
 *   comment was sent, so no answer can be older than the plan.
 */
async function postPlan(tracker: TaskTrackerClient, taskKey: string, plan: string) {
  const sentAt = Date.now();
  const createdAt = await tracker.postComment(taskKey, {
    format: "markdown",
    body: formatPlanApprovalMarkdown(plan),
  });
  return Date.parse(createdAt ?? "") || sentAt;
}

/**
 * Post a plan when the ticket needs one.
 *
 * @returns Why the run ends here, or undefined when it may implement the ticket
 * @throws When the plan cannot be written, posted, or recorded; the run then
 *   fails and nothing is implemented
 */
export async function runPlanStep(input: PlanStepInput): Promise<string | undefined> {
  const { gate, tracker, task, taskKey, prediction } = input;
  if (gate.kind === "approved") return undefined;
  if (gate.kind === "stop") return halt(gate.reason);
  if (
    gate.kind === "uncovered" ||
    !needsPlan({ mode: gate.mode, labels: task.labels, prediction, planned: gate.planned })
  ) {
    // This run implements the ticket without an approval, so an unanswered plan is history.
    if (gate.afterPlan) clearPlanRecord(taskKey);
    return undefined;
  }
  if (runContext.options.skipComments) return halt(PLAN_COMMENTS_OFF_REASON);

  const startedAt = Date.now();
  let plan: string;
  try {
    const prompt = formatPlanPrompt({
      taskDetails: input.taskDetails,
      trackerBaseUrl: resolveJiraSiteUrl(process.env),
      attachmentMap: input.attachmentMap,
      previous: gate.previous,
    });
    plan = await proposePlan(runContext.resolvedAgent, taskKey, prompt);
  } catch (error) {
    if (!DEFERRAL_ERRORS.has((error as Error).name)) notePlanFailure(error, startedAt, "agent");
    throw error;
  }

  let postedAt: number;
  try {
    postedAt = await postPlan(tracker, taskKey, plan);
  } catch (error) {
    const failure = new Error(`the plan could not be posted: ${(error as Error).message}`);
    notePlanFailure(failure, startedAt, "environment");
    throw failure;
  }
  savePlanRecord(taskKey, {
    plan,
    descriptionHash: hashDescription(tracker.extractDescriptionText(task)),
    postedAt,
    ...(input.feasibilityPassed
      ? {
          feasibility: {
            size: prediction?.size,
            sizeConfidence: prediction?.sizeConfidence,
            sizeReason: prediction?.sizeReason,
            traits: prediction?.traits,
          },
        }
      : {}),
  });
  // Keeps polls away until someone changes the ticket or comments.
  recordAttemptForRetryGate({ taskKey, task, tracker }, postedAt);
  recordRunStage(PLAN_APPROVAL_STAGE, {
    startedAt,
    status: "succeeded",
    summary: gate.previous ? "revised plan posted on the ticket" : "plan posted on the ticket",
    detail: { plan },
  });
  // A dashboard retry can run in a person's own checkout; leave that one alone.
  if (runContext.options.git && !input.resumeBranch && isWorkerSubprocess()) {
    await dropUnusedBranch();
  }
  console.log(`\n📝 ${taskKey}: plan posted; waiting for "approve" on the ticket`);
  return halt(PLAN_WAIT_REASON);
}
