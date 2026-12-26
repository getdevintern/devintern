import type { PlanEvent } from "@/lib/plans";

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The task a supervisor or rule event is about, for the timeline line. */
function subject(detail: Record<string, unknown>): string {
  return text(detail.localId) || text(detail.taskKey);
}

function because(detail: Record<string, unknown>): string {
  const reason = text(detail.reason);
  return reason ? ` — ${reason}` : "";
}

/** The two tasks a paired review event is about. */
function pairOf(detail: PlanEvent["detail"]): string {
  return Array.isArray(detail.pair) ? detail.pair.join(" and ") : "two tasks";
}

const SIMPLE: Record<string, (event: PlanEvent) => string> = {
  proposed: (event) => `Proposed by ${event.actor}`,
  enqueued: (event) => `Enqueued ${count(event.detail.tasks)} tasks (${event.actor})`,
  completed: () => "Every task settled: the plan is complete",
  paused: (event) => `Supervisor paused by ${event.actor}`,
  resumed: (event) => `Supervisor resumed by ${event.actor}`,
  task_started: (event) => `Started ${subject(event.detail)}`,
  task_succeeded: (event) => `${subject(event.detail)} finished`,
  task_failed: (event) =>
    `${subject(event.detail)} failed${text(event.detail.message) ? `: ${text(event.detail.message)}` : ""}`,
  task_cancelled: (event) => `${subject(event.detail)} was cancelled`,
  task_deferred: (event) => `${subject(event.detail)} was deferred by the worker`,
  task_usage_limited: (event) => `${subject(event.detail)} waits for the usage limit`,
  task_blocked: (event) => `${subject(event.detail)} is blocked by a dependency`,
  task_interrupted: (event) => `${subject(event.detail)} was interrupted and resumed`,
  task_pr_opened: (event) => `${subject(event.detail)} opened ${text(event.detail.prUrl)}`,
  retry_scheduled: (event) => `Retrying ${subject(event.detail)}${because(event.detail)}`,
  retry_after_limit: (event) =>
    `Retrying ${subject(event.detail)} after the usage limit${because(event.detail)}`,
  waiting: (event) => `${subject(event.detail)}: ${text(event.detail.reason)}`,
  dependents_blocked: (event) =>
    `Blocked ${count(event.detail.blocked)} dependent task(s)${because(event.detail)}`,
  needs_judgment: (event) =>
    `${subject(event.detail)} needs the supervisor (${text(event.detail.trigger)})${because(event.detail)}`,
  supervisor_turn: (event) =>
    `Supervisor turn ${String(event.detail.turn ?? "")}${subject(event.detail) ? ` on ${subject(event.detail)}` : ""}`,
  supervisor_turn_done: (event) =>
    `Supervisor finished: ${String(event.detail.applied ?? 0)} change(s), ${String(event.detail.asked ?? 0)} question(s)${because(event.detail)}`,
  supervisor_turn_failed: (event) => `Supervisor turn failed${because(event.detail)}`,
  supervisor_waiting: (event) => `Supervisor waiting${because(event.detail)}`,
  supervisor_capped: (event) => `Supervisor stopped${because(event.detail)}`,
  supervisor_retry: (event) =>
    `Supervisor retried ${subject(event.detail)}${because(event.detail)}`,
  supervisor_update_task: (event) =>
    `Supervisor updated the brief of ${subject(event.detail)}${because(event.detail)}`,
  supervisor_add_dependency: (event) =>
    `Supervisor made ${subject(event.detail)} wait for ${text(event.detail.dependsOn)}${because(event.detail)}`,
  supervisor_add_task: (event) =>
    `Supervisor added task ${subject(event.detail)}${because(event.detail)}`,
  supervisor_amend_contract: (event) =>
    `Supervisor amended the contract (${count(event.detail.updated)} pending brief(s) updated)${because(event.detail)}`,
  supervisor_accept_verdict: (event) =>
    event.detail.pair
      ? `Supervisor accepted the interface mismatch of ${pairOf(event.detail)}${because(event.detail)}`
      : `Supervisor accepted the review gaps of ${subject(event.detail)}${because(event.detail)}`,
  supervisor_accept_partial: (event) =>
    `Supervisor accepted the partial result of ${subject(event.detail)}${because(event.detail)}`,
  conformance_verdict: (event) =>
    `Conformance review of ${subject(event.detail)}: ${text(event.detail.verdict).replace("_", " ")}`,
  conformance_failed: (event) =>
    `Conformance review of ${subject(event.detail)} failed${because(event.detail)}`,
  conformance_skipped: (event) =>
    `Conformance review of ${subject(event.detail)} skipped${because(event.detail)}`,
  interface_verdict: (event) =>
    `Interface review of ${pairOf(event.detail)}: ${text(event.detail.verdict)}`,
  interface_failed: (event) =>
    `Interface review of ${pairOf(event.detail)} failed${because(event.detail)}`,
  interface_skipped: (event) =>
    `Interface review of ${pairOf(event.detail)} skipped${because(event.detail)}`,
  task_pr_updated: (event) => `The pull request of ${subject(event.detail)} was updated`,
  report_written: (event) => `Final report written (${text(event.detail.outcome)})`,
  action_refused: (event) =>
    `Supervisor wanted to ${text(event.detail.tool)}, which it may not do alone${because(event.detail)}`,
  instruction: (event) => `${event.actor} instructed the supervisor: ${text(event.detail.message)}`,
  instruction_reply: (event) => `Supervisor replied${because(event.detail)}`,
  accept_verdict: (event) =>
    event.detail.pair
      ? `${event.actor} accepted the interface mismatch of ${pairOf(event.detail)}`
      : `${event.actor} accepted ${subject(event.detail) || "the result"} as it is`,
  question_asked: (event) => `Question: ${text(event.detail.question)}`,
  question_answered: (event) => `Answered by ${event.actor}: ${text(event.detail.answer)}`,
  question_dismissed: (event) =>
    `Question #${text(event.detail.questionId) || String(event.detail.questionId)} dismissed by ${event.actor}${because(event.detail)}`,
};

/** One-line text of a plan event for the timeline. */
export function describeEvent(event: PlanEvent): string {
  if (event.kind === "cancelled") {
    const reason = text(event.detail.reason) ? ` — ${text(event.detail.reason)}` : "";
    return `Cancelled by ${event.actor}: ${count(event.detail.cancelled)} pending withdrawn, ${count(event.detail.running)} left running${reason}`;
  }
  return SIMPLE[event.kind]?.(event) ?? `${event.kind} (${event.actor})`;
}

/** Whether an event was a supervisor or rules action (shown emphasized with its reason). */
export function isSupervisorAction(event: PlanEvent): boolean {
  return (
    event.actor.startsWith("supervisor") || event.actor === "rules" || event.actor === "conformance"
  );
}
