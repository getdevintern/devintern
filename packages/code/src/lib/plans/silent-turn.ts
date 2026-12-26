/**
 * The guard against a supervisor turn that did nothing: what it was called for
 * becomes a question for a person, so a failure or an instruction is never
 * dropped silently.
 */

import type { PlanInstruction, PlanQuestion, PlanTrigger } from "../state/plan-supervision";
import type { Plan } from "../state/plans";
import { CONFORMANCE_GAPS_TRIGGER } from "./conformance";
import { instructionTaskKey } from "./instruction-task";
import { INTERFACE_MISMATCH_TRIGGER, pairKey } from "./interface-check";
import { RULES_ACTOR } from "./plan-event-rules";
import type { PassContext } from "./plan-event-rules";
import { partialKey } from "./supervisor-toolbox";
import type { SupervisorToolbox } from "./supervisor-toolbox";

/** Turn-failure kinds the supervisor is called for and must never leave unanswered. */
const ACTIONABLE = new Set([
  "failure",
  "blocked",
  "partial",
  "verify_rejected",
  "escalated",
  CONFORMANCE_GAPS_TRIGGER,
  INTERFACE_MISMATCH_TRIGGER,
]);

/** What makes a question about an interface mismatch one a person can accept. */
export function mismatchAcceptance({ kind, pair }: PlanTrigger) {
  return kind === INTERFACE_MISMATCH_TRIGGER && pair ? { acceptance: {}, pair } : {};
}

/** A question the guard raises. */
interface SilentTurnQuestion {
  question: string;
  taskKey?: string;
  askedBy: string;
  acceptance?: PlanQuestion["acceptance"];
  pair?: [string, string];
  instruction?: boolean;
}

/** Ask about the instructions and failures a finished turn left untouched. */
export function guardSilentTurn(
  context: PassContext,
  plan: Plan,
  turn: {
    work: { triggers: readonly PlanTrigger[]; instructions: readonly PlanInstruction[] };
    toolbox: SupervisorToolbox;
    summary: string;
    ask: (question: SilentTurnQuestion) => void;
  },
): void {
  const { toolbox, summary, ask } = turn;
  if (toolbox.applied + toolbox.asked + toolbox.refused > 0) return;
  const { triggers, instructions } = turn.work;
  const { accepted } = toolbox;
  const quoted = summary ? ` ("${summary}")` : "";
  // Accepting answers an instruction and what was accepted, nothing else.
  for (const instruction of accepted.size > 0 ? [] : instructions) {
    const taskKey = instructionTaskKey({
      message: instruction.message,
      tasks: context.plans.tasks(plan.id),
      queue: context.queue,
    });
    ask({
      question:
        `The supervisor did not act on ${instruction.actor}'s instruction${quoted}.\n` +
        `Instruction: ${instruction.message}\nWhat should happen?`,
      ...(taskKey ? { taskKey } : {}),
      instruction: true,
      acceptance: {},
      askedBy: RULES_ACTOR,
    });
  }
  for (const trigger of triggers) {
    if (!ACTIONABLE.has(trigger.kind)) continue;
    const gapsAccepted =
      trigger.kind === CONFORMANCE_GAPS_TRIGGER && accepted.has(trigger.taskKey ?? "");
    const mismatchAccepted =
      trigger.kind === INTERFACE_MISMATCH_TRIGGER &&
      trigger.pair !== undefined &&
      accepted.has(pairKey(trigger.pair));
    const partialAccepted =
      trigger.kind === "partial" && accepted.has(partialKey(trigger.taskKey ?? ""));
    if (gapsAccepted || mismatchAccepted || partialAccepted) continue;
    ask({
      question:
        `The supervisor looked at this and changed nothing${quoted}. ` +
        `${trigger.detail}\nWhat should happen?`,
      ...(trigger.taskKey ? { taskKey: trigger.taskKey } : {}),
      acceptance: {},
      ...mismatchAcceptance(trigger),
      askedBy: RULES_ACTOR,
    });
  }
}
