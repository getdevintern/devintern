/**
 * The checklist a Linear agent session shows for a delegated run. Linear
 * replaces a plan as a whole, so the last one written is kept with the session.
 */

import type { LinearAgentPlanStep } from "@devintern/task-trackers";

import type { AgentSessionStore } from "../state/agent-sessions";
import type { AgentSessionApi } from "../trackers/linear/agent-session";

const STEPS = {
  check: "Check the issue is ready",
  implement: "Implement",
  pullRequest: "Open pull request",
};

export type PlanPhase = keyof typeof STEPS;

/** The plan while `phase` is under way: earlier steps done, later ones waiting. */
export function planAt(phase: PlanPhase): LinearAgentPlanStep[] {
  const current = Object.keys(STEPS).indexOf(phase);
  return Object.values(STEPS).map((content, index) => ({
    content,
    status: index < current ? "completed" : index === current ? "inProgress" : "pending",
  }));
}

/** The step under way did not finish; the ones after it stay pending. */
function canceledPlan(plan: LinearAgentPlanStep[]): LinearAgentPlanStep[] {
  return plan.map((step) =>
    step.status === "inProgress" ? { ...step, status: "canceled" } : step,
  );
}

/** The plan of a run that ended, with or without a pull request. */
export function finishedPlan(
  plan: LinearAgentPlanStep[],
  succeeded: boolean,
  hasPullRequest: boolean,
): LinearAgentPlanStep[] {
  const opening = plan.some(
    (step) => step.content === STEPS.pullRequest && step.status === "inProgress",
  );
  // A run can open its pull request and still end short of its goal.
  if (!succeeded && !(hasPullRequest && opening)) return canceledPlan(plan);
  return plan.map((step) => ({
    ...step,
    status: step.content === STEPS.pullRequest && !hasPullRequest ? "canceled" : "completed",
  }));
}

export async function writeSessionPlan(
  store: AgentSessionStore,
  api: AgentSessionApi,
  sessionId: string,
  plan: LinearAgentPlanStep[],
): Promise<void> {
  store.setPlan(sessionId, plan);
  await api.setPlan(sessionId, plan);
}

/** Cancel the step under way, for a session that ends without its run saying so. */
export async function cancelSessionPlan(
  store: AgentSessionStore,
  api: AgentSessionApi,
  sessionId: string,
): Promise<void> {
  const plan = store.get(sessionId)?.plan;
  if (!plan?.some((step) => step.status === "inProgress")) return;
  await writeSessionPlan(store, api, sessionId, canceledPlan(plan));
}
