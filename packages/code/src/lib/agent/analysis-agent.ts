/**
 * One analysis-only agent process (feasibility check, plan for approval): start
 * it, wait for a JSON answer, and turn every way it can fail into an error the
 * task pipeline understands. Usage limits, provider blocks, and an agent CLI
 * that cannot start keep their own types, so the worker can fail over.
 */

import { buildHarnessInvocation, buildPromptArgs, UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness, AgentRunOptions } from "@devintern/agent-harness";

import { createHarnessLogSink } from "../observability/harness-logs";
import type { AgentUsageStep } from "../state/run-agent-usage";
import { agentTimeoutMinutes, runAgentProcess } from "./agent-process";
import { completedJsonBeforeLimit, hasCompleteJson } from "./completed-before-limit";
import { HarnessUnavailableError, detectHarnessStartupFailure } from "./harness-startup";
import { throwIfProviderBlocked } from "./provider-block";
import { agentSandboxPolicy, getSandbox } from "./sandbox";
import { harnessSpawnEnv } from "./spawn";

export interface AnalysisAgentInput {
  harness: AgentHarness;
  /** Path as configured, for messages. */
  executablePath: string;
  /** Path to spawn (`resolveExecutablePathWithRetry`). */
  resolvedPath: string;
  prompt: string;
  /** File the prompt was read from, for the log. */
  promptFile?: string;
  taskKey: string;
  /** What the agent does, for errors ("clarity check"). */
  activity: string;
  /** Label of the harness transcript. */
  logLabel: string;
  step: AgentUsageStep;
  runOptions: AgentRunOptions;
  /** The caller's parser; throws when output holds no usable answer. */
  parse: (output: string) => unknown;
}

/**
 * Run the agent and return its output.
 *
 * @throws {UsageLimitError} When the account ran out before the answer was complete
 * @throws {HarnessUnavailableError} When the agent CLI is missing or cannot start
 * @throws When it timed out or exited non-zero
 */
export async function runAnalysisAgent(
  input: AnalysisAgentInput,
): Promise<{ stdout: string; stderr: string }> {
  const { harness, executablePath, resolvedPath, runOptions, activity } = input;
  const { args, env } = await buildHarnessInvocation(harness, resolvedPath, runOptions);
  console.log(`   Command: ${executablePath} ${args.join(" ")}`);
  if (input.promptFile) console.log(`   Input: ${input.promptFile}`);

  const spawnArgs = [...args, ...buildPromptArgs(harness, input.prompt)];
  const runStartedAt = Date.now();
  const exit = await runAgentProcess(
    {
      resolvedPath,
      args: spawnArgs,
      spawnOptions: { stdio: ["ignore", "pipe", "pipe"], env: harnessSpawnEnv(env) },
      sandbox: await getSandbox(harness.name),
      policy: agentSandboxPolicy(),
      sink: createHarnessLogSink({
        harness,
        label: input.logLabel,
        taskKey: input.taskKey,
        cwd: process.cwd(),
        command: [resolvedPath, ...spawnArgs],
      }),
    },
    {
      harness,
      call: { step: input.step, model: runOptions.model, effort: runOptions.effort },
      timeoutMinutes: agentTimeoutMinutes(),
      completedOutput: completedJsonBeforeLimit(input.parse),
      completeResult: hasCompleteJson(input.parse),
    },
  );

  if (exit.kind === "spawn_error") {
    if (exit.error.code === "ENOENT") {
      throw new HarnessUnavailableError(
        `${harness.displayName} CLI not found at: ${executablePath}\nPlease install ${harness.displayName} or specify the correct path with --agent-path`,
        { harnessName: harness.name },
      );
    }
    throw new Error(`Failed to run ${harness.displayName} ${activity}: ${exit.error.message}`);
  }
  if (exit.kind === "timed_out") {
    throw new Error(
      `${harness.displayName} ${activity} timed out after ${exit.timeoutMinutes} minutes`,
    );
  }
  if (exit.kind === "usage_limited") {
    throw new UsageLimitError(exit.usage.resetsAt, exit.usage.period, exit.usage.source);
  }

  const { code, stdout, stderr, events } = exit;
  if (code !== 0) {
    throwIfProviderBlocked(harness, { exitCode: code, stdout, stderr, events });
    const startupFailure = detectHarnessStartupFailure({
      exitCode: code,
      stdout,
      stderr,
      durationMs: Date.now() - runStartedAt,
      events,
    });
    if (startupFailure) {
      throw new HarnessUnavailableError(
        `${harness.displayName} (${executablePath}) could not start: ${startupFailure.reason}`,
        { harnessName: harness.name },
      );
    }
    throw new Error(`Agent ${activity} exited with code ${code}`);
  }
  return { stdout, stderr };
}
