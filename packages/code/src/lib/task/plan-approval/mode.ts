/**
 * When a tracker ticket needs an approved plan before it is implemented: the
 * `plan_approval` setting, its hand-over to the task process, and the label.
 */

import type { TaskPrediction } from "../../agent/task-prediction";

export const PLAN_APPROVAL_MODES = ["off", "large", "always"] as const;

export type PlanApprovalMode = (typeof PLAN_APPROVAL_MODES)[number];

/**
 * The mode a worker passes to a task process. Unset for every run the feature
 * does not cover (ad-hoc tasks, error monitors, automations, manual runs), so
 * the label has no effect there either.
 */
export const PLAN_APPROVAL_ENV = "DEVINTERN_PLAN_APPROVAL";

/** Asks for a plan on one ticket, whatever the setting says. */
export const PLAN_LABEL = "devintern-plan";

export function isPlanApprovalMode(value: unknown): value is PlanApprovalMode {
  return PLAN_APPROVAL_MODES.some((mode) => mode === value);
}

/** The mode of this run, or undefined when plan approval does not cover it. */
export function planApprovalModeFromEnv(
  env: Record<string, string | undefined> = process.env,
): PlanApprovalMode | undefined {
  const raw = env[PLAN_APPROVAL_ENV];
  return isPlanApprovalMode(raw) ? raw : undefined;
}

export function hasPlanLabel(labels: readonly string[]): boolean {
  return labels.some((label) => label.trim().toLowerCase() === PLAN_LABEL);
}

/**
 * Whether the ticket needs an approved plan.
 *
 * @param input.prediction - This task's prediction; without one, `large` asks for nothing
 * @param input.planned - A plan was already posted for the ticket. `large` then
 *   keeps asking, so an edit that makes the task look smaller cannot skip the
 *   approval a person was asked for.
 */
export function needsPlan(input: {
  mode: PlanApprovalMode;
  labels: readonly string[];
  prediction: TaskPrediction | undefined;
  planned: boolean;
}): boolean {
  if (input.mode === "always" || hasPlanLabel(input.labels)) return true;
  return input.mode === "large" && (input.planned || input.prediction?.size === "large");
}
