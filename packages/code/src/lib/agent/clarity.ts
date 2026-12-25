import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import {
  buildPromptArgs,
  detectMaxTurnsReached,
  findMaxTurnsReachedLine,
  isConstrainedMode,
  resolveExecutablePathWithRetry,
  UsageLimitError,
} from "@devintern/agent-harness";
import type { AgentHarness, AgentRunOptions } from "@devintern/agent-harness";
import { agentTimeoutMinutes, runAgentProcess } from "./agent-process";
import { buildWorkerInvocation } from "./worker-mcp";
import { completedJsonBeforeLimit, hasCompleteJson } from "./completed-before-limit";
import { ReadonlyAnalysisError } from "./analysis-mode";
import { HarnessUnavailableError, detectHarnessStartupFailure } from "./harness-startup";
import { throwIfProviderBlocked } from "./provider-block";
import { parseAgentJsonObject } from "./json";
import { agentSandboxPolicy, getSandbox } from "./sandbox";
import { harnessSpawnEnv } from "./spawn";
import { parseTaskPrediction } from "./task-prediction";
import type { TaskPrediction } from "./task-prediction";
import { taskOutputDir } from "../config/output-dir";
import { createHarnessLogSink } from "../observability/harness-logs";
import {
  reportAgentSessionAssessment,
  reportAgentSessionUnassessed,
} from "../task/agent-session-report";
import type { TaskTrackerClient } from "../trackers/client";

/** The feasibility verdict, plus the {@link TaskPrediction} recorded with it. */
export interface ClarityAssessment extends TaskPrediction {
  isImplementable: boolean;
  clarityScore: number;
  issues: Array<{
    category: string;
    description: string;
    severity: "critical" | "major" | "minor";
  }>;
  recommendations: string[];
  assumptions: string[];
  outOfScope: string[];
  summary: string;
}

/** Tracker context for one clarity check. */
interface ClarityTask {
  key: string;
  tracker: TaskTrackerClient | undefined;
  skipComments: boolean;
}

/**
 * Run a short agent session to assess task clarity and share the results.
 *
 * @param clarityFile - Path to the clarity assessment prompt file
 * @param harness - Agent harness configuration
 * @param executablePath - Agent CLI executable path
 * @param task - Tracker context: issue `key`, the `tracker` client, and
 *   `skipComments` to skip posting the assessment comment
 * @param runOptions - Agent run options (mode/permissions); callers pass
 *   these via {@link runAnalysisWithFallback} so a failing read-only run is
 *   retried once in default mode
 */
export async function runClarityCheck(
  clarityFile: string,
  harness: AgentHarness,
  executablePath: string,
  task: ClarityTask,
  runOptions: AgentRunOptions,
): Promise<ClarityAssessment | null> {
  const { key: taskKey } = task;
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the clarity check.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    displayName: harness.displayName,
  });

  // Check if clarity file exists
  if (!existsSync(clarityFile)) {
    throw new Error(`Clarity assessment file not found: ${clarityFile}`);
  }

  // Read the clarity assessment content
  const clarityContent = readFileSync(clarityFile, "utf8");

  const {
    args: clarityArgs,
    env: clarityEnv,
    cleanup: releaseInvocation,
  } = await buildWorkerInvocation(harness, resolvedPath, runOptions);
  console.log(`🔍 Running feasibility assessment with ${harness.displayName}...`);
  console.log(`   Command: ${executablePath} ${clarityArgs.join(" ")}`);
  console.log(`   Input: ${clarityFile}`);

  // Spawn agent process for clarity check
  const spawnArgs = [...clarityArgs, ...buildPromptArgs(harness, clarityContent)];
  const runStartedAt = Date.now();
  const exit = await runAgentProcess(
    {
      resolvedPath,
      args: spawnArgs,
      spawnOptions: { stdio: ["ignore", "pipe", "pipe"], env: harnessSpawnEnv(clarityEnv) },
      sandbox: await getSandbox(harness.name),
      policy: agentSandboxPolicy(),
      sink: createHarnessLogSink({
        harness,
        label: "clarity",
        taskKey,
        cwd: process.cwd(),
        command: [resolvedPath, ...spawnArgs],
      }),
    },
    {
      harness,
      call: { step: "feasibility", model: runOptions.model, effort: runOptions.effort },
      timeoutMinutes: agentTimeoutMinutes(),
      completedOutput: completedJsonBeforeLimit(parseClarityResponse),
      completeResult: hasCompleteJson(parseClarityResponse),
    },
  ).finally(() => releaseInvocation?.());

  if (exit.kind === "spawn_error") {
    if (exit.error.code === "ENOENT") {
      throw new HarnessUnavailableError(
        `${harness.displayName} CLI not found at: ${executablePath}\nPlease install ${harness.displayName} or specify the correct path with --agent-path`,
        { harnessName: harness.name },
      );
    }
    throw new Error(`Failed to run ${harness.displayName} clarity check: ${exit.error.message}`);
  }
  if (exit.kind === "timed_out") {
    throw new Error(
      `${harness.displayName} clarity check timed out after ${exit.timeoutMinutes} minutes`,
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
    throw new Error(`Agent clarity check exited with code ${code}`);
  }

  try {
    // Parse the JSON response from agent
    const assessment = parseClarityResponse(stdout);
    saveAssessment(taskKey, assessment);
    await reportAssessment(task, assessment);
    return assessment;
  } catch (parseError) {
    // In read-only mode, unusable output may be the mode's fault (e.g.
    // grok plan mode returning empty stdout with exit 0). Reject before
    // posting failure comments so the fallback can retry in default mode.
    if (isConstrainedMode(runOptions.mode)) {
      throw new ReadonlyAnalysisError(`Clarity output unusable in read-only mode: ${parseError}`);
    }
    await reportUnusableAssessment(task, harness, { stdout, stderr }, parseError);
    return null; // Continue with implementation if parsing fails
  }
}

/** Save assessment results to the task directory for debugging; never throws. */
function saveAssessment(taskKey: string, assessment: ClarityAssessment): void {
  try {
    const taskDir = taskOutputDir(taskKey);
    const assessmentResultFile = join(taskDir, "feasibility-assessment.md");

    // Format assessment as readable markdown
    let assessmentContent = `# Feasibility Assessment Results\n\n`;
    assessmentContent += `**Status**: ${assessment.isImplementable ? "✅ Implementable" : "❌ Not Implementable"}\n`;
    assessmentContent += `**Clarity Score**: ${assessment.clarityScore}/10\n\n`;
    assessmentContent += `## Summary\n\n${assessment.summary}\n\n`;

    if (assessment.issues.length > 0) {
      assessmentContent += `## Issues\n\n`;
      assessment.issues.forEach((issue) => {
        const severityIcon =
          issue.severity === "critical" ? "🔴" : issue.severity === "major" ? "🟡" : "🔵";
        assessmentContent += `### ${severityIcon} ${issue.category} (${issue.severity})\n\n`;
        assessmentContent += `${issue.description}\n\n`;
      });
    }

    if (assessment.recommendations.length > 0) {
      assessmentContent += `## Recommendations\n\n`;
      assessment.recommendations.forEach((rec, index) => {
        assessmentContent += `${index + 1}. ${rec}\n`;
      });
      assessmentContent += `\n`;
    }

    if (assessment.assumptions.length > 0) {
      assessmentContent += `## Assumptions\n\n`;
      assessment.assumptions.forEach((assumption) => {
        assessmentContent += `- ${assumption}\n`;
      });
      assessmentContent += `\n`;
    }

    if (assessment.outOfScope.length > 0) {
      assessmentContent += `## Out of Scope\n\n`;
      assessment.outOfScope.forEach((item) => {
        assessmentContent += `- ${item}\n`;
      });
      assessmentContent += `\n`;
    }

    // Also save raw JSON for programmatic access
    assessmentContent += `## Raw JSON\n\n\`\`\`json\n${JSON.stringify(assessment, null, 2)}\n\`\`\`\n`;

    writeFileSync(assessmentResultFile, assessmentContent, "utf8");
    console.log(`\n💾 Saved feasibility assessment to: ${assessmentResultFile}`);
  } catch (saveError) {
    console.warn(`⚠️  Failed to save feasibility assessment: ${saveError}`);
  }
}

/**
 * Share the assessment: in the Linear agent session of a delegated issue, else
 * as a tracker comment unless comments are skipped.
 */
async function shareAssessment(task: ClarityTask, assessment: ClarityAssessment): Promise<void> {
  if (await reportAgentSessionAssessment(assessment)) return;
  const { key: taskKey, tracker, skipComments } = task;
  if (tracker && !skipComments) {
    console.log("\n💬 Posting feasibility assessment to task tracker...");
    await postClarityComment(tracker, taskKey, assessment);
  } else {
    console.log("\n⏭️  Skipping feasibility assessment comment (--skip-comments)");
  }
}

/** Print the verdict and share it. */
async function reportAssessment(task: ClarityTask, assessment: ClarityAssessment): Promise<void> {
  if (assessment.isImplementable) {
    console.log("\n✅ Task feasibility assessment passed");
    console.log(`📊 Clarity Score: ${assessment.clarityScore}/10 (threshold: 4/10)`);
    console.log(`📝 Summary: ${assessment.summary}`);
    if (assessment.clarityScore < 7) {
      console.log("💡 Note: Some details may need to be inferred from existing codebase");
    }

    // A passing assessment is shared too, as feedback.
    await shareAssessment(task, assessment);
  } else {
    console.log("\n❌ Task feasibility assessment failed");
    console.log(`📊 Clarity Score: ${assessment.clarityScore}/10 (threshold: 4/10)`);
    console.log(`📝 Summary: ${assessment.summary}`);

    if (assessment.issues.length > 0) {
      console.log("\n🚨 Critical issues identified:");
      assessment.issues.forEach((issue) => {
        const severityIcon =
          issue.severity === "critical" ? "🔴" : issue.severity === "major" ? "🟡" : "🔵";
        console.log(`   ${severityIcon} ${issue.category}: ${issue.description}`);
      });
    }

    if (assessment.recommendations.length > 0) {
      console.log("\n💡 Recommendations:");
      assessment.recommendations.forEach((rec, index) => {
        console.log(`   ${index + 1}. ${rec}`);
      });
    }

    await shareAssessment(task, assessment);

    console.log("\n🛑 Stopping execution - fundamental requirements unclear");
    console.log("   Please address the critical issues and run again");
    console.log("   Or use --skip-clarity-check to bypass this assessment");
  }
}

/** Save and explain output that holds no assessment, and tell the tracker. */
async function reportUnusableAssessment(
  task: ClarityTask,
  harness: AgentHarness,
  { stdout, stderr }: { stdout: string; stderr: string },
  parseError: unknown,
): Promise<void> {
  const { key: taskKey, tracker } = task;
  console.warn("Failed to parse clarity assessment response:", parseError);
  console.log("Raw Agent output:", stdout);

  // Save failed assessment output for debugging
  try {
    const taskDir = taskOutputDir(taskKey);
    const failedAssessmentFile = join(taskDir, "feasibility-assessment-failed.txt");

    writeFileSync(failedAssessmentFile, stdout, "utf8");
    console.log(`\n💾 Saved failed assessment output to: ${failedAssessmentFile}`);
  } catch (saveError) {
    console.warn(`⚠️  Failed to save assessment output: ${saveError}`);
  }

  // A delegated issue hears about it in its session instead of a comment.
  const skipComments = (await reportAgentSessionUnassessed()) || task.skipComments;

  // Check if Agent reached max turns or had other issues
  if (detectMaxTurnsReached(stdout, stderr, harness.supportsMaxTurns === true)) {
    console.log("\n⚠️  Clarity assessment reached maximum conversation turns");
    console.log("   This may indicate task complexity or insufficient details");
    const matchedLine = findMaxTurnsReachedLine(stdout, stderr);
    if (matchedLine) {
      console.log(`   Matched output: ${matchedLine}`);
    }
    if (!skipComments) {
      console.log(
        "   Will attempt to proceed with implementation but posting failure to task tracker...\n",
      );

      // Post assessment failure to task tracker
      try {
        if (tracker) await postAssessmentFailure(tracker, taskKey, "max-turns", stdout);
      } catch (trackerError) {
        console.warn("Failed to post assessment failure to task tracker:", trackerError);
      }
    } else {
      console.log("   Will attempt to proceed with implementation (skipping tracker comment)...\n");
    }
  } else {
    console.log("\n⚠️  Could not parse clarity assessment response");
    if (!skipComments) {
      console.log(
        "   Will attempt to proceed with implementation but posting failure to task tracker...\n",
      );

      // Post assessment failure to task tracker
      try {
        if (tracker) await postAssessmentFailure(tracker, taskKey, "parse-error", stdout);
      } catch (trackerError) {
        console.warn("Failed to post assessment failure to task tracker:", trackerError);
      }
    } else {
      console.log("   Will attempt to proceed with implementation (skipping tracker comment)...\n");
    }
  }
}

/**
 * Parse JSON clarity assessment output from the agent.
 *
 * @param output - Raw agent stdout
 * @throws When JSON is missing or required fields are invalid
 */
export function parseClarityResponse(output: string): ClarityAssessment {
  if (detectMaxTurnsReached(output, "")) {
    throw new Error("warn: Agent reached max turns - no JSON assessment available");
  }
  if (output.trim().length === 0) {
    throw new Error("warn: Empty response from Agent");
  }

  try {
    const assessment = parseAgentJsonObject(output, "isImplementable");

    // Validate required fields
    if (
      typeof assessment.isImplementable !== "boolean" ||
      typeof assessment.clarityScore !== "number" ||
      !Array.isArray(assessment.issues) ||
      !Array.isArray(assessment.recommendations) ||
      typeof assessment.summary !== "string"
    ) {
      throw new Error("warn: Invalid assessment structure - missing required fields");
    }

    // The raw prediction values are taken out, so an invalid one is not stored.
    const { size, sizeConfidence, sizeReason, traits, ...verdict } = assessment;

    // `assumptions`/`outOfScope` were added later; tolerate agents (or cached
    // responses) that omit them by normalizing to empty arrays.
    return {
      ...(verdict as unknown as ClarityAssessment),
      ...parseTaskPrediction({ size, sizeConfidence, sizeReason, traits }),
      assumptions: Array.isArray(assessment.assumptions)
        ? assessment.assumptions.filter((value): value is string => typeof value === "string")
        : [],
      outOfScope: Array.isArray(assessment.outOfScope)
        ? assessment.outOfScope.filter((value): value is string => typeof value === "string")
        : [],
    };
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`warn: Malformed JSON in Agent response: ${error.message}`);
    }
    throw new Error(`warn: Failed to parse assessment: ${error}`);
  }
}

/**
 * Post a task tracker comment when clarity assessment fails (max turns or parse error).
 *
 * @param tracker - Task tracker client
 * @param taskKey - Task tracker issue key
 * @param failureType - Failure reason category
 * @param rawOutput - Raw agent output
 */
export async function postAssessmentFailure(
  tracker: TaskTrackerClient,
  taskKey: string,
  failureType: "max-turns" | "parse-error",
  rawOutput: string,
): Promise<void> {
  try {
    await tracker.postAssessmentFailure(taskKey, failureType, rawOutput);
  } catch (error) {
    console.warn("Failed to post assessment failure:", error);
  }
}

/**
 * Post a clarity assessment comment to the task tracker when the check passes thresholds.
 *
 * @param tracker - Task tracker client
 * @param taskKey - Task tracker issue key
 * @param assessment - Parsed clarity assessment
 */
export async function postClarityComment(
  tracker: TaskTrackerClient,
  taskKey: string,
  assessment: ClarityAssessment,
): Promise<void> {
  try {
    await tracker.postClarityComment(taskKey, assessment);
  } catch (error) {
    console.warn("Failed to post clarity comment:", error);
  }
}
