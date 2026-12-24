/**
 * The agent a pipeline step (`verify`, `auto-review`) judges and repairs with.
 *
 * A step may name its own `harness`, `model` and `effort`. They apply to the
 * judging pass only and are handed to that one agent call as explicit
 * settings. They never touch the task's `runtime-overrides` slot or the
 * environment, so nothing has to be restored after an error, a loopback or a
 * usage limit. Repairs run on the implementation's harness and model, with
 * `fixModel` as the only way to change that model.
 *
 * A step harness that is out of quota or cannot start is replaced by the run's
 * own harness for that pass, with the run's model. When the run's harness is
 * limited too, its error propagates and the worker's failover takes over.
 *
 * A model written without a harness was chosen for the configured primary
 * harness. It is dropped when the run is on another one, after a failover or
 * because the task named its own harness.
 */

import {
  getHarness,
  resolveExecutablePathStrict,
  resolveHarness,
  UsageLimitError,
} from "@devintern/agent-harness";
import type { AgentHarness, ResolvedHarness } from "@devintern/agent-harness";

import type { StepAgentOptions } from "../../types/settings";
import type { AgentPromptRunOptions, AgentSettings } from "../review/agent-prompt";
import { isShuttingDown } from "../cli/shutdown-state";
import { readHarnessLimit } from "../worker/quota-report";
import { isWorkerChild } from "../worker/usage-limit-protocol";
import { HarnessUnavailableError } from "./harness-startup";
import { heldUsageLimit, holdLimitedHarness, reportStepHarnessSuccess } from "./harness-limit-hold";
import {
  configuredPrimaryHarness,
  resolveAgentEffort,
  resolveAgentModel,
  resolveHarnessModel,
} from "./model";

/** Runs one prompt; `runAgentPrompt` or a stand-in with its signature. */
type RunPrompt = (
  prompt: string,
  workingDir: string,
  harness: AgentHarness,
  executablePath: string,
  options?: AgentPromptRunOptions,
) => Promise<string>;

/** One judging pass of a step. */
export interface JudgingPass {
  /** The step's options; without `harness`, `model` or `effort` the call is unchanged. */
  step: StepAgentOptions | undefined;
  /** The run's own harness, which implements and repairs. */
  own: ResolvedHarness;
  prompt: string;
  workingDir: string;
  options: AgentPromptRunOptions;
}

/**
 * True when the run is not on the configured primary harness, so its CLI
 * cannot be assumed to know a model written without a harness.
 */
function offPrimaryHarness(harness: string): boolean {
  return harness !== configuredPrimaryHarness();
}

/** Settings of a judging pass on the run's own harness. */
function ownHarnessSettings(step: StepAgentOptions, harness: string): AgentSettings {
  const modelApplies = step.harness ? step.harness === harness : !offPrimaryHarness(harness);
  return {
    model: (modelApplies ? step.model : undefined) ?? resolveAgentModel(harness),
    effort: step.effort ?? resolveAgentEffort(),
  };
}

/**
 * The model a step's repairs run on, or undefined for the implementation's.
 *
 * @param step - The step's options
 * @param harness - Harness the run implements and repairs with
 */
export function repairModel(
  step: StepAgentOptions | undefined,
  harness: string,
): string | undefined {
  if (!step?.fixModel) return undefined;
  if (!offPrimaryHarness(harness)) return step.fixModel;
  console.warn(
    `⚠️  fixModel "${step.fixModel}" ignored: this run is on "${harness}", not on ` +
      `the configured harness "${configuredPrimaryHarness()}".`,
  );
  return undefined;
}

/** {@link repairModel} as the settings of a repair prompt, or undefined to change nothing. */
export function repairSettings(
  step: StepAgentOptions | undefined,
  harness: string,
): AgentSettings | undefined {
  const model = repairModel(step, harness);
  return model ? { model, effort: resolveAgentEffort() } : undefined;
}

/** Resolve the step harness and its CLI, or throw when it is not installed. */
function resolveStepHarness(name: string): ResolvedHarness {
  // `AGENT_CLI_PATH` names the binary of the first configured harness only.
  const resolved = resolveHarness({
    harnessName: name,
    ...(name === configuredPrimaryHarness() && process.env.AGENT_CLI_PATH
      ? { cliPath: process.env.AGENT_CLI_PATH }
      : {}),
  });
  try {
    return {
      ...resolved,
      path: resolveExecutablePathStrict(
        resolved.path,
        resolved.harness.displayName.replace(/\s+CLI$/i, ""),
      ),
    };
  } catch (error) {
    throw new HarnessUnavailableError((error as Error).message, { harnessName: name });
  }
}

/** Whether `harness` is known to be out of quota, so launching it is pointless. */
function knownLimited(harness: string): boolean {
  if (heldUsageLimit({ name: harness })) return true;
  if (!isWorkerChild()) return false;
  const until = readHarnessLimit(harness);
  return until !== null && until > Date.now();
}

/**
 * Run a pass on the step's harness.
 *
 * @returns Its output, or why the run's own harness has to take over
 */
async function runOnStepHarness(
  run: RunPrompt,
  pass: JudgingPass,
  step: StepAgentOptions,
  harness: string,
): Promise<{ output: string } | { unavailable: string }> {
  const displayName = getHarness(harness)?.displayName ?? harness;
  if (knownLimited(harness)) return { unavailable: `${displayName} is usage-limited` };
  try {
    const agent = resolveStepHarness(harness);
    const output = await run(pass.prompt, pass.workingDir, agent.harness, agent.path, {
      ...pass.options,
      settings: {
        // The task's model and AGENT_MODEL were chosen for another harness.
        model: step.model ?? resolveHarnessModel(harness),
        effort: step.effort ?? resolveAgentEffort(),
      },
      reportStartFailure: true,
    });
    reportStepHarnessSuccess(harness);
    return { output };
  } catch (error) {
    if (isShuttingDown()) throw error;
    if (error instanceof UsageLimitError) {
      holdLimitedHarness(
        { name: harness },
        {
          limited: true,
          source: error.source,
          ...(error.resetHint ? { resetsAt: error.resetHint } : {}),
          ...(error.period ? { period: error.period } : {}),
        },
      );
      return { unavailable: error.message };
    }
    if (error instanceof HarnessUnavailableError) return { unavailable: error.message };
    throw error;
  }
}

/**
 * Run one judging pass with the step's harness, model and effort.
 *
 * @param run - Runs the prompt
 * @param pass - The pass, the step's options and the run's own harness
 * @returns The agent's output
 * @throws {UsageLimitError} when the run's own harness is out of quota
 */
export async function runJudgingPass(run: RunPrompt, pass: JudgingPass): Promise<string> {
  const { step, own, prompt, workingDir, options } = pass;
  const runOnOwn = (settings?: AgentSettings) =>
    run(prompt, workingDir, own.harness, own.path, {
      ...options,
      ...(settings ? { settings } : {}),
    });
  if (!step || !(step.harness || step.model || step.effort)) return runOnOwn();

  const ownName = own.harness.name;
  if (step.harness && step.harness !== ownName) {
    const result = await runOnStepHarness(run, pass, step, step.harness);
    if ("output" in result) return result.output;
    console.warn(
      `⚠️  ${result.unavailable}. Running this pass on ${own.harness.displayName} instead` +
        `${step.model ? `, without model "${step.model}"` : ""}.`,
    );
  } else if (step.model && !step.harness && offPrimaryHarness(ownName)) {
    console.warn(
      `⚠️  Model "${step.model}" ignored: this run is on "${ownName}", not on ` +
        `the configured harness "${configuredPrimaryHarness()}".`,
    );
  }
  return runOnOwn(ownHarnessSettings(step, ownName));
}
