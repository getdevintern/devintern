/**
 * Which supervisor turns count against the turn caps. The caps guard against a
 * runaway autonomous loop, so a turn a person started (their answers and
 * instructions, nothing else) is free of them.
 */

import type { PlanTrigger } from "../state/plan-supervision";
import type { PlanEvent } from "../state/plans";

/** Whether a trigger is a person's doing (instructions are not triggers: they always are). */
export function isPersonTrigger(trigger: Pick<PlanTrigger, "kind">): boolean {
  return trigger.kind === "answer";
}

/** Whether a `supervisor_turn` event counts; events from before `charged` was recorded do. */
export function isChargedTurn(event: Pick<PlanEvent, "detail">): boolean {
  return event.detail.charged !== false;
}
