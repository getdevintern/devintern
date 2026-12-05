/**
 * Closing out the instructions a supervisor turn handled: each is marked
 * handled with the supervisor's reply, and a `instruction_reply` event puts
 * that reply on the plan's timeline (and in `get_plan`).
 */

import type { PlanInstruction } from "../state/plan-supervision";
import type { PlanStore } from "../state/plans";

/** How a turn went, as far as the reply needs. */
export interface InstructionReplyOptions {
  now: number;
  /** An extra timeline event to record with the same reason (a cap, for example). */
  event?: string;
  /** What the turn changed, asked and refused. */
  counts?: { applied: number; asked: number; refused: number };
}

/** Longest reply stored. */
const MAX_REPLY_CHARS = 500;

/** The reply to show when the supervisor wrote nothing but acted. */
export function replyText(summary: string, counts: InstructionReplyOptions["counts"]): string {
  if (summary) return summary;
  if (!counts) return "";
  const parts = [
    counts.applied > 0 ? `${counts.applied} change(s) made` : "",
    counts.asked > 0 ? `${counts.asked} question(s) asked` : "",
    counts.refused > 0 ? `${counts.refused} action(s) it may not do alone` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "The supervisor changed nothing.";
}

/** Mark `instructions` handled with `reply` and record it on the timeline. */
export function settleInstructions(
  plans: PlanStore,
  planId: string,
  instructions: readonly PlanInstruction[],
  reply: string,
  options: InstructionReplyOptions,
): void {
  if (instructions.length === 0) return;
  const text = reply.length > MAX_REPLY_CHARS ? `${reply.slice(0, MAX_REPLY_CHARS - 1)}…` : reply;
  const ids = instructions.map((instruction) => instruction.id);
  plans.supervision().settleInstructions(ids, text, options.now);
  plans.appendEvent(
    planId,
    "instruction_reply",
    "supervisor",
    { instructionIds: ids, reason: text, ...options.counts },
    options.now,
  );
  if (options.event) {
    plans.appendEvent(planId, options.event, "rules", { reason: text }, options.now);
  }
}
