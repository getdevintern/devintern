/**
 * What the plan supervisor is doing right now, derived on the server so the
 * dashboard and `get_plan` show the same answer: idle, running a turn,
 * waiting for a person's answer, paused, or waiting out a usage limit.
 */

import type { PlanInstruction, PlanTrigger } from "../state/plan-supervision";
import type { PlanStore, PlanTask } from "../state/plans";

/** The supervisor's state on one plan. */
export type SupervisorState =
  | "idle"
  | "running"
  | "waiting_for_answer"
  | "paused"
  | "usage_limited"
  /** The plan is not active (draft, completed, cancelled): nothing supervises it. */
  | "inactive";

/** The state with what it needs to be shown. */
export interface SupervisorStatus {
  state: SupervisorState;
  /** The state in words: the task or trigger a running turn is on, the limit's end. */
  detail?: string;
  /** Epoch ms a running turn started. */
  since?: number;
  /** Epoch ms a usage limit ends. */
  until?: number;
}

/** A turn that has run this long without ending is a leftover of a dead worker. */
const STALE_TURN_MS = 2 * 60 * 60 * 1000;

/** Short text of what a turn is about, stored while it runs. */
export function describeTurn(input: {
  triggers: readonly PlanTrigger[];
  instructions: readonly PlanInstruction[];
  tasks: readonly PlanTask[];
}): string {
  const parts = input.triggers.map((trigger) => {
    const task = input.tasks.find((entry) => entry.taskKey === trigger.taskKey);
    return task ? `${task.localId} (${trigger.kind})` : trigger.kind;
  });
  if (input.instructions.length > 0) {
    const actors = [...new Set(input.instructions.map((entry) => entry.actor))];
    parts.push(`instruction from ${actors.join(", ")}`);
  }
  return parts.length > 0 ? parts.join(", ") : "a supervisor turn";
}

/** The supervisor's state on an active plan; `inactive` for any other. */
export function readSupervisorStatus(
  plans: PlanStore,
  planId: string,
  now: number,
): SupervisorStatus {
  const plan = plans.get(planId);
  if (plan?.status !== "active") return { state: "inactive" };
  const supervision = plans.supervision();
  if (supervision.state(planId).paused) return { state: "paused" };
  const turn = supervision.turnRunning(planId);
  if (turn && now - turn.startedAt < STALE_TURN_MS) {
    return { state: "running", detail: turn.label, since: turn.startedAt };
  }
  const owed =
    supervision.pendingTriggers(planId).length + supervision.pendingInstructions(planId).length;
  if (owed > 0) {
    const waiting = plans.eventsOfKind(planId, "supervisor_waiting").at(-1);
    const until = waiting?.detail.until;
    if (typeof until === "number" && until > now) {
      return { state: "usage_limited", until, detail: String(waiting?.detail.reason ?? "") };
    }
  }
  if (supervision.questions(planId, "open").length > 0) return { state: "waiting_for_answer" };
  return { state: "idle" };
}
