/**
 * Which tasks of a plan get a paired interface review. Two pull requests that
 * were not built on each other can each match a vague contract and still
 * disagree with each other, so when one opens or changes it is compared with
 * every other open one it forms a pair with.
 */

import type { PlanStore, PlanTask } from "../state/plans";
import type { InjectedTaskStore } from "../state/injected-tasks";
import { openPrUrl } from "./conformance-recheck";
import { INTERFACE_REVIEW_TRIGGER } from "./interface-check";

type Linked = Pick<PlanTask, "localId" | "dependsOn">;

/** Whether `from` depends on `to`, directly or through other tasks. */
function dependsOnPath(tasks: readonly Linked[], from: string, to: string): boolean {
  const byId = new Map(tasks.map((task) => [task.localId, task]));
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    for (const dependency of byId.get(stack.pop()!)?.dependsOn ?? []) {
      if (dependency === to) return true;
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      stack.push(dependency);
    }
  }
  return false;
}

/**
 * Two tasks form a pair when they are in different repos, or when neither
 * depends on the other (a dependent in the same repo is built on its
 * dependency's code).
 */
export function formsPair(
  tasks: readonly Linked[],
  a: Linked & Pick<PlanTask, "repo">,
  b: Linked & Pick<PlanTask, "repo">,
): boolean {
  if (a.localId === b.localId) return false;
  if (a.repo !== b.repo) return true;
  return !dependsOnPath(tasks, a.localId, b.localId) && !dependsOnPath(tasks, b.localId, a.localId);
}

/**
 * Queue a paired review of `localId`'s open pull request with each other open
 * pull request it forms a pair with. A pair has at most one pending trigger,
 * and a new request replaces it, so a push made while the pair is being
 * reviewed still gets its own review. A pair already reviewed at the same
 * commits is dropped when it runs.
 *
 * @returns The pairs queued, each in the plan's task order
 */
export function queueInterfaceReviews(
  { plans, queue, dbPath }: { plans: PlanStore; queue: InjectedTaskStore; dbPath: string },
  input: { planId: string; localId: string; now: number },
): Array<[string, string]> {
  const { planId, localId, now } = input;
  const tasks = plans.tasks(planId);
  const open = new Map<string, string>();
  for (const task of tasks) {
    const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
    const prUrl = row?.status === "done" ? openPrUrl(dbPath, row) : undefined;
    if (prUrl) open.set(task.localId, prUrl);
  }
  const changed = tasks.find((task) => task.localId === localId);
  const changedPr = open.get(localId);
  if (!changed || !changedPr) return [];
  const queued: Array<[string, string]> = [];
  for (const [index, other] of tasks.entries()) {
    const otherPr = open.get(other.localId);
    // Tasks that share one pull request have nothing to compare.
    if (!otherPr || otherPr === changedPr || !formsPair(tasks, changed, other)) continue;
    const pair: [string, string] =
      index < tasks.indexOf(changed)
        ? [other.localId, changed.localId]
        : [changed.localId, other.localId];
    plans.supervision().addTrigger(
      {
        planId,
        kind: INTERFACE_REVIEW_TRIGGER,
        detail: `Compare the interfaces of ${pair[0]} and ${pair[1]}`,
        pair,
        replace: true,
      },
      now,
    );
    queued.push(pair);
  }
  return queued;
}
