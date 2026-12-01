import { existsSync, readFileSync, writeFileSync } from "fs";
import type { StackBase } from "../dependencies/gate";
import { join } from "path";
import {
  buildHarnessInvocation,
  buildPromptArgs,
  detectIncompleteImplementation,
  detectMaxTurnsReached,
  detectOpenQuestions,
  detectUsageLimit,
  findMaxTurnsReachedLine,
  reapTree,
  resolveExecutablePathWithRetry,
  spawnAgent,
  UsageLimitError,
} from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";
import { resolveOutputDir } from "../config/output-dir";
import {
  getTodoStatusForProject,
  loadProjectSettings,
  resolveProjectKey,
} from "../config/project-settings";
import { DEFAULT_AUTO_REVIEW_ITERATIONS } from "../review/auto-review-config";
import { createHarnessLogSink } from "../observability/harness-logs";
import { resolvePipelineSteps } from "../task/pipeline-config";
import {
  describePipelineSelection,
  pipelineDirFor,
  selectPipelineConfig,
} from "../task/pipeline-selection";
import { loadArtifactUploader } from "../artifacts/upload";
import type { LoadedArtifactUploader } from "../artifacts/upload";
import type { PipelineConfig } from "../../types/settings";
import type { Task } from "../../types/task-tracker";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { finalizeAgentRun } from "./run-harness-finalize";
import { readHeadCommit, readPublishedBranch } from "./run-harness-git";
import type { FinalizeContext } from "./run-harness-git";
import { recordIncompleteAttempt } from "../state/retry-state";
import { tagOutcomeClass } from "../state/run-outcome";
import {
  hasRunStage,
  latestRunStage,
  recordRunStage,
  replaceRunStage,
} from "../state/run-recorder";
import type { TaskTrackerClient } from "../trackers/client";
import { formatAgentInputNeededMarkdown } from "../trackers/shared/markdown-comment-formatter";
import {
  HarnessUnavailableError,
  describeAgentExitFailure,
  detectHarnessStartupFailure,
} from "./harness-startup";
import { resolveAgentEffort, resolveAgentModel } from "./model";
import { agentSandboxPolicy, getSandbox } from "./sandbox";
import { harnessSpawnEnv } from "./spawn";
import type { VerifyConfig } from "./verify";
import { withImplementationSummary } from "./implementation-summary";
import { trimAfterFinalReport } from "./implementation-outcome";
import { readImplementationReport } from "./implementation-report";
import { primeAgentCommitIdentity } from "../utils/git-identity";
import { Utils } from "../utils";
import {
  jobMemoryExceededSince,
  jobMemoryLimitReason,
  jobMemoryOomSnapshot,
} from "../worker/job-cgroup";

interface RunAgentHarnessOptions {
  taskFile: string;
  harness: AgentHarness;
  executablePath: string;
  maxTurns?: number;
  taskKey?: string;
  taskSummary?: string;
  enableGit?: boolean;
  task?: Task;
  createPr?: boolean;
  /** Treat a run that makes no repository changes as a successful no-op. */
  allowNoChanges?: boolean;
  prTargetBranch?: string;
  tracker?: TaskTrackerClient;
  skipComments?: boolean;
  hookRetries?: number;
  gitAuthor?: { name: string; email: string };
  autoReview?: boolean;
  autoReviewIterations?: number;
  isPlanRetry?: boolean;
  prTargetBranchExplicit?: boolean;
  requestedPrTargetBranch?: string;
  verify?: VerifyConfig;
  /** Branch successfully inherited from a prior attempt. */
  resumeBranch?: string;
  /** The PR this run is stacked on; delivery follows it if it merges mid-run. */
  stackBase?: StackBase;
}

export type AgentSessionResult =
  | { kind: "halted" }
  | { kind: "complete"; context: Omit<FinalizeContext, "resolve" | "reject" | "pipelineDir"> };

/**
 * Run the main agent harness implementation session for a formatted task.
 *
 * @param input - Implementation run inputs
 */
export async function runAgentSession(
  input: RunAgentHarnessOptions,
  promptOverride?: string,
  label = "implementation",
): Promise<AgentSessionResult> {
  const {
    taskFile,
    harness,
    executablePath,
    maxTurns = 500,
    taskKey,
    taskSummary,
    enableGit = true,
    task,
    createPr = false,
    allowNoChanges = false,
    prTargetBranch = "main",
    tracker,
    skipComments = false,
    hookRetries = 10,
    gitAuthor,
    autoReview = false,
    autoReviewIterations = DEFAULT_AUTO_REVIEW_ITERATIONS,
    isPlanRetry = false,
    prTargetBranchExplicit = false,
    requestedPrTargetBranch,
  } = input;
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the run.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    displayName: harness.displayName,
  });
  // A host without a git identity: agents get the one commits will use
  // (`utils/git-identity.ts`), for commits they make themselves.
  if (enableGit && !gitAuthor) await primeAgentCommitIdentity(process.cwd());

  return new Promise<AgentSessionResult>((resolve, reject) => {
    (async () => {
      // Check if task file exists
      if (!existsSync(taskFile)) {
        reject(new Error(`Task file not found: ${taskFile}`));
        return;
      }

      // Load project settings
      const projectSettings = loadProjectSettings();

      // Read the task content
      const taskContent = readFileSync(taskFile, "utf8");

      const timeoutMinutes = parseInt(process.env.AGENT_HARNESS_TIMEOUT_MINUTES || "60", 10);

      const { args: agentArgs, env: agentEnv } = await buildHarnessInvocation(
        harness,
        resolvedPath,
        {
          maxTurns,
          skipPermissions: true,
          workingDir: process.cwd(),
          model: resolveAgentModel(harness.name),
          effort: resolveAgentEffort(),
        },
      );
      console.log(`🚀 Launching ${harness.displayName}...`);
      console.log(`   Command: ${executablePath} ${agentArgs.join(" ")}`);
      console.log(`   Input: ${taskFile}`);
      console.log(`   Timeout: ${timeoutMinutes} minutes`);
      console.log(
        `   Output: All ${harness.displayName} output will be displayed below in real-time`,
      );
      console.log("\n" + "=".repeat(60));

      // Capture stderr to detect max turns error and stdout for JIRA comment
      let stderrOutput = "";
      let stdoutOutput = "";
      let timedOut = false;
      let usageLimit: ReturnType<typeof detectUsageLimit> | undefined;

      // Capture the starting HEAD before the agent runs. Delivery uses it to
      // tell "the agent committed its own work" (HEAD moved) apart from "the
      // agent only wrote a plan" (HEAD unchanged, clean tree).
      const headBeforeRun = await readHeadCommit();
      // Record the branch the run starts on without any network probe, so the
      // publish guard still refuses to push a stray branch when `ls-remote`
      // fails or origin has moved.
      const startedBranch = enableGit ? ((await Utils.getCurrentBranch()) ?? undefined) : undefined;
      // Record what origin already has for this run's branch (resumed runs
      // check out an existing remote branch). Publishing may rewrite exactly
      // this branch and commit with a lease if the agent rebases or amends it.
      const publishedBeforeRun = enableGit ? await readPublishedBranch() : undefined;
      // Count earlier OOM kills in this job's cgroup so only this run's are blamed on it.
      const oomBefore = jobMemoryOomSnapshot();

      // Spawn agent process with enhanced permissions and max turns
      const spawnArgs = [
        ...agentArgs,
        ...buildPromptArgs(harness, withImplementationSummary(promptOverride ?? taskContent)),
      ];
      const runStartedAt = Date.now();
      const { child: codeAgent, cleanup: sandboxCleanup } = await spawnAgent({
        resolvedPath,
        args: spawnArgs,
        spawnOptions: { stdio: ["ignore", "pipe", "pipe"], env: harnessSpawnEnv(agentEnv) },
        sandbox: await getSandbox(harness.name),
        policy: agentSandboxPolicy(),
        sink: createHarnessLogSink({
          harness,
          label,
          cwd: process.cwd(),
          command: [resolvedPath, ...spawnArgs],
        }),
      });

      const stopOnUsageLimit = (): void => {
        if (usageLimit?.limited) return;
        const detected = detectUsageLimit(stdoutOutput, stderrOutput);
        if (detected.limited) {
          usageLimit = detected;
          reapTree(codeAgent, "SIGTERM");
        }
      };

      const timeout = setTimeout(
        () => {
          timedOut = true;
          console.error(
            `\n⏰ ${harness.displayName} process timed out after ${timeoutMinutes} minutes, killing...`,
          );
          reapTree(codeAgent, "SIGTERM");
          setTimeout(() => {
            if (!codeAgent.killed) {
              reapTree(codeAgent, "SIGKILL");
            }
            sandboxCleanup().catch(() => {});
          }, 10_000);
        },
        timeoutMinutes * 60 * 1000,
      );

      // Capture and display stdout output
      if (codeAgent.stdout) {
        codeAgent.stdout.on("data", (data: Buffer) => {
          const output = data.toString();
          stdoutOutput += output;
          stopOnUsageLimit();
          process.stdout.write(output);
        });
      }

      // Capture stderr output for error detection while ensuring it's visible to user
      if (codeAgent.stderr) {
        codeAgent.stderr.on("data", (data: Buffer) => {
          const output = data.toString();
          stderrOutput += output;
          stopOnUsageLimit();
          process.stderr.write(output);
        });
      }

      // Handle errors
      codeAgent.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timeout);
        if (error.code === "ENOENT") {
          reject(
            new HarnessUnavailableError(
              `${harness.displayName} CLI not found at: ${executablePath}\nPlease install ${harness.displayName} or specify the correct path with --agent-path`,
              { harnessName: harness.name },
            ),
          );
        } else {
          reject(new Error(`Failed to run ${harness.displayName}: ${error.message}`));
        }
      });

      // Handle process exit
      // oxlint-disable-next-line complexity -- agent close handler fans out sandbox cleanup, output flushing, and failure reporting; remedy: extract `handleAgentClose(code)` on the run context.
      codeAgent.on("close", async (code: number | null) => {
        clearTimeout(timeout);
        sandboxCleanup().catch(() => {});
        console.log("\n" + "=".repeat(60));

        if (timedOut) {
          console.log(`⏰ ${harness.displayName} timed out after ${timeoutMinutes} minutes`);
          reject(
            tagOutcomeClass(
              new Error(`${harness.displayName} timed out after ${timeoutMinutes} minutes`),
              "agent",
            ),
          );
          return;
        }

        // A usage/rate limit is account-global — abort the batch rather than
        // treating this task as a normal failure (every other task would fail too).
        const usage = usageLimit ?? detectUsageLimit(stdoutOutput, stderrOutput);
        if (usage.limited) {
          console.log(
            `\n⏳ ${harness.displayName} hit a usage limit${
              usage.resetsAt ? ` (resets ${usage.resetsAt})` : ""
            }`,
          );
          if (usage.matchedLine) {
            console.log(`   Matched output: ${usage.matchedLine}`);
          }
          reject(new UsageLimitError(usage.resetsAt, usage.period));
          return;
        }

        // The agent (or a test it started) was killed at the job memory cap:
        // the most actionable reason. A zero exit means the agent handled it.
        if (code !== 0 && jobMemoryExceededSince(oomBefore)) {
          const reason = jobMemoryLimitReason();
          console.error(`\n🛑 ${harness.displayName}: ${reason}`);
          reject(tagOutcomeClass(new Error(reason), "agent"));
          return;
        }

        // A sandbox denial, mise shim failure, or missing binary means the
        // harness never started. Surface it as a harness problem so the
        // worker can fail over/defer instead of burning a task attempt.
        if (code !== 0) {
          const startupFailure = detectHarnessStartupFailure({
            exitCode: code,
            stdout: stdoutOutput,
            stderr: stderrOutput,
            durationMs: Date.now() - runStartedAt,
          });
          if (startupFailure) {
            console.log(`\n🛠️  ${harness.displayName} could not start: ${startupFailure.reason}`);
            reject(
              new HarnessUnavailableError(
                `${harness.displayName} (${executablePath}) could not start: ${startupFailure.reason}`,
                { harnessName: harness.name },
              ),
            );
            return;
          }
        }

        const maxTurnsReached = detectMaxTurnsReached(
          stdoutOutput,
          stderrOutput,
          harness.supportsMaxTurns === true,
        );

        if (maxTurnsReached) {
          console.log("⚠️  Agent reached maximum turns limit without completing the task");
          console.log("   The task may be too complex or require more turns to complete");
          console.log(
            "   Consider breaking it into smaller tasks or increasing the max-turns limit",
          );
          const matchedLine = findMaxTurnsReachedLine(stdoutOutput, stderrOutput);
          if (matchedLine) {
            console.log(`   Matched output: ${matchedLine}`);
          }

          // Save incomplete implementation for analysis
          if (taskKey && stdoutOutput.trim()) {
            try {
              const baseOutputDir = resolveOutputDir();
              const taskDir = join(baseOutputDir, taskKey.toLowerCase());
              const summaryFile = join(taskDir, "implementation-summary-incomplete.md");

              writeFileSync(summaryFile, stdoutOutput, "utf8");
              console.log(`\n💾 Saved incomplete implementation to: ${summaryFile}`);

              // Post incomplete implementation comment (no duplicate check here
              // since we already skip tasks with existing incomplete comments)
              if (tracker && !skipComments && task) {
                try {
                  await tracker.postIncompleteImplementationComment(
                    taskKey,
                    stdoutOutput,
                    taskSummary,
                  );
                  recordIncompleteAttempt(
                    taskKey,
                    process.env.TASK_TRACKER || "jira",
                    tracker.extractDescriptionText(task),
                  );
                } catch (commentError) {
                  console.warn(
                    `⚠️  Failed to post incomplete implementation comment to JIRA: ${commentError}`,
                  );
                }
              }

              // Transition back to "To Do" status if configured
              if (tracker && !skipComments && taskKey && projectSettings) {
                const projectKey = resolveProjectKey(taskKey, task);
                const todoStatus = getTodoStatusForProject(projectKey, projectSettings);
                if (todoStatus && todoStatus.trim()) {
                  try {
                    console.log(
                      `\n🔄 Moving ${taskKey} back to '${todoStatus}' due to max turns reached...`,
                    );
                    await tracker.transitionStatus(taskKey, todoStatus.trim());
                    console.log(`✅ Task moved to '${todoStatus}'`);
                  } catch (statusError) {
                    console.warn(
                      `⚠️  Failed to transition task to '${todoStatus}': ${
                        (statusError as Error).message
                      }`,
                    );
                  }
                }
              }
            } catch (saveError) {
              console.warn(`⚠️  Failed to save implementation summary: ${saveError}`);
            }
          }

          console.log("\n⏭️  Skipping commit and moving to next task (if any)...");

          // Resolve instead of reject to allow batch processing to continue
          resolve({ kind: "halted" });
          return;
        }

        if (code === 0) {
          // Even if exit code is 0, check if Agent actually completed meaningful work.
          // Only inspect stdout: stderr often contains transient "Error:" lines from
          // recovered tool failures (especially with Cursor CLI).
          const { incomplete: seemsIncomplete, reasons: incompleteReasons } =
            detectIncompleteImplementation(stdoutOutput);

          // Save implementation summary to task directory (even if incomplete for analysis)
          if (taskKey && stdoutOutput.trim()) {
            try {
              const baseOutputDir = resolveOutputDir();
              const taskDir = join(baseOutputDir, taskKey.toLowerCase());
              const summaryFile = join(
                taskDir,
                seemsIncomplete
                  ? "implementation-summary-incomplete.md"
                  : "implementation-summary.md",
              );

              // A late background-task notification can append a reply after
              // the report; the saved report ends at the summary block.
              writeFileSync(summaryFile, trimAfterFinalReport(stdoutOutput), "utf8");
              console.log(`\n💾 Saved implementation summary to: ${summaryFile}`);
            } catch (saveError) {
              console.warn(`⚠️  Failed to save implementation summary: ${saveError}`);
            }
          }

          if (seemsIncomplete) {
            console.log("⚠️  Agent execution completed but appears to be incomplete or failed");
            console.log(`   Reasons: ${incompleteReasons.join("; ")}`);
            console.log("   Check the output above for specific issues");
            console.log("\n⏭️  Skipping commit and moving to next task (if any)...");

            // Post incomplete implementation comment (no duplicate check here
            // since we already skip tasks with existing incomplete comments)
            if (tracker && !skipComments && taskKey && stdoutOutput.trim() && task) {
              try {
                await tracker.postIncompleteImplementationComment(
                  taskKey,
                  stdoutOutput,
                  taskSummary,
                );
                recordIncompleteAttempt(
                  taskKey,
                  process.env.TASK_TRACKER || "jira",
                  tracker.extractDescriptionText(task),
                );
              } catch (commentError) {
                console.warn(
                  `⚠️  Failed to post incomplete implementation comment to JIRA: ${commentError}`,
                );
              }
            }

            // Transition back to "To Do" status if configured
            if (tracker && !skipComments && taskKey && projectSettings) {
              const projectKey = resolveProjectKey(taskKey, task);
              const todoStatus = getTodoStatusForProject(projectKey, projectSettings);
              if (todoStatus && todoStatus.trim()) {
                try {
                  console.log(
                    `\n🔄 Moving ${taskKey} back to '${todoStatus}' due to incomplete implementation...`,
                  );
                  await tracker.transitionStatus(taskKey, todoStatus.trim());
                  console.log(`✅ Task moved to '${todoStatus}'`);
                } catch (statusError) {
                  console.warn(
                    `⚠️  Failed to transition task to '${todoStatus}': ${
                      (statusError as Error).message
                    }`,
                  );
                }
              }
            }

            // Don't commit or continue processing when implementation is incomplete
            // Just resolve to allow batch processing to continue
            resolve({ kind: "halted" });
            return;
          } else {
            console.log("✅ Agent execution completed successfully");
          }

          // Agent finished by asking the user questions instead of implementing.
          // Committing here would ship an answer nobody gave, so surface the
          // questions and stop before the git/PR flow.
          const openQuestions = detectOpenQuestions(stdoutOutput);
          if (openQuestions.awaitingInput) {
            console.log("\n⏸️  Agent is asking questions and needs your input before proceeding:");
            for (const question of openQuestions.questions) {
              console.log(`   • ${question}`);
            }

            if (tracker && !skipComments && taskKey) {
              try {
                await tracker.postComment(taskKey, {
                  format: "markdown",
                  body: formatAgentInputNeededMarkdown(openQuestions.questions),
                });
                console.log("💬 Posted the questions as a comment on the task");
              } catch (commentError) {
                console.warn(`⚠️  Failed to post questions comment: ${commentError}`);
              }
            }

            console.log("\n⏭️  Skipping commit and PR until the questions are answered...");
            resolve({ kind: "halted" });
            return;
          }

          resolve({
            kind: "complete",
            context: {
              ...input,
              maxTurns,
              enableGit,
              createPr,
              allowNoChanges,
              prTargetBranch,
              skipComments,
              hookRetries,
              gitAuthor,
              autoReview,
              autoReviewIterations,
              isPlanRetry,
              headBeforeRun,
              startedBranch,
              publishedBeforeRun,
              prTargetBranchExplicit,
              requestedPrTargetBranch,
              taskContent,
              stdoutOutput,
              projectSettings,
            },
          });
        } else {
          const failureDetail = describeAgentExitFailure(stdoutOutput, stderrOutput);
          console.log(`❌ Agent exited with non-zero code ${code}`);
          if (failureDetail) {
            console.log(`   Reason: ${failureDetail}`);
          }
          console.log("   No JIRA comment will be posted due to execution failure");
          reject(
            tagOutcomeClass(
              new Error(
                `Agent exited with code ${code}${failureDetail ? `: ${failureDetail}` : ""}`,
              ),
              "agent",
            ),
          );
        }
      });
    })().catch(reject);
  });
}

/**
 * Persist the implementation stage as soon as the agent session completes,
 * before commit/verify/auto-review run.
 *
 * Auto-review can run for a long time and a worker restart during it used to
 * leave a run with commits and a branch but no implementation stage, so
 * session pickup could not reuse the work. Writing the stage here makes the
 * agent's report durable before any post-implementation work can interrupt the
 * process. The later pipeline pass sees the stage and does not duplicate it.
 *
 * @param input - The implementation run inputs
 * @param startedAt - Epoch ms when the agent session started
 */
function recordCompletedImplementation(input: RunAgentHarnessOptions, startedAt: number): void {
  const taskDir = input.taskKey ? join(resolveOutputDir(), input.taskKey.toLowerCase()) : undefined;
  if (!taskDir) return;
  const { incomplete, report } = readImplementationReport(taskDir, startedAt);
  const model = resolveAgentModel(input.harness.name);
  const effort = resolveAgentEffort();
  recordRunStage("implementation", {
    startedAt,
    status: incomplete ? "failed" : "succeeded",
    summary: incomplete
      ? `incomplete implementation with ${input.harness.displayName}`
      : `implemented with ${input.harness.displayName}`,
    detail: {
      harness: input.harness.displayName,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      durationMs: Date.now() - startedAt,
      ...(report === undefined ? {} : { report }),
    },
  });
}

/** Report and agent duration from an already-recorded implementation stage. */
function recordedImplementation(): { report?: string; durationMs?: number } {
  const detail = latestRunStage("implementation")?.detail;
  if (!detail) return {};
  try {
    const parsed = JSON.parse(detail) as { report?: unknown; durationMs?: unknown };
    return {
      ...(typeof parsed.report === "string" && parsed.report.trim()
        ? { report: parsed.report }
        : {}),
      ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Correct the early implementation success when delivery halts afterwards.
 *
 * `recordCompletedImplementation` deliberately writes before commit/verify/
 * auto-review so an interruption keeps resumable state. When finalize then
 * rejects (commit, review, or publish halted), the run delivered nothing and
 * the early row would otherwise keep claiming success; session pickup would
 * also treat the agent report as proof of delivered work. Replacing the stage
 * with a failure keeps the dashboard honest, and pickup additionally requires
 * commits ahead before resuming a failed implementation.
 *
 * Usage limits are not corrected: the agent did complete its implementation and
 * the branch remains genuinely resumable after the harness resumes.
 *
 * @param input - The implementation run inputs
 * @param startedAt - Epoch ms when the agent session started
 * @param error - The finalize rejection that ended the run
 */
function recordHaltedImplementation(
  input: RunAgentHarnessOptions,
  startedAt: number,
  error: unknown,
): void {
  const taskDir = input.taskKey ? join(resolveOutputDir(), input.taskKey.toLowerCase()) : undefined;
  if (!taskDir || !hasRunStage("implementation")) return;
  const { report } = readImplementationReport(taskDir, startedAt);
  const recorded = recordedImplementation();
  const preservedReport = report ?? recorded.report;
  const reason = error instanceof Error ? error.message : String(error);
  const model = resolveAgentModel(input.harness.name);
  const effort = resolveAgentEffort();
  replaceRunStage("implementation", {
    startedAt,
    status: "failed",
    summary: `implementation not delivered with ${input.harness.displayName}`,
    detail: {
      harness: input.harness.displayName,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      // The agent's own time, recorded when its session ended, not the whole
      // run up to the delivery halt.
      durationMs: recorded.durationMs ?? Date.now() - startedAt,
      ...(preservedReport === undefined ? {} : { report: preservedReport }),
      deliveryError: reason,
    },
  });
}

/** Run implementation and deliver it when the agent completed meaningful work. */
export async function runAgentHarness(input: RunAgentHarnessOptions): Promise<void> {
  // Select exactly one pipeline: a workspace per-repo override, the workspace
  // default, or the built-in default. The CLI `verify` fallback only applies
  // when no scope declared a pipeline, and is never merged into a selected one. Selection, file loading, plugin loading,
  // and ordering validation all run before the agent starts.
  const verifyFallback: PipelineConfig | undefined = input.verify
    ? {
        steps: [
          { use: "implement" },
          { use: "commit" },
          { use: "verify", ...input.verify },
          { use: "auto-review" },
          { use: "finalize" },
        ],
      }
    : undefined;
  let selection!: ReturnType<typeof selectPipelineConfig>;
  let configuredPipeline: PipelineConfig | undefined;
  let artifactUploader: LoadedArtifactUploader | undefined;
  let pipelineSteps: Awaited<ReturnType<typeof resolvePipelineSteps>>;
  try {
    selection = selectPipelineConfig({ cwd: process.cwd() });
    configuredPipeline = selection.config ?? verifyFallback;
    pipelineSteps = await resolvePipelineSteps(configuredPipeline, selection.baseDir);
    artifactUploader = await loadArtifactUploader(configuredPipeline?.artifacts, selection.baseDir);
  } catch (error) {
    const repo = process.env[WORKSPACE_REPO_ENV];
    const source = selection
      ? ` (${describePipelineSelection(selection, configuredPipeline)})`
      : "";
    throw new Error(
      `Invalid pipeline configuration${repo ? ` for repository "${repo}"` : ""}${source}: ${(error as Error).message}`,
    );
  }
  console.log(`🧩 Pipeline: ${describePipelineSelection(selection, configuredPipeline)}`);

  const implementationStartedAt = Date.now();
  const session = await runAgentSession(input);
  if (session.kind === "halted") return;
  // Persist the report before commit/verify/auto-review: an interruption in
  // any later phase must still leave resumable implementation state.
  recordCompletedImplementation(input, implementationStartedAt);
  try {
    await new Promise<void>((resolve, reject) => {
      finalizeAgentRun({
        ...session.context,
        pipelineSteps,
        pipelineDir: pipelineDirFor(selection),
        artifactPolicy: configuredPipeline?.artifacts,
        artifactUploader,
        runRepair: async (prompt, label) => {
          const repair = await runAgentSession(input, prompt, label);
          return repair.kind === "complete"
            ? { kind: "complete", stdout: repair.context.stdoutOutput }
            : { kind: "halted" };
        },
        resolve,
        reject,
      });
    });
  } catch (error) {
    if (!(error instanceof UsageLimitError)) {
      recordHaltedImplementation(input, implementationStartedAt, error);
    }
    throw error;
  }
}
