/**
 * Applies the worker's model routing rules to the task being run, once its
 * feasibility check is done and before the implementation starts.
 *
 * The choice goes into the task's runtime overrides, so everything that follows
 * the implementation model follows it, and a step's own model still wins. The
 * pipeline restores the overrides when the task ends.
 */

import type { ResolvedHarness } from "@devintern/agent-harness";

import {
  decideModel,
  describeModelRouting,
  matchModelRoutingRule,
  readModelRoutingEnv,
  stillOffered,
} from "../agent/model-routing";
import type { RunModelRouting, TaskModelRoutingRule } from "../agent/model-routing";
import { getAgentRuntimeOverrides, setAgentRuntimeOverrides } from "../agent/runtime-overrides";
import { parseTaskPrediction } from "../agent/task-prediction";
import type { TaskPrediction } from "../agent/task-prediction";
import { getActiveRunContext, recordRunModelRouting, RunStore } from "../state/run-recorder";
import { INJECTED_CREATED_AT_ENV, parseInjectedCreatedAt } from "../state/session-pickup";
import type { SessionPickup, SessionPickupDecision } from "../state/session-pickup";
import { WORKSPACE_REPO_ENV } from "../workspace/env";

/** What the pipeline knows when it asks for a routing decision. */
export interface ModelRoutingInput {
  taskKey: string;
  /** Agent this run implements with. */
  agent: ResolvedHarness;
  /** The task description names its own harness or model, which always wins. */
  agentRequested: boolean;
  /** This run's prediction; undefined when the check was skipped or failed. */
  prediction: TaskPrediction | undefined;
  pickup: SessionPickupDecision | undefined;
}

/** What earlier runs of the task left behind. */
interface TaskHistory {
  decision?: RunModelRouting;
  prediction?: TaskPrediction;
}

/** The prediction a deferred run recorded; undefined when there is none or it was cut off. */
function deferredPrediction(
  store: RunStore,
  runId: number,
  session: SessionPickup,
): TaskPrediction | undefined {
  const detail = store.modelRouting.deferredFeasibility(runId, session.branch);
  if (!detail) return undefined;
  try {
    return parseTaskPrediction(JSON.parse(detail));
  } catch {
    // An oversized stage detail is stored truncated. Only the prediction is
    // lost then: an earlier decision must still be reused.
    console.warn("⚠️  The deferred run's size and traits could not be read");
    return undefined;
  }
}

/**
 * Read the task's earlier decision and, for a run that skips the feasibility
 * check because a deferred run passed it, that run's prediction.
 *
 * @returns null when the history cannot be read, so nothing may be decided
 */
function readHistory(pickup: ModelRoutingInput["pickup"]): TaskHistory | null {
  const runId = getActiveRunContext()?.id;
  if (runId === undefined) return {};
  let store: RunStore | undefined;
  try {
    store = new RunStore();
    const notBefore = parseInjectedCreatedAt(process.env[INJECTED_CREATED_AT_ENV]);
    const session = pickup?.kind === "resume" ? pickup.session : undefined;
    return {
      decision: store.modelRouting.previous(runId, notBefore),
      ...(session?.deferred?.feasibilityDone
        ? { prediction: deferredPrediction(store, runId, session) }
        : {}),
    };
  } catch (error) {
    console.warn(`⚠️  Earlier model choice could not be read: ${(error as Error).message}`);
    return null;
  } finally {
    store?.close();
  }
}

/** What the feasibility check predicted in the deferred run this one resumes, if it is known. */
export function deferredTaskPrediction(
  pickup: SessionPickupDecision | undefined,
): TaskPrediction | undefined {
  return readHistory(pickup)?.prediction;
}

/** Whether a deferred run already implemented the task, or began to, on this harness. */
function implementationBegan(pickup: ModelRoutingInput["pickup"], harness: string): boolean {
  const deferred = pickup?.kind === "resume" ? pickup.session.deferred : undefined;
  return (
    deferred?.implementation !== undefined ||
    deferred?.interruptedSessions?.some((session) => session.harness === harness) === true
  );
}

/** The earlier decision while its rule still offers it, else a new one. */
function decide(
  rules: readonly TaskModelRoutingRule[],
  harness: string,
  input: ModelRoutingInput,
): RunModelRouting | undefined {
  const history = readHistory(input.pickup);
  if (!history) return undefined;
  if (history.decision) {
    if (stillOffered(history.decision, rules)) return history.decision;
    console.log(
      `\nℹ️  Earlier model ${describeModelRouting(history.decision)} is no longer offered; choosing again`,
    );
  } else if (implementationBegan(input.pickup, harness)) {
    // The work so far was done on the default model, so a first choice made now
    // would be credited with it.
    console.log("\nℹ️  Model routing skipped: the implementation already began without a rule");
    return undefined;
  }
  const prediction = input.prediction ?? history.prediction;
  const rule = matchModelRoutingRule(rules, prediction, process.env[WORKSPACE_REPO_ENV]);
  return rule && decideModel(rule, input.taskKey);
}

/** Choose, record, and apply the task's implementation model, when a rule decides it. */
export function applyModelRouting(input: ModelRoutingInput): void {
  const rules = readModelRoutingEnv();
  if (rules.length === 0) return;
  if (input.agentRequested) {
    console.log("\nℹ️  Model routing skipped: the task names its own harness or model");
    return;
  }
  const harness = input.agent.harness.name;
  const decision = decide(rules, harness, input);
  if (!decision) return;
  if (decision.harness !== harness) {
    console.log(
      `\nℹ️  Model rule ${decision.rule} not applied: its models are for ${decision.harness}, ` +
        `and this run is on ${harness}`,
    );
    return;
  }
  if (!recordRunModelRouting(decision) && decision.split) {
    console.warn(
      `⚠️  Model rule ${decision.rule} not applied: the split could not be recorded with the run`,
    );
    return;
  }
  setAgentRuntimeOverrides({
    ...getAgentRuntimeOverrides(),
    model: decision.model,
    harness: decision.harness,
  });
  console.log(`\n🧠 Model: ${describeModelRouting(decision)}`);
}
