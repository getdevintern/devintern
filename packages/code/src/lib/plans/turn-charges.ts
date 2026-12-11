/**
 * Which supervisor turns count against the turn caps. The caps guard against a
 * runaway autonomous loop, so a turn a person started (their answers and
 * instructions, nothing else) is free of them. Likewise, a task added in a turn
 * for instructions alone does not count against the added-task cap.
 */

import type { PlanTrigger } from "../state/plan-supervision";
import type { PlanEvent } from "../state/plans";
import { effectiveMaxAddedTasks } from "../workspace/config-orchestrator";
import type { OrchestratorSettings } from "../workspace/config-types";

/** Whether a trigger is a person's doing (instructions are not triggers: they always are). */
export function isPersonTrigger(trigger: Pick<PlanTrigger, "kind">): boolean {
  return trigger.kind === "answer";
}

/** Whether a `supervisor_turn` event counts; events from before `charged` was recorded do. */
export function isChargedTurn(event: Pick<PlanEvent, "detail">): boolean {
  return event.detail.charged !== false;
}

/**
 * Tasks the supervisor added on its own, against the cap in force. Events from
 * before `personRequested` was recorded count.
 *
 * @param additions - The plan's `supervisor_add_task` events
 * @param taskCount - Tasks of the plan, including the added ones
 */
export function addedTaskUsage(
  settings: Pick<OrchestratorSettings, "maxAddedTasks">,
  additions: ReadonlyArray<Pick<PlanEvent, "detail">>,
  taskCount: number,
): { added: number; max: number } {
  return {
    added: additions.filter((event) => event.detail.personRequested !== true).length,
    max: effectiveMaxAddedTasks(settings, taskCount - additions.length),
  };
}
