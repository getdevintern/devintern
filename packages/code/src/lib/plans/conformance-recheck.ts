/**
 * Conformance re-reviews: a finished task passed review against what was true
 * then. When the supervisor amends the contract, or a task it added finishes,
 * the plan's other open pull requests are reviewed again. Only those two
 * events queue a re-review; a re-review's own verdict never does.
 */

import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import type { PlanRecheck } from "../state/plan-supervision";
import type { PlanStore } from "../state/plans";
import { readDelegatedTaskResult, readTaskImplementationReport } from "../workspace/task-result";
import { CONFORMANCE_REVIEW_TRIGGER } from "./conformance";
import type { RecheckBriefing } from "./conformance";

/** The stores a re-review is planned from. */
interface RecheckStores {
  plans: PlanStore;
  queue: InjectedTaskStore;
  dbPath: string;
}

/** The reason as the timeline records it. */
function recheckReason(recheck: PlanRecheck): string {
  return recheck.cause === "contract_amended"
    ? "contract amended"
    : `follow-up task ${recheck.followUp} finished`;
}

/** The task's pull request when the worker has not recorded it merged or closed. */
function openPrUrl(dbPath: string, row: InjectedTask): string | undefined {
  const { prUrl, prState } = readDelegatedTaskResult(dbPath, row);
  return (prState ?? "open") === "open" ? prUrl : undefined;
}

/** Whether this is a re-review of a pull request recorded merged or closed since it was queued. */
export function isStaleRecheck(
  recheck: RecheckBriefing | undefined,
  dbPath: string,
  row: InjectedTask,
): boolean {
  return recheck !== undefined && openPrUrl(dbPath, row) === undefined;
}

/**
 * Queue a conformance review for every finished task of the plan whose pull
 * request is still open.
 *
 * @param input - `skip` lists localIds to leave out
 * @returns The localIds queued
 */
export function queueRechecks(
  { plans, queue, dbPath }: RecheckStores,
  input: { planId: string; recheck: PlanRecheck; skip?: ReadonlySet<string>; now: number },
): string[] {
  const { planId, recheck, skip, now } = input;
  const queued: string[] = [];
  for (const task of plans.tasks(planId)) {
    if (!task.taskKey || skip?.has(task.localId)) continue;
    const row = queue.getByTaskKey(task.taskKey);
    if (row?.status !== "done") continue;
    const prUrl = openPrUrl(dbPath, row);
    if (!prUrl) continue;
    plans.supervision().addTrigger(
      {
        planId,
        kind: CONFORMANCE_REVIEW_TRIGGER,
        taskKey: task.taskKey,
        detail: `Review ${task.localId} again (${recheckReason(recheck)}): ${prUrl}`,
        recheck,
      },
      now,
    );
    queued.push(task.localId);
  }
  return queued;
}

/** What the reviewer is told about a queued re-review; undefined for a first review. */
export function briefRecheck(
  { plans, queue, dbPath }: RecheckStores,
  planId: string,
  recheck: PlanRecheck | undefined,
): RecheckBriefing | undefined {
  if (!recheck) return undefined;
  const reason = recheckReason(recheck);
  if (recheck.cause === "contract_amended") return { reason };
  const task = plans.tasks(planId).find((entry) => entry.localId === recheck.followUp);
  if (!task) return { reason };
  const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
  const report = row ? readTaskImplementationReport(dbPath, row) : undefined;
  return {
    reason,
    followUp: {
      localId: task.localId,
      title: task.title,
      brief: task.brief,
      ...(report ? { report } : {}),
    },
  };
}
