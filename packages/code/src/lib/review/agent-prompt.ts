/** Runs one headless agent prompt of a delivery step and returns its output. */

import { resolveExecutablePathWithRetry, UsageLimitError } from "@devintern/agent-harness";
import { withTrialNotice } from "../automation/trial-env";
import type { AgentEffort, AgentHarness } from "@devintern/agent-harness";

import { agentTimeoutMinutes, runAgentProcess } from "../agent/agent-process";
import type { AgentProcessExit } from "../agent/agent-process";
import {
  completedJsonBeforeLimit,
  completedSummaryBeforeLimit,
  hasCompleteJson,
  hasCompleteSummary,
} from "../agent/completed-before-limit";
import { detectHarnessStartupFailure, HarnessUnavailableError } from "../agent/harness-startup";
import { resolveAgentEffort, resolveAgentModel } from "../agent/model";
import { throwIfProviderBlocked } from "../agent/provider-block";
import { agentSandboxPolicy, getSandbox } from "../agent/sandbox";
import {
  buildHeadlessAgentInvocation,
  harnessSpawnEnv,
  HEADLESS_AGENT_STDIO,
} from "../agent/spawn";
import { createHarnessLogSink } from "../observability/harness-logs";
import type { AgentUsageStep } from "../state/run-agent-usage";
import { parseReviewFeedback } from "./parse-feedback";
import { VERDICT_DISALLOWED_TOOLS } from "./verdict-delivery";

/** Options of one {@link runAgentPrompt} run. */
export interface AgentPromptOptions {
  /** Names the run's transcript (e.g. `review #1`). */
  label?: string;
  /** The turn ends in a JSON verdict parsed from stdout. */
  verdict?: boolean;
  /** Step the run's token usage is recorded under. Default `other`. */
  usageStep?: AgentUsageStep;
}

/** Exact model and effort of one agent call; undefined leaves the harness default. */
export interface AgentSettings {
  model: string | undefined;
  effort: AgentEffort | undefined;
}

/** {@link AgentPromptOptions} plus what only built-in steps set. */
export interface AgentPromptRunOptions extends AgentPromptOptions {
  /** Used instead of the task's and the environment's model and effort. */
  settings?: AgentSettings;
  /** Throw `HarnessUnavailableError` when the agent never started. */
  reportStartFailure?: boolean;
}

function startFailure(harness: AgentHarness, reason: string): HarnessUnavailableError {
  return new HarnessUnavailableError(`${harness.displayName} could not start: ${reason}`, {
    harnessName: harness.name,
  });
}

/** Build the invocation of one prompt and run the agent to its exit. */
async function spawnPrompt(input: {
  prompt: string;
  workingDir: string;
  harness: AgentHarness;
  resolvedPath: string;
  options: AgentPromptRunOptions;
  settings: AgentSettings;
}): Promise<AgentProcessExit> {
  const { prompt, workingDir, harness, resolvedPath, options, settings } = input;
  const { model, effort } = settings;
  const timeoutMinutes = agentTimeoutMinutes();
  const parseVerdict = (output: string) => parseReviewFeedback(output, { enforceApproval: false });
  const { args: agentArgs, env: agentEnv } = await buildHeadlessAgentInvocation(
    harness,
    resolvedPath,
    withTrialNotice(prompt),
    {
      maxTurns: 500,
      skipPermissions: true,
      workingDir,
      model,
      effort,
      ...(options.verdict ? { disallowedTools: VERDICT_DISALLOWED_TOOLS } : {}),
    },
  );
  return runAgentProcess(
    {
      resolvedPath,
      args: agentArgs,
      spawnOptions: {
        cwd: workingDir,
        stdio: HEADLESS_AGENT_STDIO,
        env: harnessSpawnEnv(agentEnv),
      },
      sandbox: await getSandbox(harness.name),
      policy: agentSandboxPolicy(),
      sink: createHarnessLogSink({
        harness,
        label: options.label ?? "agent",
        cwd: workingDir,
        command: [resolvedPath, ...agentArgs],
      }),
    },
    {
      harness,
      call: { step: options.usageStep ?? "other", model, effort },
      timeoutMinutes,
      // A verdict is complete once its JSON parses; other prompts that ask for
      // a summary block (fix passes) are complete once that block is closed.
      ...(options.verdict
        ? {
            completedOutput: completedJsonBeforeLimit(parseVerdict),
            completeResult: hasCompleteJson(parseVerdict),
          }
        : { completedOutput: completedSummaryBeforeLimit, completeResult: hasCompleteSummary }),
    },
  );
}

/**
 * Run the agent harness with a prompt and capture stdout.
 *
 * @param prompt - Prompt sent to the agent via argv (`-p` / positional)
 * @param workingDir - Git working directory
 * @param harness - Resolved agent harness configuration
 * @param executablePath - Path to the agent CLI executable
 * @param options - `label` names the transcript (e.g. `review #1`); defaults to `agent`.
 *   `verdict` marks a turn whose JSON verdict is parsed from stdout, so tool-based reporters are disabled
 * @returns Agent stdout on success
 * @throws When the agent times out or exits with a non-zero code
 * @throws {HarnessUnavailableError} When it never started and `reportStartFailure` is set
 */
export async function runAgentPrompt(
  prompt: string,
  workingDir: string,
  harness: AgentHarness,
  executablePath: string,
  options: AgentPromptRunOptions = {},
): Promise<string> {
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the review.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    cwd: workingDir,
    displayName: harness.displayName,
  });

  const settings = options.settings ?? {
    model: resolveAgentModel(harness.name),
    effort: resolveAgentEffort(),
  };
  const startedAt = Date.now();
  const exit = await spawnPrompt({
    prompt,
    workingDir,
    harness,
    resolvedPath,
    options,
    settings,
  }).catch((error: unknown) => {
    // A process outcome never rejects, so the agent was not started (its
    // invocation was refused, or no sandbox can run it).
    if (!options.reportStartFailure || error instanceof HarnessUnavailableError) throw error;
    throw startFailure(harness, error instanceof Error ? error.message : String(error));
  });
  switch (exit.kind) {
    case "spawn_error":
      if (options.reportStartFailure) throw startFailure(harness, exit.error.message);
      throw new Error(`Failed to spawn ${harness.displayName}: ${exit.error}`);
    case "timed_out":
      throw new Error(`${harness.displayName} timed out after ${exit.timeoutMinutes} minutes`);
    case "usage_limited":
      throw new UsageLimitError(exit.usage.resetsAt, exit.usage.period, exit.usage.source);
    case "exited":
      throwIfProviderBlocked(harness, { ...exit, exitCode: exit.code });
      if (exit.code !== 0) {
        const failure = options.reportStartFailure
          ? detectHarnessStartupFailure({
              exitCode: exit.code,
              stdout: exit.stdout,
              stderr: exit.stderr,
              durationMs: Date.now() - startedAt,
              events: exit.events,
            })
          : null;
        if (failure) throw startFailure(harness, failure.reason);
        throw new Error(`${harness.displayName} exited with code ${exit.code}: ${exit.stderr}`);
      }
      return exit.stdout;
  }
}
