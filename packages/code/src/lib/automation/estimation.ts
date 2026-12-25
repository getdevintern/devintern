import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import {
  buildPromptArgs,
  isConstrainedMode,
  resolveExecutablePathWithRetry,
  UsageLimitError,
} from "@devintern/agent-harness";
import type { AgentHarness, AgentRunOptions } from "@devintern/agent-harness";
import { agentTimeoutMinutes, runAgentProcess } from "../agent/agent-process";
import { throwIfProviderBlocked } from "../agent/provider-block";
import type { AgentProcessExit } from "../agent/agent-process";
import { ReadonlyAnalysisError } from "../agent/analysis-mode";
import { parseAgentJsonObject } from "../agent/json";
import { agentSandboxPolicy, getSandbox } from "../agent/sandbox";
import { harnessSpawnEnv } from "../agent/spawn";
import { buildWorkerInvocation } from "../agent/worker-mcp";
import { createHarnessLogSink } from "../observability/harness-logs";
import { ensureOutputDir, taskOutputDir } from "../config/output-dir";
import { getStoryPointsFieldForProject, resolveProjectKey } from "../config/project-settings";
import type { TaskTrackerClient } from "../trackers/client";
import type { ProjectSettings } from "../../types/settings";

export interface EstimationResult {
  storyPoints: number; // 1, 2, 3, 5, 8, 13, 21
  confidence: "high" | "medium" | "low";
  implementationConfidence: number; // 0-10 likelihood AI can implement
  reasoning: string;
  risks: string[];
  unclearAreas: string[];
  summary: string;
}

/** Outcome of one estimation attempt. */
export interface EstimationOutcome {
  result: EstimationResult;
  /** True when the tracker field and/or estimation comment was written. */
  wroteTracker: boolean;
  /** True when a story-points field was resolved (configured or discovered). */
  fieldAttempted: boolean;
  /** True when the story-points field was written successfully. */
  wroteField: boolean;
  /** True when the estimation comment was posted or updated successfully. */
  wroteComment: boolean;
  /**
   * Whether the caller may record a settled re-estimation baseline. False when
   * the tracker was only partially updated, in either direction: the field
   * write succeeded but an existing estimation comment failed to update, or a
   * resolved field write failed while the comment succeeded. Settling either
   * way would leave the stale half unretried on the next sweep.
   */
  canSettleBaseline: boolean;
}

/** Classification of one estimation attempt for batch accounting. */
export type EstimationAttempt =
  | { ok: true; outcome: EstimationOutcome }
  | { ok: false; error: string; outcome: EstimationOutcome | null };

/**
 * Classify an estimation attempt for the batch summary and run record.
 *
 * A parsed result that wrote nothing to the tracker is a failed attempt, not a
 * success: nothing recorded the estimate, and reporting success would hide a
 * persistent misconfiguration behind exit code 0 while every later sweep
 * re-invokes the agent.
 *
 * @param outcome - Outcome from {@link runEstimation}, or null when parsing failed
 */
export function classifyEstimationAttempt(outcome: EstimationOutcome | null): EstimationAttempt {
  if (!outcome) {
    return { ok: false, error: "Failed to parse estimation response", outcome };
  }
  if (!outcome.wroteTracker) {
    return { ok: false, error: "Estimation wrote nothing to the tracker", outcome };
  }
  if (!outcome.canSettleBaseline) {
    return { ok: false, error: "Estimation only partially updated the tracker", outcome };
  }
  return { ok: true, outcome };
}

export interface RunEstimationOptions {
  estimationFile: string;
  harness: AgentHarness;
  executablePath: string;
  taskKey: string;
  /** Fetched task; lets project-key resolution read tracker-specific fields (Trello board, Asana project). */
  task?: { raw: unknown };
  tracker: TaskTrackerClient;
  settings: ProjectSettings | null;
  skipComments: boolean;
  existingCommentId: string | undefined;
  runOptions: AgentRunOptions;
}

/**
 * Run the agent to estimate story points and update the task tracker (field + comment).
 *
 * Resolves with whether the tracker was actually written so the caller only
 * records a re-estimation baseline for successful writes.
 *
 * @param options - Estimation inputs
 */
export async function runEstimation(
  options: RunEstimationOptions,
): Promise<EstimationOutcome | null> {
  const { estimationFile, harness, executablePath, taskKey, runOptions } = options;
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the estimation.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    displayName: harness.displayName,
  });

  if (!existsSync(estimationFile)) {
    throw new Error(`Estimation file not found: ${estimationFile}`);
  }

  const estimationContent = readFileSync(estimationFile, "utf8");

  const {
    args: estimationArgs,
    env: estimationEnv,
    cleanup: releaseInvocation,
  } = await buildWorkerInvocation(harness, resolvedPath, runOptions);
  console.log(`📊 Running story points estimation with ${harness.displayName}...`);
  console.log(`   Command: ${executablePath} ${estimationArgs.join(" ")}`);

  const estimationSpawnArgs = [...estimationArgs, ...buildPromptArgs(harness, estimationContent)];
  const exit = await runAgentProcess(
    {
      resolvedPath,
      args: estimationSpawnArgs,
      spawnOptions: { stdio: ["ignore", "pipe", "pipe"], env: harnessSpawnEnv(estimationEnv) },
      sandbox: await getSandbox(harness.name),
      policy: agentSandboxPolicy(),
      sink: createHarnessLogSink({
        harness,
        label: "estimation",
        origin: "estimate",
        taskKey,
        cwd: process.cwd(),
        command: [resolvedPath, ...estimationSpawnArgs],
      }),
    },
    {
      harness,
      call: { step: "estimate", model: runOptions.model, effort: runOptions.effort },
      timeoutMinutes: agentTimeoutMinutes(),
      activity: "estimation",
    },
  ).finally(() => releaseInvocation?.());
  const stdout = successfulEstimationOutput(exit, harness, executablePath);

  try {
    return await recordEstimation(options, stdout);
  } catch (parseError) {
    // See runClarityCheck: let the fallback retry read-only failures in
    // default mode instead of counting the task as failed.
    if (isConstrainedMode(runOptions.mode)) {
      throw new ReadonlyAnalysisError(
        `Estimation output unusable in read-only mode: ${parseError}`,
      );
    }
    console.warn("Failed to parse estimation response:", parseError);
    console.log("Raw Agent output:", stdout);
    return null;
  }
}

/**
 * The agent's stdout when its process succeeded.
 *
 * @throws When the process could not run, timed out, hit a usage limit, or
 *   exited non-zero
 */
function successfulEstimationOutput(
  exit: AgentProcessExit,
  harness: AgentHarness,
  executablePath: string,
): string {
  if (exit.kind === "spawn_error") {
    if (exit.error.code === "ENOENT") {
      throw new Error(
        `${harness.displayName} CLI not found at: ${executablePath}\nPlease install ${harness.displayName} or specify the correct path with --agent-path`,
      );
    }
    throw new Error(`Failed to run ${harness.displayName} estimation: ${exit.error.message}`);
  }
  if (exit.kind === "timed_out") {
    throw new Error(`Agent estimation timed out after ${exit.timeoutMinutes} minutes`);
  }
  if (exit.kind === "exited") throwIfProviderBlocked(harness, { ...exit, exitCode: exit.code });
  if (exit.kind === "usage_limited") {
    if (exit.usage.matchedLine) {
      console.log(`   Matched output: ${exit.usage.matchedLine}`);
    }
    throw new UsageLimitError(exit.usage.resetsAt, exit.usage.period, exit.usage.source);
  }
  if (exit.code !== 0) {
    throw new Error(`Agent estimation exited with code ${exit.code}`);
  }
  return exit.stdout;
}

/** Parse the agent's estimate, write it to the tracker, and save a copy. */
async function recordEstimation(
  options: RunEstimationOptions,
  output: string,
): Promise<EstimationOutcome> {
  const { taskKey, task, tracker, settings, skipComments, existingCommentId } = options;

  // Parse JSON from Agent's response
  const result = parseEstimationResponse(output);
  printEstimation(taskKey, result);

  // Discover or use configured estimation field
  // Same resolver as the rest of the pipeline: Azure DevOps keys are
  // numeric IDs, so the project comes from AZURE_DEVOPS_PROJECT.
  const projectKey = resolveProjectKey(taskKey, task);
  const configuredField = getStoryPointsFieldForProject(projectKey, settings);
  if (configuredField) {
    console.log(`📊 Using configured story points field: ${configuredField}`);
  }
  const fieldId = configuredField || (await tracker.discoverEstimationField(taskKey));
  const fieldAttempted = Boolean(fieldId);
  let wroteField = false;
  let wroteComment = false;

  // Update story points
  if (fieldId) {
    try {
      await tracker.updateEstimation(taskKey, fieldId, result.storyPoints);
      wroteField = true;
    } catch (updateError) {
      console.warn(`⚠️  Failed to set story points field: ${updateError}`);
    }
  } else {
    console.log("⚠️  No story points field found — skipping field update");
    console.log(
      '   Set story_points_field under [trackers] in ~/.devintern/workspace.toml or ensure your tracker has a "Story Points" field',
    );
  }

  // Post or update estimation comment
  if (!skipComments) {
    try {
      if (existingCommentId) {
        await tracker.updateEstimationComment(taskKey, existingCommentId, result);
      } else {
        await tracker.postEstimationComment(taskKey, result);
      }
      wroteComment = true;
    } catch (commentError) {
      console.warn(
        `⚠️  Failed to ${existingCommentId ? "update" : "post"} estimation comment: ${commentError}`,
      );
    }
  } else {
    console.log("⏭️  Skipping estimation comment (--skip-comments)");
  }

  const wroteTracker = wroteField || wroteComment;
  // A stale comment must not be trusted as the baseline: `needsEstimation`
  // compares the comment timestamp with the durable state, so recording
  // the post-field-write state would hide the failed comment update. The
  // same applies in reverse: a comment-only success must not settle the
  // baseline when the resolved field write failed, or the stale/missing
  // field would never be retried.
  const canSettleBaseline = (!fieldAttempted || wroteField) && (skipComments || wroteComment);

  // Save estimation result to task directory
  try {
    ensureOutputDir();
    const taskDir = taskOutputDir(taskKey);
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    const resultFile = join(taskDir, "estimation-result.json");
    writeFileSync(resultFile, JSON.stringify(result, null, 2), "utf8");
    console.log(`💾 Saved estimation result to: ${resultFile}`);
  } catch (saveError) {
    console.warn(`⚠️  Failed to save estimation result: ${saveError}`);
  }

  return { result, wroteTracker, fieldAttempted, wroteField, wroteComment, canSettleBaseline };
}

function printEstimation(taskKey: string, result: EstimationResult): void {
  console.log(`\n📊 Estimation Result for ${taskKey}:`);
  console.log(`   Story Points: ${result.storyPoints}`);
  console.log(`   Confidence: ${result.confidence}`);
  const implLabel =
    result.implementationConfidence >= 9
      ? "Almost certain"
      : result.implementationConfidence >= 7
        ? "High chance"
        : result.implementationConfidence >= 5
          ? "May need guidance"
          : result.implementationConfidence >= 3
            ? "Significant ambiguity"
            : "Needs human judgment";
  console.log(`   AI Can Implement: ${result.implementationConfidence}/10 — ${implLabel}`);
  console.log(`   Summary: ${result.summary}`);

  if (result.risks.length > 0) {
    console.log(`   Risks: ${result.risks.join("; ")}`);
  }
  if (result.unclearAreas.length > 0) {
    console.log(`   Unclear Areas: ${result.unclearAreas.join("; ")}`);
  }
}

/**
 * Parse and validate JSON story-point estimation output from the agent.
 *
 * @param output - Raw agent stdout
 * @throws When JSON is invalid or values are out of range
 */
export function parseEstimationResponse(output: string): EstimationResult {
  const parsed = parseAgentJsonObject(output, "storyPoints");

  // Validate required fields
  const validPoints = [1, 2, 3, 5, 8, 13, 21];
  const storyPoints = parsed.storyPoints;
  if (typeof storyPoints !== "number" || !validPoints.includes(storyPoints)) {
    throw new Error(
      `Invalid story points value: ${storyPoints}. Must be one of: ${validPoints.join(", ")}`,
    );
  }

  const confidence = parsed.confidence;
  if (confidence !== "high" && confidence !== "medium" && confidence !== "low") {
    throw new Error(`Invalid confidence level: ${confidence}. Must be high, medium, or low`);
  }

  // Clamp implementationConfidence to 0-10, default to 5 if missing
  let implConf =
    typeof parsed.implementationConfidence === "number" ? parsed.implementationConfidence : 5;
  implConf = Math.max(0, Math.min(10, Math.round(implConf)));

  return {
    storyPoints,
    confidence,
    implementationConfidence: implConf,
    reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning : "",
    risks: Array.isArray(parsed.risks) ? parsed.risks : [],
    unclearAreas: Array.isArray(parsed.unclearAreas) ? parsed.unclearAreas : [],
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
  };
}
