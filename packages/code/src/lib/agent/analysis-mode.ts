/**
 * Read-only mode policy for internal analysis-only agent spawns
 * (clarity check, story point estimation).
 *
 * Prefer native read-only enforcement when available, with a one-shot
 * fallback to the default unattended path when the constrained run fails.
 *
 * TEMP: {@link PREFER_READONLY_ANALYSIS} is false — several harnesses
 * (notably Cursor ask mode) return unusable stdout under read-only, so
 * analysis always uses the default unattended path for now. Flip the flag
 * back to true once harness behavior is reliable; keep the helpers below.
 */

import { isConstrainedMode, isModeSupported } from "@devintern/agent-harness";
import type { AgentHarness, AgentRunOptions } from "@devintern/agent-harness";

import { resolveAgentEffort, resolveAgentModel } from "./model";

/**
 * When true, analysis spawns prefer harness `readonly`/`plan` modes (with
 * fallback). Currently off: read-only runs often fail with empty/non-JSON
 * stdout (e.g. `cursor-agent --mode ask`).
 */
export const PREFER_READONLY_ANALYSIS = false;

/**
 * Thrown by analysis runs when a constrained-mode agent produced unusable
 * output (e.g. unparseable or empty stdout with exit 0 — observed on grok
 * plan mode). Signals {@link runAnalysisWithFallback} to retry in default
 * mode before the caller posts failure comments or proceeds degraded.
 */
export class ReadonlyAnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadonlyAnalysisError";
  }
}

/**
 * Run options for analysis-only spawns.
 *
 * When {@link PREFER_READONLY_ANALYSIS} is true: native read-only mode when
 * the harness supports it (never combined with permission-skip), unattended
 * default otherwise. Known tradeoff: constrained modes reduce the toolset
 * beyond file writes on some harnesses — cursor (ask mode) and opencode
 * (plan agent) lose shell entirely, claude-code keeps only read-only bash,
 * and MCP tools are restricted on most (see per-harness doc comments in
 * packages/agent-harness/src/harnesses/). AGENT_ANALYSIS_ALLOWED_TOOLS
 * (comma-separated, harness tool naming) extends the analysis allowlist.
 */
export function analysisRunOptions(harness: AgentHarness, maxTurns: number): AgentRunOptions {
  if (PREFER_READONLY_ANALYSIS && isModeSupported(harness, "readonly")) {
    const allowedTools = (process.env.AGENT_ANALYSIS_ALLOWED_TOOLS ?? "")
      .split(",")
      .map((tool) => tool.trim())
      .filter(Boolean);
    return {
      maxTurns,
      mode: "readonly",
      skipPermissions: false,
      workingDir: process.cwd(),
      ...(allowedTools.length > 0 ? { allowedTools } : {}),
      ...(resolveAgentModel(harness.name) ? { model: resolveAgentModel(harness.name) } : {}),
      ...(resolveAgentEffort() ? { effort: resolveAgentEffort() } : {}),
    };
  }
  return defaultAnalysisRunOptions(harness, maxTurns);
}

/** The pre-DEV-24 unattended path used when read-only mode is unavailable or failed. */
export function defaultAnalysisRunOptions(
  harness: AgentHarness,
  maxTurns: number,
): AgentRunOptions {
  const model = resolveAgentModel(harness.name);
  const effort = resolveAgentEffort();
  return {
    maxTurns,
    skipPermissions: true,
    workingDir: process.cwd(),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

/**
 * Whether a failed constrained-mode analysis run should be retried in
 * default mode.
 *
 * Retry on failures plausibly caused by the mode itself: nonzero exits
 * (e.g. an agent CLI rejecting the mode flag at startup) and
 * {@link ReadonlyAnalysisError} (unusable output). Never retry failures the
 * default path would hit identically or that must abort: timeouts (a retry
 * doubles an already-long wait), missing CLI, and account-global usage
 * limits.
 */
export function shouldRetryInDefaultMode(error: unknown): boolean {
  if (error instanceof ReadonlyAnalysisError) {
    return true;
  }
  if (error instanceof Error && error.name === "UsageLimitError") {
    return false;
  }
  // A harness that cannot start under the sandbox will fail in default mode
  // too; retrying only delays failover to the next chain entry.
  if (
    error instanceof Error &&
    ["HarnessUnavailableError", "ProviderBlockedError"].includes(error.name)
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/timed out/i.test(message) || /not found/i.test(message)) {
    return false;
  }
  return true;
}

/**
 * Execute an analysis run in read-only mode with a one-shot default-mode
 * fallback.
 *
 * @param harness - Resolved agent harness.
 * @param maxTurns - Turn cap for the analysis run.
 * @param run - Executes the analysis with the given options; called once,
 *   or twice when the first constrained attempt fails retriably.
 */
export async function runAnalysisWithFallback<T>(
  harness: AgentHarness,
  maxTurns: number,
  run: (options: AgentRunOptions) => Promise<T>,
): Promise<T> {
  const options = analysisRunOptions(harness, maxTurns);
  if (!isConstrainedMode(options.mode)) {
    return run(options);
  }
  try {
    return await run(options);
  } catch (error) {
    if (!shouldRetryInDefaultMode(error)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`⚠️  Read-only analysis run failed (${message}); retrying once in default mode`);
    return run(defaultAnalysisRunOptions(harness, maxTurns));
  }
}
