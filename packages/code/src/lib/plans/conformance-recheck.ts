/**
 * Conformance re-reviews: a finished task passed review against what was true
 * then. When the supervisor amends the contract, or a task it added finishes,
 * the plan's other open pull requests are reviewed again. Only those two
 * events queue a re-review; a re-review's own verdict never does.
 */

import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import type { PlanRecheck } from "../state/plan-supervision";
import type { PlanEvent, PlanStore, PlanTask } from "../state/plans";
import { readDelegatedTaskResult, readTaskImplementationReport } from "../workspace/task-result";
import {
  CONFORMANCE_REVIEW_TRIGGER,
  CONFORMANCE_VERDICT_EVENT,
  parseStoredVerdict,
} from "./conformance";
import type { AcceptedGap, FollowUpBriefing, RecheckBriefing } from "./conformance";
import { ACCEPT_VERDICT_EVENT } from "./plain-acceptance";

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
export function openPrUrl(dbPath: string, row: InjectedTask): string | undefined {
  const { prUrl, prState } = readDelegatedTaskResult(dbPath, row);
  return (prState ?? "open") === "open" ? prUrl : undefined;
}

/** The task's pull request unless the worker recorded it closed unmerged. */
export function unclosedPrUrl(dbPath: string, row: InjectedTask): string | undefined {
  const { prUrl, prState } = readDelegatedTaskResult(dbPath, row);
  return prState === "closed" ? undefined : prUrl;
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

/** localIds a `supervisor_add_task` event says its task fixes. */
export function fixedByAddition(event: PlanEvent): string[] {
  const { fixes } = event.detail;
  return Array.isArray(fixes) ? fixes.filter((id): id is string => typeof id === "string") : [];
}

function followUpBriefing({ queue, dbPath }: RecheckStores, task: PlanTask): FollowUpBriefing {
  const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
  const report = row ? readTaskImplementationReport(dbPath, row) : undefined;
  return {
    localId: task.localId,
    title: task.title,
    brief: task.brief,
    ...(report ? { report } : {}),
  };
}

/** Whether the task finished with a pull request that was not closed unmerged. */
function delivered({ queue, dbPath }: RecheckStores, task: PlanTask): boolean {
  const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
  return row?.status === "done" && unclosedPrUrl(dbPath, row) !== undefined;
}

/** Delivered follow-ups that fixed `localId`, or fixed one of its fixes. */
export function deliveredFixes(
  stores: RecheckStores,
  planId: string,
  localId: string,
): FollowUpBriefing[] {
  const tasks = stores.plans.tasks(planId);
  const chain = new Set([localId]);
  const found: FollowUpBriefing[] = [];
  // Oldest first, and a fix is always added after what it fixes: one pass follows the chain.
  for (const event of stores.plans.eventsOfKind(planId, "supervisor_add_task")) {
    if (!fixedByAddition(event).some((id) => chain.has(id))) continue;
    const task = tasks.find((entry) => entry.taskKey === event.detail.taskKey);
    if (!task) continue;
    chain.add(task.localId);
    if (delivered(stores, task)) found.push(followUpBriefing(stores, task));
  }
  return found;
}

/**
 * The unmet requirements the supervisor or a person accepted for a task: those
 * of the verdict that stood when each acceptance was recorded.
 */
function acceptedGaps(plans: PlanStore, planId: string, taskKey: string): AcceptedGap[] {
  const ofTask = (kind: string) =>
    plans.eventsOfKind(planId, kind).filter((event) => event.detail.taskKey === taskKey);
  const verdicts = ofTask(CONFORMANCE_VERDICT_EVENT);
  const acceptances = [...ofTask("supervisor_accept_verdict"), ...ofTask(ACCEPT_VERDICT_EVENT)];
  const accepted = new Map<string, string>();
  for (const acceptance of acceptances.sort((a, b) => a.id - b.id)) {
    const standing = verdicts.filter((event) => event.id < acceptance.id).at(-1);
    const { reason } = acceptance.detail;
    for (const item of (standing && parseStoredVerdict(standing)?.items) || []) {
      if (item.status === "met") continue;
      accepted.set(
        item.requirement,
        typeof reason === "string" ? reason : `by ${acceptance.actor}`,
      );
    }
  }
  return [...accepted].map(([requirement, reason]) => ({ requirement, reason }));
}

/** What the reviewer is told about a queued re-review of `task`; undefined for a first review. */
export function briefRecheck(
  stores: RecheckStores,
  planId: string,
  task: PlanTask,
  recheck: PlanRecheck | undefined,
): RecheckBriefing | undefined {
  if (!recheck) return undefined;
  const followUp =
    recheck.cause === "follow_up_finished"
      ? stores.plans.tasks(planId).find((entry) => entry.localId === recheck.followUp)
      : undefined;
  const fixes = deliveredFixes(stores, planId, task.localId);
  const accepted = task.taskKey ? acceptedGaps(stores.plans, planId, task.taskKey) : [];
  return {
    reason: recheckReason(recheck),
    ...(followUp ? { followUp: followUpBriefing(stores, followUp) } : {}),
    ...(fixes.length > 0 ? { fixes } : {}),
    ...(accepted.length > 0 ? { accepted } : {}),
  };
}
