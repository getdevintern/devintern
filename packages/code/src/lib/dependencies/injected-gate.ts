/**
 * The dependency check of ad-hoc tasks. One definition for the worker, which
 * starts tasks by it, and the plan rules, which tell a person when a task's
 * dependents cannot start: the two must never disagree.
 */

import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import { evaluateDependencyGate } from "./gate";
import type { DependencyFacts, DependencyGateDecision } from "./gate";

/** What the workspace adds to the recorded facts. */
export interface InjectedGateOptions {
  /** Why the worker cannot honor dependencies at all (automations-only mode). */
  dependenciesUnsupported?: string;
  /** Whether a repo is registered; unset means every repo is. */
  isRepoRegistered?: (repo: string) => boolean;
  /** Apply newer knowledge to one dependency's facts (the worker's code-host answers). */
  overlay?: (facts: DependencyFacts) => DependencyFacts;
}

/** Decide whether `task` may start, from the local facts about its dependencies. */
export function evaluateInjectedTaskGate(
  store: Pick<InjectedTaskStore, "dependencyFacts">,
  task: Pick<InjectedTask, "dependsOn" | "dependencyMode" | "repo">,
  options: InjectedGateOptions = {},
): DependencyGateDecision {
  const { dependenciesUnsupported, isRepoRegistered, overlay } = options;
  if (dependenciesUnsupported && task.dependsOn.length > 0) {
    return {
      kind: "blocked",
      reason: `depends on ${task.dependsOn.join(", ")}, but ${dependenciesUnsupported}`,
      statuses: [],
      mergeStateLookups: [],
    };
  }
  return evaluateDependencyGate(
    task.dependencyMode ?? "merged",
    store.dependencyFacts(task.dependsOn, task.repo).map((facts) => {
      const current = overlay?.(facts) ?? facts;
      return facts.crossRepo && facts.repo && isRepoRegistered && !isRepoRegistered(facts.repo)
        ? { ...current, repoUnavailable: true }
        : current;
    }),
  );
}
