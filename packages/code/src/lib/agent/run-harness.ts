import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import type { StackBase } from "../dependencies/gate";
import { join } from "path";
import type { DeliveryCheckpoint } from "../task/delivery-checkpoint";
import {
  buildHarnessInvocation,
  buildPromptArgs,
  detectIncompleteImplementation,
  detectMaxTurnsReached,
  detectOpenQuestions,
  findMaxTurnsReachedLine,
  resolveExecutablePathWithRetry,
  UsageLimitError,
} from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";
import { taskOutputDir } from "../config/output-dir";
import { loadProjectSettings } from "../config/project-settings";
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
import type { PipelineConfig, ProjectSettings } from "../../types/settings";
import type { Task } from "../../types/task-tracker";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { agentTimeoutMinutes, runAgentProcess } from "./agent-process";
import { completedSummaryBeforeLimit, hasCompleteSummary } from "./completed-before-limit";
import type { AgentProcessExit } from "./agent-process";
import { postIncompleteAttempt, recordAttemptForRetryGate, returnTaskToTodo } from "./session-halt";
import type { ApprovedPlan } from "../code-host/approved-plan-section";
import { finalizeAgentRun } from "./run-harness-finalize";
import { readHeadCommit, readPublishedBranch } from "./run-harness-git";
import type { FinalizeContext } from "./run-harness-git";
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
import { defersTaskRun, throwIfProviderBlocked } from "./provider-block";
import { resolveAgentEffort, resolveAgentModel } from "./model";
import { agentSandboxPolicy, getSandbox } from "./sandbox";
import { harnessSpawnEnv } from "./spawn";
import type { VerifyConfig } from "./verify";
import { runResumableSession } from "./session-resume";
import type { AgentSessionTracker, SessionResumeRequest } from "./session-resume";
import { parseRecordedAgentSession } from "../state/agent-session-record";
import type { AgentUsageStep } from "../state/run-agent-usage";
import type { RecordedAgentSession } from "../state/agent-session-record";
import { withImplementationSummary } from "./implementation-summary";
import { willPostTicketComment } from "./run-delivery-summary-comment";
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
  /**
   * Skip the implementation session and resume delivery: a prior run completed
   * it (`summary` is its report) and was deferred during `step`.
   */
  resumeDelivery?: { step: string; summary: string; checkpoint?: DeliveryCheckpoint };
  /** Model of this one session, instead of the task's (a repair's `fixModel`). */
  sessionModel?: string;
  /** Agent session of a run a usage limit interrupted, for the implementation session to continue. */
  resumeSession?: SessionResumeRequest;
  /** The operator's replies for auto-review prompts; the task file already holds them. */
  operatorReply?: string;
  /** The approved plan the task file asks for; delivery checks and publishes it. */
  approvedPlan?: ApprovedPlan;
}

/** Outcome reason of each way a session halts before delivery. */
const HALT_REASONS = {
  maxTurns: "agent reached the max turns limit; handed back to a human",
  openQuestions: "agent needs input to continue; handed back to a human",
  incomplete: "implementation incomplete; handed back to a human",
};

export type AgentSessionResult =
  | { kind: "halted"; reason: string }
  | { kind: "complete"; context: Omit<FinalizeContext, "resolve" | "reject" | "pipelineDir"> };

/**
 * Fill the defaults a session and its delivery share, so both read one
 * normalized option set.
 *
 * @param input - Implementation run inputs as the caller passed them
 */
function withSessionDefaults(input: RunAgentHarnessOptions) {
  return {
    ...input,
    maxTurns: input.maxTurns ?? 500,
    enableGit: input.enableGit ?? true,
    createPr: input.createPr ?? false,
    allowNoChanges: input.allowNoChanges ?? false,
    prTargetBranch: input.prTargetBranch ?? "main",
    skipComments: input.skipComments ?? false,
    hookRetries: input.hookRetries ?? 10,
    autoReview: input.autoReview ?? false,
    autoReviewIterations: input.autoReviewIterations ?? DEFAULT_AUTO_REVIEW_ITERATIONS,
    isPlanRetry: input.isPlanRetry ?? false,
    prTargetBranchExplicit: input.prTargetBranchExplicit ?? false,
  };
}

/**
 * Run the main agent harness implementation session for a formatted task.
 *
 * @param input - Implementation run inputs
 * @param sessionTracker - Session id bookkeeping, for a session that may be resumed later
 */
export async function runAgentSession(
  input: RunAgentHarnessOptions,
  promptOverride?: string,
  label = "implementation",
  sessionTracker?: AgentSessionTracker,
  step: AgentUsageStep = "implement",
): Promise<AgentSessionResult> {
  const options = withSessionDefaults(input);
  const {
    taskFile,
    harness,
    executablePath,
    maxTurns,
    taskKey,
    taskSummary,
    enableGit,
    task,
    tracker,
    skipComments,
    gitAuthor,
  } = options;
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the run.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    displayName: harness.displayName,
  });
  // A host without a git identity: agents get the one commits will use
  // (`utils/git-identity.ts`), for commits they make themselves.
  if (enableGit && !gitAuthor) await primeAgentCommitIdentity(process.cwd());

  // Check if task file exists
  if (!existsSync(taskFile)) {
    throw new Error(`Task file not found: ${taskFile}`);
  }

  // Load project settings
  const projectSettings = loadProjectSettings();

  // Read the task content
  const taskContent = readFileSync(taskFile, "utf8");

  const timeoutMinutes = agentTimeoutMinutes();

  const model = options.sessionModel ?? resolveAgentModel(harness.name);
  const effort = resolveAgentEffort();
  const { args: agentArgs, env: agentEnv } = await buildHarnessInvocation(harness, resolvedPath, {
    maxTurns,
    skipPermissions: true,
    workingDir: process.cwd(),
    model,
    effort,
    ...sessionTracker?.runOptions(),
  });
  console.log(`🚀 Launching ${harness.displayName}...`);
  console.log(`   Command: ${executablePath} ${agentArgs.join(" ")}`);
  console.log(`   Input: ${taskFile}`);
  console.log(`   Timeout: ${timeoutMinutes} minutes`);
  console.log(`   Output: All ${harness.displayName} output will be displayed below in real-time`);
  console.log("\n" + "=".repeat(60));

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
    ...buildPromptArgs(
      harness,
      withImplementationSummary(promptOverride ?? taskContent, {
        postsTicketComment: willPostTicketComment(options),
      }),
    ),
  ];
  const runStartedAt = Date.now();
  const exit = await runAgentProcess(
    {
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
    },
    {
      harness,
      call: { step, model, effort },
      timeoutMinutes,
      echo: true,
      completedOutput: completedSummaryBeforeLimit,
      completeResult: hasCompleteSummary,
    },
  );
  sessionTracker?.observe(exit);

  const {
    code,
    stdout: stdoutOutput,
    stderr: stderrOutput,
  } = throwOnAgentFailure(exit, {
    harness,
    executablePath,
    oomBefore,
    runStartedAt,
  });
  const halt: SessionHalt = { taskKey, taskSummary, task, tracker, skipComments, projectSettings };

  if (detectMaxTurnsReached(stdoutOutput, stderrOutput, harness.supportsMaxTurns === true)) {
    await haltOnMaxTurns(halt, stdoutOutput, stderrOutput);
    // Return instead of throwing to allow batch processing to continue
    return { kind: "halted", reason: HALT_REASONS.maxTurns };
  }

  if (code !== 0) {
    const failureDetail = describeAgentExitFailure(stdoutOutput, stderrOutput);
    console.log(`❌ Agent exited with non-zero code ${code}`);
    if (failureDetail) {
      console.log(`   Reason: ${failureDetail}`);
    }
    console.log("   No JIRA comment will be posted due to execution failure");
    throw tagOutcomeClass(
      new Error(`Agent exited with code ${code}${failureDetail ? `: ${failureDetail}` : ""}`),
      "agent",
    );
  }

  const haltReason = await haltOnUnfinishedWork(halt, stdoutOutput);
  if (haltReason) return { kind: "halted", reason: haltReason };

  return {
    kind: "complete",
    context: {
      ...options,
      headBeforeRun,
      startedBranch,
      publishedBeforeRun,
      taskContent,
      stdoutOutput,
      projectSettings,
    },
  };
}

/**
 * The session result of a delivery resumed after a usage limit: no agent runs,
 * the prior run's report stands in for its output, and `HEAD` as checked out
 * now is the baseline.
 */
async function resumedSession(
  input: RunAgentHarnessOptions,
  resume: NonNullable<RunAgentHarnessOptions["resumeDelivery"]>,
): Promise<AgentSessionResult> {
  const options = withSessionDefaults(input);
  console.log(
    `\n♻️  Implementation completed before the run was deferred; resuming delivery at '${resume.step}'`,
  );
  if (options.enableGit && !options.gitAuthor) await primeAgentCommitIdentity(process.cwd());
  if (options.taskKey) {
    // Rewritten so the report counts as this run's (summary files are read by mtime).
    const taskDir = taskOutputDir(options.taskKey);
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, "implementation-summary.md"), resume.summary, "utf8");
  }
  return {
    kind: "complete",
    context: {
      ...options,
      resumeFromStep: resume.step,
      resumeCheckpoint: resume.checkpoint,
      headBeforeRun: await readHeadCommit(),
      startedBranch: options.enableGit
        ? ((await Utils.getCurrentBranch()) ?? undefined)
        : undefined,
      publishedBeforeRun: options.enableGit ? await readPublishedBranch() : undefined,
      taskContent: readFileSync(options.taskFile, "utf8"),
      stdoutOutput: resume.summary,
      projectSettings: loadProjectSettings(),
    },
  };
}

/**
 * Throw for an agent process that did not run to a classifiable exit: it
 * could not be spawned, timed out, hit a usage limit, was killed at the job
 * memory cap, or never started (sandbox denial, mise shim failure). Anything
 * else, including other non-zero exits, is returned for the session to judge.
 *
 * @param exit - How the agent process ended
 * @param run - Harness and the pre-spawn snapshots the checks compare against
 */
function throwOnAgentFailure(
  exit: AgentProcessExit,
  run: {
    harness: AgentHarness;
    executablePath: string;
    oomBefore: ReturnType<typeof jobMemoryOomSnapshot>;
    runStartedAt: number;
  },
): Extract<AgentProcessExit, { kind: "exited" }> {
  const { harness, executablePath } = run;
  if (exit.kind === "spawn_error") {
    if (exit.error.code === "ENOENT") {
      throw new HarnessUnavailableError(
        `${harness.displayName} CLI not found at: ${executablePath}\nPlease install ${harness.displayName} or specify the correct path with --agent-path`,
        { harnessName: harness.name },
      );
    }
    throw new Error(`Failed to run ${harness.displayName}: ${exit.error.message}`);
  }

  console.log("\n" + "=".repeat(60));

  if (exit.kind === "timed_out") {
    console.log(`⏰ ${harness.displayName} timed out after ${exit.timeoutMinutes} minutes`);
    throw tagOutcomeClass(
      new Error(`${harness.displayName} timed out after ${exit.timeoutMinutes} minutes`),
      "agent",
    );
  }

  // A usage/rate limit is account-global — abort the batch rather than
  // treating this task as a normal failure (every other task would fail too).
  if (exit.kind === "usage_limited") {
    const usage = exit.usage;
    console.log(
      `\n⏳ ${harness.displayName} hit a usage limit${
        usage.resetsAt ? ` (resets ${usage.resetsAt})` : ""
      }`,
    );
    if (usage.matchedLine) {
      console.log(`   Matched output: ${usage.matchedLine}`);
    }
    throw new UsageLimitError(usage.resetsAt, usage.period, usage.source);
  }

  if (exit.code === 0) return exit;

  throwIfProviderBlocked(harness, {
    exitCode: exit.code,
    stdout: exit.stdout,
    stderr: exit.stderr,
    events: exit.events,
  });

  // The agent (or a test it started) was killed at the job memory cap:
  // the most actionable reason. A zero exit means the agent handled it.
  if (jobMemoryExceededSince(run.oomBefore)) {
    const reason = jobMemoryLimitReason();
    console.error(`\n🛑 ${harness.displayName}: ${reason}`);
    throw tagOutcomeClass(new Error(reason), "agent");
  }

  // A sandbox denial, mise shim failure, or missing binary means the
  // harness never started. Surface it as a harness problem so the
  // worker can fail over/defer instead of burning a task attempt.
  const startupFailure = detectHarnessStartupFailure({
    exitCode: exit.code,
    stdout: exit.stdout,
    stderr: exit.stderr,
    durationMs: Date.now() - run.runStartedAt,
    events: exit.events,
  });
  if (startupFailure) {
    console.log(`\n🛠️  ${harness.displayName} could not start: ${startupFailure.reason}`);
    throw new HarnessUnavailableError(
      `${harness.displayName} (${executablePath}) could not start: ${startupFailure.reason}`,
      { harnessName: harness.name },
    );
  }
  return exit;
}

/** Ticket context a halted session reports to. */
interface SessionHalt {
  taskKey?: string;
  taskSummary?: string;
  task?: Task;
  tracker?: TaskTrackerClient;
  skipComments: boolean;
  projectSettings: ProjectSettings | null;
}

/** Save and report a run that stopped at the harness's max-turns limit. */
async function haltOnMaxTurns(halt: SessionHalt, stdout: string, stderr: string): Promise<void> {
  console.log("⚠️  Agent reached maximum turns limit without completing the task");
  console.log("   The task may be too complex or require more turns to complete");
  console.log("   Consider breaking it into smaller tasks or increasing the max-turns limit");
  const matchedLine = findMaxTurnsReachedLine(stdout, stderr);
  if (matchedLine) {
    console.log(`   Matched output: ${matchedLine}`);
  }

  // Save incomplete implementation for analysis
  const { taskKey, task, tracker, skipComments, projectSettings } = halt;
  // The diagnostic can arrive on stderr alone; the run still needs its report.
  const report = stdout.trim() ? stdout : (matchedLine ?? HALT_REASONS.maxTurns);
  if (taskKey) {
    try {
      const summaryFile = join(taskOutputDir(taskKey), "implementation-summary-incomplete.md");
      writeFileSync(summaryFile, report, "utf8");
      console.log(`\n💾 Saved incomplete implementation to: ${summaryFile}`);

      if (tracker && !skipComments && task) {
        await postIncompleteAttempt({ ...halt, taskKey, task, tracker }, report);
      }
      if (tracker && !skipComments && projectSettings) {
        await returnTaskToTodo({ taskKey, task, tracker }, projectSettings, "max turns reached");
      }
    } catch (saveError) {
      console.warn(`⚠️  Failed to save implementation summary: ${saveError}`);
    }
  }

  console.log("\n⏭️  Skipping commit and moving to next task (if any)...");
}

/**
 * Save the report of a zero-exit run, then halt it when the output shows
 * incomplete work or open questions for the user.
 *
 * @returns The halt reason, or undefined when the session completed
 */
async function haltOnUnfinishedWork(
  halt: SessionHalt,
  stdout: string,
): Promise<string | undefined> {
  const { taskKey, task, tracker, skipComments, projectSettings } = halt;
  // Even if exit code is 0, check if Agent actually completed meaningful work.
  // Only inspect stdout: stderr often contains transient "Error:" lines from
  // recovered tool failures (especially with Cursor CLI).
  const { incomplete, reasons } = detectIncompleteImplementation(stdout);

  // Save implementation summary to task directory (even if incomplete for analysis)
  if (taskKey && stdout.trim()) {
    try {
      const summaryFile = join(
        taskOutputDir(taskKey),
        incomplete || detectOpenQuestions(stdout).awaitingInput
          ? "implementation-summary-incomplete.md"
          : "implementation-summary.md",
      );
      // A late background-task notification can append a reply after
      // the report; the saved report ends at the summary block.
      writeFileSync(summaryFile, trimAfterFinalReport(stdout), "utf8");
      console.log(`\n💾 Saved implementation summary to: ${summaryFile}`);
    } catch (saveError) {
      console.warn(`⚠️  Failed to save implementation summary: ${saveError}`);
    }
  }

  if (incomplete) {
    console.log("⚠️  Agent execution completed but appears to be incomplete or failed");
    console.log(`   Reasons: ${reasons.join("; ")}`);
    console.log("   Check the output above for specific issues");
    console.log("\n⏭️  Skipping commit and moving to next task (if any)...");

    if (tracker && !skipComments && taskKey && stdout.trim() && task) {
      await postIncompleteAttempt({ ...halt, taskKey, task, tracker }, stdout);
    }
    if (tracker && !skipComments && taskKey && projectSettings) {
      await returnTaskToTodo(
        { taskKey, task, tracker },
        projectSettings,
        "incomplete implementation",
      );
    }
    // Don't commit or continue processing when implementation is incomplete
    return HALT_REASONS.incomplete;
  }
  console.log("✅ Agent execution completed successfully");

  return (await haltOnOpenQuestions(halt, stdout)) ? HALT_REASONS.openQuestions : undefined;
}

/**
 * Halt a run whose agent finished by asking the user questions instead of
 * implementing, and post the questions on the ticket.
 *
 * @returns True when the session halted
 */
async function haltOnOpenQuestions(halt: SessionHalt, stdout: string): Promise<boolean> {
  const { taskKey, task, tracker, skipComments } = halt;
  // Agent finished by asking the user questions instead of implementing.
  // Committing here would ship an answer nobody gave, so surface the
  // questions and stop before the git/PR flow.
  const openQuestions = detectOpenQuestions(stdout);
  if (!openQuestions.awaitingInput) return false;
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
      // Otherwise the next poll re-runs the ticket and asks again.
      if (task) recordAttemptForRetryGate({ taskKey, task, tracker });
    } catch (commentError) {
      console.warn(`⚠️  Failed to post questions comment: ${commentError}`);
    }
  }
  console.log("\n⏭️  Skipping commit and PR until the questions are answered...");
  return true;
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
 * @param session - The agent CLI's session, when its id is known
 */
function recordCompletedImplementation(
  input: RunAgentHarnessOptions,
  startedAt: number,
  session: RecordedAgentSession | undefined,
): void {
  const taskDir = input.taskKey ? taskOutputDir(input.taskKey) : undefined;
  if (!taskDir) return;
  const { incomplete, report, briefing } = readImplementationReport(taskDir, startedAt);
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
      ...(briefing === undefined ? {} : { briefing }),
      ...(session === undefined ? {} : { session }),
    },
  });
}

/** Report and agent duration from an already-recorded implementation stage. */
function recordedImplementation(): { report?: string; briefing?: string; durationMs?: number } {
  const detail = latestRunStage("implementation")?.detail;
  if (!detail) return {};
  try {
    const parsed = JSON.parse(detail) as {
      report?: unknown;
      briefing?: unknown;
      durationMs?: unknown;
    };
    return {
      ...(typeof parsed.report === "string" && parsed.report.trim()
        ? { report: parsed.report }
        : {}),
      ...(typeof parsed.briefing === "string" ? { briefing: parsed.briefing } : {}),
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
 * Deferred runs (usage limit, provider network block) are not corrected: the
 * agent did complete its implementation and the branch remains genuinely
 * resumable after the harness resumes.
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
  const taskDir = input.taskKey ? taskOutputDir(input.taskKey) : undefined;
  if (!taskDir || !hasRunStage("implementation")) return;
  const fresh = readImplementationReport(taskDir, startedAt);
  const recorded = recordedImplementation();
  const session = parseRecordedAgentSession(latestRunStage("implementation")?.detail);
  // The briefing belongs to the report it was cut from.
  const { report: preservedReport, briefing } = fresh.report === undefined ? recorded : fresh;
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
      ...(briefing === undefined ? {} : { briefing }),
      ...(session === undefined ? {} : { session }),
      deliveryError: reason,
    },
  });
}

/**
 * Run implementation and deliver it when the agent completed meaningful work.
 *
 * @returns The halt reason when the session stopped before delivery
 */
export async function runAgentHarness(input: RunAgentHarnessOptions): Promise<string | undefined> {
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
  const { result: session, session: agentSession } = input.resumeDelivery
    ? { result: await resumedSession(input, input.resumeDelivery), session: undefined }
    : await runResumableSession({
        harness: input.harness,
        resume: input.resumeSession,
        startedAt: implementationStartedAt,
        run: (tracker, prompt) => runAgentSession(input, prompt, "implementation", tracker),
      });
  if (session.kind === "halted") return session.reason;
  // Persist the report before commit/verify/auto-review: an interruption in
  // any later phase must still leave resumable implementation state.
  recordCompletedImplementation(input, implementationStartedAt, agentSession);
  try {
    await new Promise<void>((resolve, reject) => {
      finalizeAgentRun({
        ...session.context,
        pipelineSteps,
        pipelineDir: pipelineDirFor(selection),
        artifactPolicy: configuredPipeline?.artifacts,
        artifactUploader,
        runRepair: async (prompt, label, step, model) => {
          const repairInput = model ? { ...input, sessionModel: model } : input;
          const repair = await runAgentSession(repairInput, prompt, label, undefined, step);
          return repair.kind === "complete"
            ? { kind: "complete", stdout: repair.context.stdoutOutput }
            : { kind: "halted" };
        },
        resolve,
        reject,
      });
    });
  } catch (error) {
    if (!defersTaskRun(error)) {
      recordHaltedImplementation(input, implementationStartedAt, error);
    }
    throw error;
  }
  return undefined;
}
