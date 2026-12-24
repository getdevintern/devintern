/** `propose_plan`: validate a plan against the workspace and store it as a draft. */

import { workspaceDbPath } from "../workspace/paths";
import { PlanStore } from "../state/plans";
import type { Plan, PlanTask } from "../state/plans";
import { loadPlanPolicy } from "./plan-policy";
import { ProposePlanInput } from "./plan-input";
import { validatePlan } from "./plan-validation";
import type { PlanThreadChoice } from "../state/plan-thread-reports";

/** Result of {@link proposePlan}. */
export type ProposePlanOutcome =
  | { ok: true; plan: Plan; tasks: PlanTask[]; warnings: string[] }
  | { ok: false; errors: string[] };

/**
 * Store a proposed plan as `draft`.
 *
 * @param workspaceDir - Workspace home (repos and dependency policy come from its config)
 * @param raw - The agent's input, parsed here
 * @param createdBy - Audit identity recorded on the plan
 * @param thread - Host thread the plan reports back to, or the proposer's opt-out
 */
export function proposePlan(
  workspaceDir: string,
  raw: unknown,
  createdBy: string,
  thread?: PlanThreadChoice,
): ProposePlanOutcome {
  const parsed = ProposePlanInput.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "input"}: ${issue.message}`,
      ),
    };
  }
  let policy;
  try {
    policy = loadPlanPolicy(workspaceDir);
  } catch (error) {
    return { ok: false, errors: [`Could not read workspace.toml: ${(error as Error).message}`] };
  }
  const checked = validatePlan(parsed.data, policy);
  if (!checked.ok) return checked;
  const store = new PlanStore(workspaceDbPath(workspaceDir));
  try {
    const plan = store.create({
      title: parsed.data.title.trim(),
      goal: parsed.data.goal.trim(),
      contract: parsed.data.contract.trim(),
      createdBy,
      tasks: checked.plan.tasks,
      warnings: checked.plan.warnings,
      ...(thread ? { thread } : {}),
    });
    return { ok: true, plan, tasks: store.tasks(plan.id), warnings: checked.plan.warnings };
  } finally {
    store.close();
  }
}
