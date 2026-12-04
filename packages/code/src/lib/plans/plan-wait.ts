/**
 * Waiting on a plan: returns when it ends, when a question is waiting for an
 * answer, or when the timeout passes. A terminal agent attached to a plan
 * loops on this (`wait_for_plan`) and relays the questions to its user.
 */

import { PlanStore } from "../state/plans";
import type { PlanStatus } from "../state/plans";
import type { PlanQuestion } from "../state/plan-supervision";
import { workspaceDbPath } from "../workspace/paths";
import { publishPlanReport } from "./plan-report";

/** Why a wait returned. */
export type PlanWaitReason = "completed" | "cancelled" | "question" | "timeout";

/** Result of {@link waitForPlan}. */
export type PlanWaitOutcome =
  | { kind: "unknown" }
  | { kind: "draft" }
  | {
      kind: "done";
      reason: PlanWaitReason;
      status: PlanStatus;
      /** Questions still open (those after `afterQuestionId` when given). */
      questions: PlanQuestion[];
    };

/** Options of {@link waitForPlan}. */
export interface PlanWaitOptions {
  timeoutSeconds: number;
  /** Only a question with a greater id counts as new (a relayed one is not reported again). */
  afterQuestionId?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_POLL_MS = 1_000;

interface Snapshot {
  status: PlanStatus;
  open: PlanQuestion[];
}

function snapshot(dbPath: string, planId: string, afterQuestionId: number): Snapshot | null {
  const plans = new PlanStore(dbPath, { readonly: true });
  try {
    const plan = plans.get(planId);
    if (!plan) return null;
    const open = plans
      .supervision()
      .questions(planId, "open")
      .filter((question) => question.id > afterQuestionId);
    return { status: plan.status, open };
  } finally {
    plans.close();
  }
}

/**
 * Wait for a plan to end, a question to open, or the timeout.
 *
 * @param workspaceDir - Workspace home
 * @param planId - The plan to watch
 * @param options - Timeout, polling and which questions count as new
 */
export async function waitForPlan(
  workspaceDir: string,
  planId: string,
  options: PlanWaitOptions,
): Promise<PlanWaitOutcome> {
  const dbPath = workspaceDbPath(workspaceDir);
  const after = options.afterQuestionId ?? 0;
  const deadline = Date.now() + options.timeoutSeconds * 1_000;
  const interval = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  for (;;) {
    const current = snapshot(dbPath, planId, after);
    if (!current) return { kind: "unknown" };
    if (current.status === "draft") return { kind: "draft" };
    const done = (reason: PlanWaitReason): PlanWaitOutcome => ({
      kind: "done",
      reason,
      status: current.status,
      questions: current.open,
    });
    if (current.open.length > 0) return done("question");
    if (current.status === "completed" || current.status === "cancelled") {
      // The supervisor writes the report after it completes the plan; publish
      // it here (idempotent) so a poll in that window still returns it.
      publishPlanReport(workspaceDir, planId);
      return done(current.status);
    }
    const left = deadline - Date.now();
    if (left <= 0 || options.signal?.aborted) return done("timeout");
    // One poll interval at most, so an abort is noticed within it.
    await Bun.sleep(Math.min(interval, left));
  }
}
