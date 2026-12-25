/**
 * Whether a run may implement its ticket, decided from the ticket's plan
 * record and comments before any agent or git work. The retry gate alone is not
 * enough: a dashboard retry passes `--force`, which skips it.
 */

import { runContext } from "../../cli/context";
import { clearRetryState, hashDescription } from "../../state/retry-state";
import { finishTaskRun } from "../../state/task-run";
import type { TaskTrackerClient } from "../../trackers/client";
import { isMarkdownTaskTracker } from "../../trackers/markdown/markdown-task-tracker-client";
import type { Comment, Task } from "../../../types/task-tracker";
import { isDelegatedRun } from "../agent-session-report";
import { readPlanAnswer } from "./answer";
import type { PlanAnswer } from "./answer";
import { needsPlan, planApprovalModeFromEnv } from "./mode";
import type { PlanApprovalMode } from "./mode";
import { PLAN_APPROVAL_STAGE, PLAN_COMMENTS_OFF_REASON, PLAN_WAIT_REASON } from "./outcome";
import type { PreviousPlan } from "./plan";
import { loadPlanRecord, savePlanRecord } from "./record";
import type { PlanApproval, PlanRecord } from "./record";

export type PlanGate = {
  /**
   * The ticket's last attempt posted a plan. That is not an incomplete
   * implementation, so the retry context of this run must not mention it.
   */
  afterPlan: boolean;
  /** The feasibility check that already passed for this description. */
  feasibility?: PlanRecord["feasibility"];
} & (
  | { kind: "uncovered" }
  /** Ends the run: nobody answered the plan, or it cannot be posted. */
  | { kind: "stop"; reason: string }
  | { kind: "approved"; plan: string; approval: PlanApproval }
  /** No approval yet: the plan step decides whether one is needed. */
  | { kind: "open"; mode: PlanApprovalMode; planned: boolean; previous?: PreviousPlan }
);

export interface PlanGateInput {
  tracker: TaskTrackerClient;
  task: Task;
  taskKey: string;
  /** Human comments: DevIntern's own and untrusted ones are already left out. */
  comments: readonly Comment[];
  descriptionText: string;
}

/** The record for a run plan approval does not cover, where it only words the prompt. */
function readRecordQuietly(taskKey: string): PlanRecord | null {
  try {
    return loadPlanRecord(taskKey);
  } catch {
    return null;
  }
}

/** Remember who approved. Attempts are counted from here: the plan was not one. */
function recordApproval(taskKey: string, record: PlanRecord, approval: PlanApproval): void {
  savePlanRecord(taskKey, { ...record, approval });
  clearRetryState(taskKey);
  console.log(`\n✅ Plan for ${taskKey} approved by ${approval.by}; implementing it`);
}

/** The approval a current plan has: recorded earlier, or given in a comment since. */
function findApproval(
  taskKey: string,
  record: PlanRecord,
  answer: PlanAnswer,
): PlanApproval | undefined {
  if (record.approval) return record.approval;
  if (answer.kind !== "approved") return undefined;
  const { by, instructions } = answer;
  const approval = { by, at: Date.now(), ...(instructions ? { instructions } : {}) };
  recordApproval(taskKey, record, approval);
  return approval;
}

/**
 * Read where the ticket stands: approved, unanswered, or in need of a plan.
 *
 * @throws When the plan record cannot be read or written, so that the run fails
 *   instead of implementing a ticket whose approval is unknown
 */
export function openPlanGate(input: PlanGateInput): PlanGate {
  const { tracker, taskKey } = input;
  if (isMarkdownTaskTracker(tracker)) return { kind: "uncovered", afterPlan: false };
  const mode = planApprovalModeFromEnv();
  if (mode === undefined || isDelegatedRun()) {
    const record = readRecordQuietly(taskKey);
    return { kind: "uncovered", afterPlan: record !== null && !record.approval };
  }
  const record = loadPlanRecord(taskKey);
  return record ? gateForRecord(input, mode, record) : gateWithoutRecord(input, mode);
}

/** The ticket has no plan yet. */
function gateWithoutRecord({ task }: PlanGateInput, mode: PlanApprovalMode): PlanGate {
  const required = needsPlan({ mode, labels: task.labels, prediction: undefined, planned: false });
  // Before the feasibility check, which would spend an agent run for nothing.
  if (required && runContext.options.skipComments) {
    return { kind: "stop", reason: PLAN_COMMENTS_OFF_REASON, afterPlan: false };
  }
  return { kind: "open", mode, planned: false, afterPlan: false };
}

/** The ticket has a plan: approved, answered with feedback, unanswered, or out of date. */
function gateForRecord(input: PlanGateInput, mode: PlanApprovalMode, record: PlanRecord): PlanGate {
  const { task, taskKey, comments, descriptionText } = input;
  // An edited description voids the approval and the feasibility result.
  const current = record.descriptionHash === hashDescription(descriptionText);
  const feasibility = current ? record.feasibility : undefined;
  const base = { afterPlan: !record.approval, ...(feasibility ? { feasibility } : {}) };

  const answer = readPlanAnswer(comments, record.postedAt);
  const approval = current ? findApproval(taskKey, record, answer) : undefined;
  if (approval) return { ...base, kind: "approved", plan: record.plan, approval };

  const open = { ...base, kind: "open" as const, mode, planned: true };
  if (!needsPlan({ mode, labels: task.labels, prediction: feasibility, planned: true })) {
    return open;
  }
  if (current && answer.kind === "none") return { ...base, kind: "stop", reason: PLAN_WAIT_REASON };
  if (runContext.options.skipComments) {
    return { ...base, kind: "stop", reason: PLAN_COMMENTS_OFF_REASON };
  }
  const feedback = answer.kind === "feedback" ? answer.comments : [];
  return {
    ...open,
    previous: { plan: record.plan, feedback, descriptionChanged: !current },
  };
}

/** End a run the gate stopped, before it did anything. */
export async function endStoppedPlanRun(taskKey: string, reason: string): Promise<void> {
  console.log(`\n📝 ${taskKey}: ${reason}`);
  await finishTaskRun("escalated", reason, {
    failure: { outcomeClass: "review_hold", stage: PLAN_APPROVAL_STAGE },
  });
  runContext.activeTaskContext = null;
}

/** Why the retry gate skips a ticket whose plan nobody answered, for the worker log. */
export function unansweredPlanReason(taskKey: string): string | undefined {
  if (planApprovalModeFromEnv() === undefined) return undefined;
  const record = readRecordQuietly(taskKey);
  return record && !record.approval ? PLAN_WAIT_REASON : undefined;
}
