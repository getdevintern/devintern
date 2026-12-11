/**
 * Validation of a proposed plan against the workspace: repos exist,
 * dependencies name plan tasks and form no cycle, and every brief fits the
 * `worker add` limit once the contract is appended. Errors block the
 * proposal; warnings (see `plan-warnings.ts`) do not.
 */

import type { AgentSelection } from "../agent/selection";
import { MAX_INJECTED_BODY_CHARS } from "../workspace/injected-enqueue";
import { parseAgentEdit } from "../workspace/task-update";
import type { NewPlanTask } from "../state/plans";
import { composeTaskBody } from "./plan-brief";
import { toNewPlanTask } from "./plan-input";
import type { ProposePlanInput } from "./plan-input";
import type { PlanPolicy } from "./plan-policy";
import { clarityWarnings, fileOverlapWarnings, interfaceWarnings } from "./plan-warnings";

/** A plan that passed validation. */
export interface ValidPlan {
  tasks: NewPlanTask[];
  warnings: string[];
}

/** The first dependency cycle among tasks (local ids, closed), or undefined. */
export function findPlanCycle(tasks: readonly NewPlanTask[]): string[] | undefined {
  const deps = new Map(tasks.map((task) => [task.localId, task.dependsOn]));
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (id: string): string[] | undefined => {
    if (state.get(id) === "done") return undefined;
    if (state.get(id) === "visiting") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "visiting");
    path.push(id);
    for (const dep of deps.get(id) ?? []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(id, "done");
    return undefined;
  };
  for (const task of tasks) {
    const cycle = visit(task.localId);
    if (cycle) return cycle;
  }
  return undefined;
}

/** Tasks ordered so each follows the tasks it depends on (assumes no cycle). */
export function dependencyOrder(tasks: readonly NewPlanTask[]): NewPlanTask[] {
  const byId = new Map(tasks.map((task) => [task.localId, task]));
  const ordered: NewPlanTask[] = [];
  const placed = new Set<string>();
  const place = (task: NewPlanTask) => {
    if (placed.has(task.localId)) return;
    placed.add(task.localId);
    for (const dep of task.dependsOn) {
      const next = byId.get(dep);
      if (next) place(next);
    }
    ordered.push(task);
  };
  tasks.forEach(place);
  return ordered;
}

/** `harness`/`model`/`effort` of a task as a validated selection, or its error. */
export function planTaskAgent(task: NewPlanTask): AgentSelection | { error: string } | undefined {
  const errors: string[] = [];
  const agent = parseAgentEdit(
    { harness: task.harness, model: task.model, effort: task.effort },
    (message) => errors.push(message),
  );
  if (agent === false) return { error: errors[0] ?? "invalid agent fields" };
  return agent && Object.keys(agent).length > 0 ? agent : undefined;
}

/** Errors for repo, dependency, agent, and size problems of already-shaped tasks. */
function taskErrors(
  title: string,
  contract: string,
  tasks: readonly NewPlanTask[],
  policy: PlanPolicy,
): string[] {
  const errors: string[] = [];
  const ids = new Set(tasks.map((task) => task.localId));
  const repos = new Set(policy.repos);
  const repoOf = new Map(tasks.map((task) => [task.localId, task.repo]));
  for (const task of tasks) {
    if (!repos.has(task.repo)) {
      errors.push(
        `Task "${task.localId}": repo "${task.repo}" is not registered. ` +
          `Registered repos: ${policy.repos.join(", ") || "(none)"}.`,
      );
    }
    for (const dep of task.dependsOn) {
      if (dep === task.localId) errors.push(`Task "${task.localId}" depends on itself.`);
      else if (!ids.has(dep)) {
        errors.push(`Task "${task.localId}": dependsOn "${dep}" is not a task in this plan.`);
      }
    }
    if (task.dependsOn.length > 0 && policy.dependenciesUnsupported) {
      errors.push(
        `Task "${task.localId}" cannot depend on other tasks: ${policy.dependenciesUnsupported}`,
      );
    }
    for (const dep of task.dependsOn) {
      const depRepo = repoOf.get(dep);
      const reason = depRepo && depRepo !== task.repo ? policy.mergeUnobservable.get(depRepo) : "";
      if (reason) {
        errors.push(
          `Task "${task.localId}" cannot depend on "${dep}" (repo ${depRepo}): a task in another ` +
            `repo waits for its PR to merge, and ${reason}.`,
        );
      }
    }
    const agent = planTaskAgent(task);
    if (agent && "error" in agent) errors.push(`Task "${task.localId}": ${agent.error}`);
    const size = composeTaskBody(title, task.brief, contract).length;
    if (size > MAX_INJECTED_BODY_CHARS) {
      errors.push(
        `Task "${task.localId}": the brief is ${size} characters with the contract appended, ` +
          `over the ${MAX_INJECTED_BODY_CHARS} limit. Shorten the brief or the contract.`,
      );
    }
  }
  return errors;
}

/**
 * Check a proposal and shape its tasks.
 *
 * @returns The tasks with warnings, or every error found
 */
export function validatePlan(
  input: ProposePlanInput,
  policy: PlanPolicy,
): { ok: true; plan: ValidPlan } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const task of input.tasks) {
    if (seen.has(task.localId)) errors.push(`Duplicate localId "${task.localId}".`);
    seen.add(task.localId);
  }
  const defaultRepo = policy.repos.length === 1 ? policy.repos[0] : undefined;
  const tasks: NewPlanTask[] = [];
  for (const task of input.tasks) {
    const repo = task.repo ?? defaultRepo;
    if (repo === undefined) {
      errors.push(
        `Task "${task.localId}": repo is required (registered repos: ${policy.repos.join(", ")}).`,
      );
      continue;
    }
    tasks.push(toNewPlanTask(task, repo));
  }
  if (errors.length > 0) return { ok: false, errors };
  errors.push(...taskErrors(input.title, input.contract, tasks, policy));
  if (errors.length === 0) {
    const cycle = findPlanCycle(tasks);
    if (cycle) errors.push(`Dependency cycle: ${cycle.join(" → ")}.`);
  }
  if (errors.length > 0) return { ok: false, errors };
  const warnings = [
    ...clarityWarnings(tasks),
    ...fileOverlapWarnings(tasks),
    ...interfaceWarnings(tasks, input.contract),
  ];
  return { ok: true, plan: { tasks, warnings } };
}
