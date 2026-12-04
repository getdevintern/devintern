/**
 * `cancel_plan`: withdraw a plan's pending tasks, leave running ones alone,
 * and record what happened.
 */

import { InjectedTaskStore } from "../state/injected-tasks";
import { PlanStore } from "../state/plans";
import type { Plan } from "../state/plans";
import { workspaceDbPath } from "../workspace/paths";
import { publishPlanReport } from "./plan-report";

/** Result of {@link cancelPlan}. */
export type CancelPlanOutcome =
  | {
      ok: true;
      plan: Plan;
      /** Task keys withdrawn before the worker claimed them. */
      cancelled: string[];
      /** Task keys still running; they finish on their own (use `cancel_task` to stop one). */
      running: string[];
      /** True when the plan was already cancelled: nothing changed. */
      alreadyCancelled: boolean;
    }
  | { ok: false; code: "not_found" | "not_cancellable"; error: string };

/**
 * Cancel a draft or active plan.
 *
 * @param workspaceDir - Workspace home
 * @param planId - Plan to cancel
 * @param actor - Audit identity
 * @param reason - Why, recorded on the event and on each withdrawn task
 */
export function cancelPlan(
  workspaceDir: string,
  planId: string,
  actor: string,
  reason?: string,
): CancelPlanOutcome {
  const dbPath = workspaceDbPath(workspaceDir);
  const queue = new InjectedTaskStore(dbPath);
  try {
    const outcome = cancelInTransaction(queue, planId, actor, reason);
    // The plan ended: write its report (best-effort, it never fails the cancel).
    if (outcome.ok && !outcome.alreadyCancelled) {
      try {
        publishPlanReport(workspaceDir, planId);
      } catch {
        // The report is written on the next cancel attempt or stays absent.
      }
    }
    return outcome;
  } finally {
    queue.close();
  }
}

function cancelInTransaction(
  queue: InjectedTaskStore,
  planId: string,
  actor: string,
  reason: string | undefined,
): CancelPlanOutcome {
  return queue.immediateTransactionOn((db) => {
    const plans = PlanStore.attach(db);
    const plan = plans.get(planId);
    if (!plan)
      return {
        ok: false as const,
        code: "not_found" as const,
        error: `plan ${planId} not found`,
      };
    if (plan.status === "cancelled") {
      return { ok: true as const, plan, cancelled: [], running: [], alreadyCancelled: true };
    }
    if (plan.status === "completed") {
      return {
        ok: false as const,
        code: "not_cancellable" as const,
        error: `plan ${planId} is already completed`,
      };
    }
    const cancelled: string[] = [];
    const running: string[] = [];
    for (const task of plans.tasks(planId)) {
      if (!task.taskKey) continue;
      const outcome = queue.cancel(task.taskKey, {
        actor: actor.startsWith("dashboard") ? "dashboard" : "cli",
        ...(reason ? { reason } : {}),
      });
      if (outcome.outcome === "cancelled") cancelled.push(task.taskKey);
      else if (outcome.outcome === "already_started") {
        if (queue.getByTaskKey(task.taskKey)?.status === "running") running.push(task.taskKey);
      }
    }
    plans.transition(planId, ["draft", "active"], "cancelled");
    plans.appendEvent(planId, "cancelled", actor, {
      cancelled,
      running,
      ...(reason ? { reason } : {}),
    });
    return {
      ok: true as const,
      plan: plans.get(planId)!,
      cancelled,
      running,
      alreadyCancelled: false,
    };
  });
}
