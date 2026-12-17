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

/** A local id that is an ordinary word (`api`, `docs`) only counts when it is quoted as code. */
function namesLocalId(text: string, localId: string): boolean {
  if (/[\d_-]/.test(localId)) return namesToken(text, localId);
  return new RegExp(`[\`"']${escapeRegExp(localId)}[\`"']`, "i").test(text);
}

function namedQueueIds(text: string): Set<number> {
  const found = text.matchAll(/\b(?:task|queue(?:\s+id)?)\s*#?\s*(\d+)\b/gi);
  return new Set([...found].map((match) => Number(match[1])));
}

/**
 * The task key of the one plan task the instruction concerns, or undefined when
 * it is plan-wide. A task key or queue id named in the message decides (naming
 * several means plan-wide); otherwise the single task the supervisor's reply
 * mentions.
 *
 * @param input - `reply` is the turn's closing text, empty when it cannot be
 *   attributed to this instruction
 */
export function instructionTaskKey(input: {
  message: string;
  reply: string;
  tasks: readonly PlanTask[];
  queue: Pick<InjectedTaskStore, "getByTaskKey">;
}): string | undefined {
  const { message, reply, tasks, queue } = input;
  const queueIds = namedQueueIds(message);
  const named: string[] = [];
  for (const { taskKey } of tasks) {
    if (!taskKey) continue;
    const id = queueIds.size > 0 ? queue.getByTaskKey(taskKey)?.id : undefined;
    if (namesToken(message, taskKey) || (id !== undefined && queueIds.has(id))) {
      named.push(taskKey);
    }
  }
  if (named.length > 0) return named.length === 1 ? named[0] : undefined;
  const mentioned = tasks.filter(
    (task) =>
      task.taskKey && (namesToken(reply, task.taskKey) || namesLocalId(reply, task.localId)),
  );
  return mentioned.length === 1 ? mentioned[0]!.taskKey : undefined;
}
