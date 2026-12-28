/** Runs the reviews a plan has asked for, one after the other. */

import { InjectedTaskStore } from "../state/injected-tasks";
import type { PlanTrigger } from "../state/plan-supervision";
import { PlanStore } from "../state/plans";
import { workspaceDbPath } from "../workspace/paths";
import { CONFORMANCE_REVIEW_TRIGGER } from "./conformance";
import { reviewConformance } from "./conformance-review";
import { INTERFACE_REVIEW_TRIGGER } from "./interface-check";
import { reviewInterfaces } from "./interface-review";
import type { ReviewEnd, ReviewRun, ReviewStores } from "./review-turn";

/** Triggers that ask for a review rather than a supervisor turn. */
const REVIEWS: ReadonlySet<string> = new Set([
  CONFORMANCE_REVIEW_TRIGGER,
  INTERFACE_REVIEW_TRIGGER,
]);

/**
 * A plan's pending triggers: the reviews, and the rest (which ask for a
 * supervisor turn). Reviews queued before they were turned off are dropped.
 */
export function pendingPlanWork(
  plans: PlanStore,
  planId: string,
  { reviewsEnabled, now }: { reviewsEnabled: boolean; now: number },
): { reviews: PlanTrigger[]; triggers: PlanTrigger[] } {
  const supervision = plans.supervision();
  const pending = supervision.pendingTriggers(planId);
  const reviews = pending.filter((trigger) => REVIEWS.has(trigger.kind));
  const triggers = pending.filter((trigger) => !REVIEWS.has(trigger.kind));
  if (reviewsEnabled) return { reviews, triggers };
  supervision.markTriggersHandled(
    reviews.map((trigger) => trigger.id),
    now,
  );
  return { reviews: [], triggers };
}

/** A review that throws is logged and counts as finished: it must not repeat forever. */
async function reviewSafely(
  run: ReviewRun,
  stores: ReviewStores,
  trigger: PlanTrigger,
): Promise<ReviewEnd> {
  try {
    return trigger.kind === INTERFACE_REVIEW_TRIGGER
      ? await reviewInterfaces(run, stores, trigger)
      : await reviewConformance(run, stores, trigger);
  } catch (error) {
    run.log(
      `⚠️  [plans] ${run.plan.id}: review failed (${trigger.detail}): ${(error as Error).message}`,
    );
    return "done";
  }
}

function noteWaiting(run: ReviewRun, plans: PlanStore): void {
  plans.appendEvent(
    run.plan.id,
    "supervisor_waiting",
    "supervisor",
    {
      reason: "the harness hit its usage limit during a review; it will run again after the window",
    },
    run.now(),
  );
}

/**
 * Run the reviews the triggers ask for and mark each trigger handled once its
 * verdict (or the reason there is none) is on the plan. A usage limit or a
 * worker shutdown stops the batch and leaves the unfinished triggers pending.
 */
export async function runPlanReviews(run: ReviewRun): Promise<void> {
  const dbPath = workspaceDbPath(run.workspaceDir);
  const plans = new PlanStore(dbPath);
  const queue = new InjectedTaskStore(dbPath);
  try {
    for (const trigger of run.triggers) {
      // One at a time: a review not started yet still covers an identical request.
      plans.supervision().claimTriggers([trigger.id], run.now());
      if ((await reviewSafely(run, { plans, queue, dbPath }, trigger)) === "stop") {
        if (!run.signal.aborted) noteWaiting(run, plans);
        return;
      }
      plans.supervision().markTriggersHandled([trigger.id], run.now());
    }
  } finally {
    plans.close();
    queue.close();
  }
}
