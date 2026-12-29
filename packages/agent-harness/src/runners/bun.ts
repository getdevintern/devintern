/**
 * Bun-specific runner helper.
 *
 * Spawns the agent in its own process group via {@link spawnReapable} so any
 * long-lived grandchildren it starts (dev servers, watchers) are torn down with
 * it rather than orphaned. (`Bun.spawn` offers no process-group control, so this
 * routes through `node:child_process`, which Bun implements.) The prompt is
 * passed as the final positional argument when `inputMethod === "arg"` (the
 * default) or written to the process stdin when `inputMethod === "stdin"`.
 */

import { preparePromptWithAttachments } from "../attachments.js";
import { detectMaxTurnsReached } from "../detect-max-turns.js";
import { classifyHarnessLimit } from "../classify-limit.js";
import { UsageLimitError } from "../detect-usage-limit.js";
import { assertModeSupported } from "../modes.js";
import { buildHarnessInvocation } from "../probe.js";
import { buildPromptArgs } from "../prompt-args.js";
import { spawnReapable, stopTree } from "../process-reaper.js";
import { resolveExecutablePathWithRetry } from "../resolver.js";
import { assertRunFeaturesSupported } from "../run-features.js";
import { createAgentEventStream } from "../stream-events.js";
import { assertStructuredOutputSupported, parseStructuredOutput } from "../structured-output.js";
import type { AgentHarness, AgentRunOptions, AgentRunResult } from "../types.js";
import { createUsageLimitIdleWatch } from "../usage-limit-at-exit.js";

/**
 * Spawn an agent CLI subprocess using Bun and collect its output.
 *
 * The prompt is appended as a positional argument or `promptFlag` value when
 * `inputMethod` is `"arg"` (default), or written to stdin when `"stdin"`.
 *
 * @param harness - Harness defining CLI flags via {@link AgentHarness.buildArgs}.
 * @param executablePath - Resolved path to the agent executable.
 * @param prompt - Task prompt passed to the agent.
 * @param options - Run options (turn limits, model, input method, etc.).
 * @returns Captured stdout, stderr, and process exit code, plus the parsed
 *   structured payload when `options.structuredOutput` was requested.
 * @throws {UnsupportedAgentModeError} when `options.mode` is not supported.
 * @throws {UnsupportedStructuredOutputError} when `options.structuredOutput`
 *   is requested from a harness whose CLI cannot emit JSON.
 * @throws {UnsupportedHarnessFeatureError} when `streamEvents`,
 *   `resumeSessionId` or `mcpServers` is requested without harness support.
 */
export async function runAgentBun(
  harness: AgentHarness,
  executablePath: string,
  prompt: string,
  options: AgentRunOptions = {},
): Promise<AgentRunResult> {
  assertModeSupported(harness, options.mode);
  assertStructuredOutputSupported(harness, options);
  assertRunFeaturesSupported(harness, options);

  const inputMethod = options.inputMethod ?? "arg";
  const { prompt: effectivePrompt, imageArgs } = preparePromptWithAttachments(
    harness,
    prompt,
    options,
  );

  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the run.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    displayName: harness.displayName,
  });
  // Probe the CLI once so version-dependent flags (e.g. Opencode v1/v2) are
  // chosen correctly before the process is spawned.
  const invocation = await buildHarnessInvocation(harness, resolvedPath, options);
  const args = [...invocation.args];

  if (inputMethod === "arg") {
    args.push(...buildPromptArgs(harness, effectivePrompt));
  }
  args.push(...imageArgs);

  if (!options.silent) {
    console.log(`\n🤖 Running ${harness.displayName}...\n`);
  }

  try {
    return await spawnAndCollect(
      harness,
      { resolvedPath, args, prompt: effectivePrompt, env: invocation.env },
      options,
    );
  } finally {
    invocation.cleanup?.();
  }
}

/** Fully prepared agent process: executable, final argv, prompt and env overlay. */
interface AgentSpawnPlan {
  resolvedPath: string;
  args: string[];
  /** Prompt text, written to stdin when `inputMethod` is `"stdin"`. */
  prompt: string;
  env?: Record<string, string>;
}

/** Spawn the agent, collect its output and map it to an {@link AgentRunResult}. */
async function spawnAndCollect(
  harness: AgentHarness,
  plan: AgentSpawnPlan,
  options: AgentRunOptions,
): Promise<AgentRunResult> {
  const inputMethod = options.inputMethod ?? "arg";
  const effectivePrompt = plan.prompt;
  const events = options.streamEvents ? createAgentEventStream(harness, options) : undefined;
  const proc = spawnReapable(plan.resolvedPath, plan.args, {
    // Only pipe stdin when feeding the prompt that way. An open stdin pipe (even
    // unused) makes opencode block until EOF.
    stdio: [inputMethod === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
    env: plan.env ? { ...process.env, ...plan.env } : undefined,
  });

  if (inputMethod === "stdin" && proc.stdin) {
    proc.stdin.write(effectivePrompt);
    proc.stdin.end();
  }

  let stdout = "";
  let stderr = "";
  let stopping: Promise<void> | undefined;
  const idleWatch = createUsageLimitIdleWatch(harness, () => {
    stopping = stopTree(proc);
  });
  proc.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
    events?.write(chunk);
    idleWatch.onOutput("stdout", stdout);
  });
  proc.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    stderr += text;
    idleWatch.onOutput("stderr", stderr);
    options.onStderr?.(text);
  });

  const exitCode: number = await new Promise<number>((resolve, reject) => {
    proc.on("close", (code) => resolve(code ?? 1));
    proc.on("error", reject);
  }).finally(() => idleWatch.dispose());
  await stopping;

  const usage = classifyHarnessLimit(harness, { exitCode, stdout, stderr });
  if (usage.limited) {
    throw new UsageLimitError(usage.resetsAt, usage.period, usage.source);
  }
  events?.finish(exitCode, stderr);

  const result: AgentRunResult = {
    stdout,
    stderr,
    exitCode,
    maxTurnsReached: detectMaxTurnsReached(stdout, stderr, harness.supportsMaxTurns === true),
  };
  if (options.structuredOutput) {
    result.structured = parseStructuredOutput(stdout);
  }
  return result;
}
