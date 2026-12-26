import { readFileSync } from "fs";
import {
  detectMaxTurnsReached,
  findMaxTurnsReachedLine,
  resolveExecutablePathWithRetry,
} from "@devintern/agent-harness";
import type { ProviderBlockedError, UsageLimitSource } from "@devintern/agent-harness";
import { agentTimeoutMinutes, runAgentProcess } from "../agent/agent-process";
import type { AgentProcessExit } from "../agent/agent-process";
import {
  buildHeadlessAgentInvocation,
  harnessSpawnEnv,
  HEADLESS_AGENT_STDIO,
} from "../agent/spawn";
import { providerBlockedError } from "../agent/provider-block";
import { resolveAgentEffort, resolveAgentModel } from "../agent/model";
import { agentSandboxPolicy, getSandbox } from "../agent/sandbox";
import { createHarnessLogSink } from "../observability/harness-logs";

import { resolveActiveHarness } from "./runtime";

/** How an agent session addressing review feedback ended. */
interface ReviewAgentResult {
  success: boolean;
  message: string;
  output?: string;
  /** The agent's stdout alone; stderr can echo the prompt. */
  stdout?: string;
  maxTurnsReached?: boolean;
  usageLimited?: boolean;
  usageResetHint?: string;
  usageSource?: UsageLimitSource;
  /** Set when the provider refused the network of the run. */
  providerBlocked?: ProviderBlockedError;
}

/**
 * Spawn the agent harness to address review feedback from a prompt file.
 *
 * Agent failures are reported in the result; only resolving the harness or its
 * executable can reject.
 *
 * @param promptFile - Path to markdown prompt (read and passed via argv)
 * @param workDir - Git working directory
 */
export async function runAgentHarnessForReview(
  promptFile: string,
  workDir: string,
): Promise<ReviewAgentResult> {
  const { harness, path: executablePath } = resolveActiveHarness();
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the review.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    cwd: workDir,
    displayName: harness.displayName,
  });

  try {
    const maxTurns = parseInt(process.env.CLAUDE_MAX_TURNS || "500", 10);

    const timeoutMinutes = agentTimeoutMinutes();
    const promptContent = readFileSync(promptFile, "utf8");
    const runOptions = {
      maxTurns,
      skipPermissions: true,
      workingDir: workDir,
      model: resolveAgentModel(harness.name),
      effort: resolveAgentEffort(),
    };
    const { args: agentArgs, env: agentEnv } = await buildHeadlessAgentInvocation(
      harness,
      resolvedPath,
      promptContent,
      runOptions,
    );

    console.log(`   Command: ${resolvedPath} ${agentArgs.join(" ")}`);
    console.log(`   Timeout: ${timeoutMinutes} minutes`);

    const exit = await runAgentProcess(
      {
        resolvedPath,
        args: agentArgs,
        spawnOptions: {
          cwd: workDir,
          stdio: HEADLESS_AGENT_STDIO,
          env: harnessSpawnEnv(agentEnv),
        },
        sandbox: await getSandbox(harness.name),
        policy: agentSandboxPolicy(),
        sink: createHarnessLogSink({
          harness,
          label: "review",
          origin: "pr_mention",
          cwd: workDir,
          command: [resolvedPath, ...agentArgs],
        }),
      },
      {
        harness,
        call: { step: "review-feedback", model: runOptions.model, effort: runOptions.effort },
        timeoutMinutes,
        echo: true,
      },
    );
    const providerBlocked =
      exit.kind === "exited"
        ? providerBlockedError(harness, { ...exit, exitCode: exit.code })
        : undefined;
    return {
      ...toReviewResult(exit, harness.supportsMaxTurns === true),
      ...(providerBlocked ? { providerBlocked } : {}),
    };
  } catch (error) {
    return {
      success: false,
      message: `Failed to run Agent: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Classify the process exit: timeout, usage limit, max turns, then exit code. */
function toReviewResult(exit: AgentProcessExit, supportsMaxTurns: boolean): ReviewAgentResult {
  if (exit.kind === "spawn_error") {
    return { success: false, message: `Failed to run Agent: ${exit.error.message}` };
  }

  const { stdout, stderr } = exit;
  const maxTurnsReached = detectMaxTurnsReached(stdout, stderr, supportsMaxTurns);
  const output = stdout + stderr;

  if (exit.kind === "timed_out") {
    return {
      success: false,
      message: `Agent timed out after ${exit.timeoutMinutes} minutes`,
      output,
      maxTurnsReached,
    };
  }
  if (exit.kind === "usage_limited") {
    const { usage } = exit;
    if (usage.matchedLine) {
      console.log(`   Matched output: ${usage.matchedLine}`);
    }
    // A usage/rate limit is account-global — surface it so the caller can
    // pause the queue until reset rather than treating it as a task failure.
    return {
      success: false,
      message: `Agent hit a usage limit${usage.resetsAt ? ` (resets ${usage.resetsAt})` : ""}`,
      output,
      usageLimited: true,
      usageResetHint: usage.resetsAt,
      usageSource: usage.source,
    };
  }
  if (maxTurnsReached) {
    const matchedLine = findMaxTurnsReachedLine(stdout, stderr);
    if (matchedLine) {
      console.log(`   Matched output: ${matchedLine}`);
    }
    return {
      success: false,
      message: "Agent reached max turns limit",
      output,
      maxTurnsReached: true,
    };
  }
  if (exit.code === 0) {
    return { success: true, message: "Agent completed successfully", output, stdout };
  }
  return {
    success: false,
    message: `Agent exited with code ${exit.code}`,
    output,
    maxTurnsReached,
  };
}
