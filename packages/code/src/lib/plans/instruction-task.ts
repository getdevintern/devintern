/**
 * Which plan task an instruction to the supervisor is about. A question raised
 * because the supervisor did not act on the instruction is filed under that
 * task, so it closes when the task moves on.
 */

import type { InjectedTaskStore } from "../state/injected-tasks";
import type { PlanTask } from "../state/plans";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `text` names `token` as a whole, so `t-1` does not match in `t-12`. */
function namesToken(text: string, token: string): boolean {
  return new RegExp(`(?<![\\w-])${escapeRegExp(token)}(?![\\w-])`, "i").test(text);
}

/**
 * Wording that addresses the plan as a whole, where a named task is only an
 * example. A false match only leaves a question open until a person closes it.
 */
const PLAN_WIDE =
  /\b(?:every|each|all|any|other)\b[^.\n]*\btasks?\b|\b(?:whole|entire|this|the)\s+plan\b|\bplan[- ]wide\b|\beverywhere\b|\bincluding\b/i;

function namedQueueIds(text: string): Set<number> {
  const found = text.matchAll(/\b(?:task|queue(?:\s+id)?)\s*#?\s*(\d+)\b/gi);
  return new Set([...found].map((match) => Number(match[1])));
}

/**
 * The task key of the one plan task the instruction concerns, or undefined when
 * it is plan-wide: it is worded for the plan, or it does not name exactly one
 * task by key or queue id. The supervisor's reply is not consulted, since it
 * may mention a task in passing.
 */
export function instructionTaskKey(input: {
  message: string;
  tasks: readonly PlanTask[];
  queue: Pick<InjectedTaskStore, "getByTaskKey">;
}): string | undefined {
  const { message, tasks, queue } = input;
  if (PLAN_WIDE.test(message)) return undefined;
  const queueIds = namedQueueIds(message);
  const named: string[] = [];
  for (const { taskKey } of tasks) {
    if (!taskKey) continue;
    const id = queueIds.size > 0 ? queue.getByTaskKey(taskKey)?.id : undefined;
    if (namesToken(message, taskKey) || (id !== undefined && queueIds.has(id))) {
      named.push(taskKey);
    }
  }
  return named.length === 1 ? named[0] : undefined;
}
