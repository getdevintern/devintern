/**
 * How the models of a `[[model_routing.rules]]` split compare, for
 * `GET /api/stats`. Tasks are grouped by the model the split assigned, whatever
 * ran in the end: moving a failed-over task to the other model would undo the
 * random assignment that makes the groups comparable.
 */

import { compareModelNames } from "../agent/model-routing";
import type { AgentPrStatsRow } from "../state/agent-pr-stats";
import type { SplitTask } from "../state/run-model-splits";
import type { PrWork, PrWorkCall, RunPrWorkReader } from "../state/run-pr-work";
import { median } from "../state/run-stats-math";
import {
  collectFacts,
  countBySize,
  groupBy,
  implementCall,
  tokensPerMergedPr,
} from "./dashboard-pr-outcomes";
import type { HarnessMergedPrTokens, PrFacts, SizedPrOutcomes } from "./dashboard-pr-outcomes";

/** With fewer finished tasks for one of its models, a split says too little to compare them. */
const MIN_FINISHED_TASKS = 30;

/** The tasks a split assigned to one model. */
export interface SplitModelOutcomes {
  harness: string;
  /** The assigned model. */
  model: string;
  /** Tasks assigned in the window: the sum of the next three. */
  tasks: number;
  /** No PR yet, and the latest run works or waits for a usage limit. */
  running: number;
  /** Finished without a PR, failed tasks included. */
  withoutPr: number;
  withPr: number;
  /** `tasks` were implemented by another model or harness in the end, of the `known` ones. */
  switched: { tasks: number; known: number };
  /** Over the finished tasks with a verification verdict. */
  verify: { tasks: number; firstApproved: number; rounds: number };
  /** Agent time of all implementation calls of a task, over the finished tasks where it is known. */
  implementation: { tasks: number; medianMs: number | null };
  /** PRs these tasks opened. A task can open more than one. */
  prs: SizedPrOutcomes;
  /** By the harness that spent them; there is no total over harnesses. */
  tokensPerMergedPr: HarnessMergedPrTokens[];
}

/** One split rule, by its recorded decisions: the config may no longer have it. */
export interface SplitComparison {
  rule: string;
  /** Each set of weights that assigned these tasks, in order of first use. */
  weights: Record<string, number>[];
  /** Some model has fewer than `minFinishedTasks` finished tasks. */
  tooFewTasks: boolean;
  /** By name, so that the order ranks nothing. */
  models: SplitModelOutcomes[];
}

/** `stats.splitComparisons` of `GET /api/stats`. */
export interface SplitComparisons {
  minFinishedTasks: number;
  /** By rule id. */
  rules: SplitComparison[];
}

/** An assigned task with what its agents did since. */
interface TaskFacts {
  task: SplitTask;
  state: "running" | "withoutPr" | "withPr";
  prs: PrFacts[];
  work: PrWork[];
}

function taskState(task: SplitTask, prs: readonly PrFacts[]): TaskFacts["state"] {
  if (prs.length > 0 || task.runs.some(({ hasPr }) => hasPr)) return "withPr";
  const status = task.runs.at(-1)?.status;
  return status === "in_progress" || status === "deferred" ? "running" : "withoutPr";
}

/** The call that left the task's code, or undefined before any implementation. */
function lastImplementCall({ work }: TaskFacts): PrWorkCall | undefined {
  return work.flatMap((run) => implementCall(run) ?? []).at(-1);
}

function countSwitched(facts: readonly TaskFacts[]): SplitModelOutcomes["switched"] {
  const switched = { tasks: 0, known: 0 };
  for (const fact of facts) {
    const call = lastImplementCall(fact);
    if (!call) continue;
    const { harness, model } = fact.task.decision;
    const sameHarness = call.harness === harness;
    // On the assigned harness, a call without a model name proves nothing.
    if (sameHarness && call.model === undefined) continue;
    switched.known += 1;
    if (!sameHarness || call.model !== model) switched.tasks += 1;
  }
  return switched;
}

function countVerify(finished: readonly TaskFacts[]): SplitModelOutcomes["verify"] {
  const verify = { tasks: 0, firstApproved: 0, rounds: 0 };
  for (const { work } of finished) {
    const verified = work.filter(({ verifyRounds }) => verifyRounds > 0);
    if (verified.length === 0) continue;
    verify.tasks += 1;
    if (verified[0]?.firstVerifyApproved) verify.firstApproved += 1;
    verify.rounds += verified.reduce((sum, { verifyRounds }) => sum + verifyRounds, 0);
  }
  return verify;
}

/** Agent time a task's implementation took; undefined when a part of it is unknown. */
function implementationMs({ work }: TaskFacts): number | undefined {
  const calls = work.flatMap((run) => run.calls.filter(({ step }) => step === "implement"));
  if (calls.length === 0) return undefined;
  let total = 0;
  for (const { durationMs } of calls) {
    if (durationMs === undefined) return undefined;
    total += durationMs;
  }
  return total;
}

function modelOutcomes(
  { harness, model }: { harness: string; model: string },
  facts: readonly TaskFacts[],
  prWork: ReadonlyMap<number, PrWork>,
): SplitModelOutcomes {
  const count = (state: TaskFacts["state"]) => facts.filter((fact) => fact.state === state).length;
  const finished = facts.filter(({ state }) => state !== "running");
  const durations = finished.flatMap((fact) => implementationMs(fact) ?? []);
  const prs = facts.flatMap((fact) => fact.prs);
  return {
    harness,
    model,
    tasks: facts.length,
    running: count("running"),
    withoutPr: count("withoutPr"),
    withPr: count("withPr"),
    switched: countSwitched(facts),
    verify: countVerify(finished),
    implementation: { tasks: durations.length, medianMs: median(durations) },
    prs: countBySize(prs, prWork),
    tokensPerMergedPr: tokensPerMergedPr(prs, prWork),
  };
}

/** The recorded sets of weights, each once. */
function distinctWeights(facts: readonly TaskFacts[]): Record<string, number>[] {
  const sets = facts.flatMap(({ task }) => {
    const entries = Object.entries(task.decision.weights ?? {});
    return entries.length > 0 ? [entries.sort(([a], [b]) => compareModelNames(a, b))] : [];
  });
  return [...groupBy(sets, (entries) => JSON.stringify(entries)).values()].flatMap(([entries]) =>
    entries ? [Object.fromEntries(entries)] : [],
  );
}

function compareRule(
  rule: string,
  facts: readonly TaskFacts[],
  prWork: ReadonlyMap<number, PrWork>,
): SplitComparison {
  const keyOf = (harness: string, model: string) => JSON.stringify([harness, model]);
  // A model the split offered but no task got yet is part of the comparison too.
  const offered = facts.flatMap(({ task: { decision } }) =>
    [decision.model, ...Object.keys(decision.weights ?? {})].map((model) => ({
      harness: decision.harness,
      model,
    })),
  );
  const assigned = groupBy(facts, ({ task: { decision } }) =>
    keyOf(decision.harness, decision.model),
  );
  const models = [...groupBy(offered, ({ harness, model }) => keyOf(harness, model))]
    .flatMap(([key, [named]]) =>
      named ? [modelOutcomes(named, assigned.get(key) ?? [], prWork)] : [],
    )
    .sort((a, b) => compareModelNames(a.model, b.model) || compareModelNames(a.harness, b.harness));
  return {
    rule,
    weights: distinctWeights(facts),
    tooFewTasks: models.some(({ tasks, running }) => tasks - running < MIN_FINISHED_TASKS),
    models,
  };
}

/**
 * Compare the models of every split that assigned a task in the window.
 *
 * @param tasks - Tasks assigned in the window
 * @param prs - Agent PRs opened in the window; a task's own PRs are always newer than its decision
 * @param reader - Runs and their agent calls
 * @returns undefined when no split assigned a task
 */
export function computeSplitComparisons(
  tasks: readonly SplitTask[],
  prs: readonly AgentPrStatsRow[],
  reader: Pick<RunPrWorkReader, "runs" | "work">,
): SplitComparisons | undefined {
  if (tasks.length === 0) return undefined;
  const { facts, work: prWork } = collectFacts(prs, reader);
  // A PR implemented before the decision has no entry here: the split did not choose its model.
  const prsByRun = groupBy(facts, ({ implementation }) => String(implementation?.id));
  const work = reader.work(tasks.flatMap(({ runs }) => runs.map(({ id }) => id)));
  const taskFacts = tasks.map((task): TaskFacts => {
    const own = task.runs.flatMap(({ id }) => prsByRun.get(String(id)) ?? []);
    return {
      task,
      state: taskState(task, own),
      prs: own,
      work: task.runs.flatMap(({ id }) => work.get(id) ?? []),
    };
  });
  return {
    minFinishedTasks: MIN_FINISHED_TASKS,
    rules: [...groupBy(taskFacts, ({ task }) => task.decision.rule)]
      .sort(([a], [b]) => compareModelNames(a, b))
      .map(([rule, own]) => compareRule(rule, own, prWork)),
  };
}
