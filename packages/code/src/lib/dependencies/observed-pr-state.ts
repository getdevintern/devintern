/**
 * Overlay code-host answers about dependency PRs on the local facts.
 *
 * The injected-task acquirer asks the code host about dependency PRs the gate
 * waits on and caches each final answer per `repo#number`. The answer counts
 * even when no `agent_prs` row could record it (e.g. a run reported a PR the
 * registry never saw). A dependency's PR, and its stack base's, live in the
 * dependency's own repo, which differs from the dependent's for a cross-repo
 * dependency.
 */

import type { DependencyFacts, MergeStateAnswer } from "./gate";

/** Cache key of one dependency PR's code-host answer. */
export function prLookupKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/**
 * Apply a code-host answer to a dependency the registry still sees as
 * unsettled. `merged` is terminal and always applies; `closed` applies only
 * where the registry has no settled row for it (see the body).
 *
 * @param dependentRepo - Repo of the dependent task (used when the facts name none)
 * @param facts - The dependency's local facts
 * @param answers - Cached final answers per {@link prLookupKey}
 * @param forget - Drop a cached `closed` answer that no longer applies
 */
export function overlayObservedPrState(
  dependentRepo: string,
  facts: DependencyFacts,
  answers: ReadonlyMap<string, MergeStateAnswer>,
  forget: (lookupKey: string) => void,
): DependencyFacts {
  const repo = facts.repo ?? dependentRepo;
  if (facts.stackBase) {
    facts = {
      ...facts,
      stackBase: overlayObservedPrState(repo, facts.stackBase, answers, forget),
    };
  }
  const number = facts.pr?.number ?? facts.latestRun?.prNumber;
  if (number === undefined) return facts;
  const lookupKey = prLookupKey(repo, number);
  const observed = answers.get(lookupKey);
  if (!observed) return facts;
  // A `closed` answer for a dependency that is running again is stale.
  if (observed.state === "closed" && (facts.work === "queued" || facts.work === "running")) {
    forget(lookupKey);
    return facts;
  }
  if (!answerApplies(facts, observed)) return facts;
  return { ...facts, pr: observedPr(facts, number, observed) };
}

/**
 * Whether a cached answer may replace the registry's view. `closed` is not
 * terminal: the PR can be reopened and the dependency re-queued, so it never
 * overrides a registry row, which the resolver already wrote the answer to (an
 * `open` row there means something re-registered the PR since). No answer
 * overrides a registry row that is already settled.
 */
function answerApplies(facts: DependencyFacts, observed: MergeStateAnswer): boolean {
  const state = facts.pr?.state;
  if (observed.state === "closed") return state === undefined || state === "closed-unknown";
  return state === undefined || state === "open" || state === "closed-unknown";
}

/** The dependency's PR with the code host's final state. */
export function observedPr(
  facts: DependencyFacts,
  number: number,
  observed: MergeStateAnswer,
): NonNullable<DependencyFacts["pr"]> {
  const pr = facts.pr;
  const merge =
    observed.state === "merged"
      ? {
          mergedAt: observed.mergedAt ?? pr?.mergedAt,
          mergedInto: observed.mergedInto ?? pr?.mergedInto,
          mergedIntoDefault: observed.mergedIntoDefault ?? pr?.mergedIntoDefault,
        }
      : {};
  return {
    number,
    url: pr?.url ?? facts.latestRun?.prUrl,
    branch: pr?.branch ?? facts.latestRun?.branch,
    state: observed.state,
    ...merge,
  };
}
