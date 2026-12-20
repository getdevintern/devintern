import { VERDICT_DISALLOWED_TOOLS } from "./verdict-delivery";
import { CiFixNoChangesError } from "./ci-fix-no-changes-error";
import { createReviewAdapter } from "../code-host/review-provider-factory";
import { assertCurrentGitLabOrigin } from "../code-host/change-origin";
/**
 * Address Review Command
 *
 * Manually address PR review feedback by fetching comments and running an AI agent.
 */

import {
  detectMaxTurnsReached,
  classifyHarnessLimit,
  createUsageLimitIdleWatch,
  resolveHarness,
  spawnAgent,
  reapTree,
  resolveExecutablePathWithRetry,
  UsageLimitError,
} from "@devintern/agent-harness";
import { readFileSync } from "fs";
import {
  buildHeadlessAgentInvocation,
  harnessSpawnEnv,
  HEADLESS_AGENT_STDIO,
} from "../agent/spawn";
import { resolveAgentEffort, resolveAgentModel } from "../agent/model";
import { parseChangeRequestUrl } from "../code-host/index";
import { agentSandboxPolicy, getSandbox } from "../agent/sandbox";
import { shouldEchoAgentOutput } from "../observability/child-output";
import { createHarnessLogSink } from "../observability/harness-logs";
import { redactSecrets, stripAnsi } from "../observability/worker-logs";
import { beginRun, currentRunStep, endRun, recordRunStage } from "../state/run-recorder";
import type { RunOrigin } from "../state/run-recorder";
import { failureFromError, tagOutcomeClass } from "../state/run-outcome";
import { formatCiFixPrompt, formatReviewPrompt } from "./formatter";
import type { CiFailureFeedback } from "./formatter";
import type { MentionTrigger } from "./mention-trigger";
import { GIT_CLEAN_ARGS, Utils } from "../utils";
import {
  hasUncommittedWork,
  realWorkHiddenFromGit,
  switchBackKeepingWork,
} from "../utils/git-stage";
import { PrHeadMovedError, WorktreeBusyError } from "../worker/usage-limit-protocol";
import { restoreWorktreeGitIdentity, setWorktreeGitIdentity } from "../utils/worktree-setup";
import type { GitIdentityRestore } from "../utils/worktree-setup";
import { isCommitAlreadyComplete, runAgentHarnessToFixGitHook } from "../agent/git-hook-fixer";
import { withAgentGitHubToken } from "../code-host/github/auth";
import type { PushFixLease } from "../agent/git-hook-fixer";
import { readPublishedBranch } from "../agent/run-harness-git";
import { trackHarnessQuota } from "../worker/quota-report";

export interface AddressReviewOptions {
  noPush?: boolean;
  noReply?: boolean;
  verbose?: boolean;
  /** Internal worker mode: fix the failures described in this JSON file. */
  ciFeedbackPath?: string;
  /** Internal worker guard: refuse stale feedback after the MR head moves. */
  expectedHeadSha?: string;
  /**
   * Internal worker mode: what triggered this run. An @mention comment is
   * GitHub only; typed feedback also applies to GitLab MRs.
   */
  mention?: MentionTrigger;
}

function readCiFeedbackFile(filePath: string): CiFailureFeedback {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as CiFailureFeedback;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.failures)) {
    throw new Error(`Invalid CI feedback file: ${filePath}`);
  }
  return parsed;
}

/**
 * Outcome of one review/CI-fix agent run.
 *
 * `failureReason` carries the harness outcome that explains `success: false`.
 * The generic "agent failed" exception used to drop this detail, so a spawn
 * error such as `E2BIG: argument list too long` reached error tracking with no
 * actionable cause.
 */
export interface AgentRunResult {
  success: boolean;
  /** Combined stdout + stderr (stderr appended), for logs and failure reasons. */
  output: string;
  /**
   * The agent's stdout alone. Callers that parse the agent's final answer
   * must use this: stderr can carry a transcript echoing the prompt.
   */
  stdout?: string;
  maxTurnsReached?: boolean;
  /** Why the run failed; absent on success and on the max-turns path. */
  failureReason?: string;
}

/**
 * Explain why an agent run did not succeed, if it did not.
 *
 * Precedence matters: a timed-out run is also killed by a signal, and a
 * max-turns run also exits non-zero, so the most specific cause wins.
 *
 * @param outcome - Exit code (null when killed by a signal) plus run flags
 * @returns The failure reason, or undefined when the run succeeded
 */
export function classifyAgentFailure(outcome: {
  code: number | null;
  timedOut: boolean;
  maxTurnsReached: boolean;
  timeoutMinutes: number;
}): string | undefined {
  const { code, timedOut, maxTurnsReached, timeoutMinutes } = outcome;
  if (code === 0 && !maxTurnsReached && !timedOut) return undefined;
  if (timedOut) return `timed out after ${timeoutMinutes} minutes`;
  if (maxTurnsReached) return "reached max turns limit";
  if (code === null) return "agent process was terminated by a signal";
  return `exited with code ${code}`;
}

/**
 * Run the configured agent harness to address review feedback.
 *
 * @param prompt - Full review prompt sent to the agent via argv (`-p` / positional)
 * @param workDir - Git working directory for the agent process
 * @param verbose - When true, log command and timeout details
 * @param log - Transcript label and origin; defaults to an `address-review` task spawn
 * @returns Whether the agent succeeded, its combined output, and failure details
 */
export async function runAgent(
  prompt: string,
  workDir: string,
  verbose: boolean,
  log: { label?: string; origin?: RunOrigin; verdict?: boolean } = {},
): Promise<AgentRunResult> {
  const { harness, path: executablePath } = resolveHarness();
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the review.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    cwd: workDir,
    displayName: harness.displayName,
  });

  return new Promise((resolve, reject) => {
    (async () => {
      // Use high default like regular development (500 turns)
      const maxTurns = parseInt(process.env.CLAUDE_MAX_TURNS || "500", 10);

      const timeoutMinutes = parseInt(process.env.AGENT_HARNESS_TIMEOUT_MINUTES || "60", 10);
      const runOptions = {
        maxTurns,
        skipPermissions: true,
        workingDir: workDir,
        model: resolveAgentModel(harness.name),
        effort: resolveAgentEffort(),
        ...(log.verdict ? { disallowedTools: VERDICT_DISALLOWED_TOOLS } : {}),
      };
      const { args: agentArgs, env: agentEnv } = await buildHeadlessAgentInvocation(
        harness,
        resolvedPath,
        prompt,
        runOptions,
      );

      if (verbose) {
        console.log(`   Command: ${resolvedPath} ${agentArgs.join(" ")}`);
        console.log(`   Timeout: ${timeoutMinutes} minutes`);
      }

      let stdoutOutput = "";
      let stderrOutput = "";
      let timedOut = false;

      const logSink = createHarnessLogSink({
        harness,
        label: log.label ?? "address-review",
        ...(log.origin ? { origin: log.origin } : {}),
        cwd: workDir,
        command: [resolvedPath, ...agentArgs],
      });
      const echoAgent = shouldEchoAgentOutput(logSink !== undefined);

      const {
        child: agent,
        cleanup: sandboxCleanup,
        run,
      } = await spawnAgent(
        await withAgentGitHubToken({
          taskEvents: harness,
          resolvedPath,
          args: agentArgs,
          spawnOptions: {
            cwd: workDir,
            stdio: HEADLESS_AGENT_STDIO,
            env: harnessSpawnEnv(agentEnv),
          },
          sandbox: await getSandbox(harness.name),
          policy: agentSandboxPolicy(),
          sink: logSink,
        }),
      );

      const stopQuotaWatch = trackHarnessQuota(harness, run);
      const idleWatch = createUsageLimitIdleWatch(harness, () => reapTree(agent, "SIGTERM"));

      const timeout = setTimeout(
        () => {
          timedOut = true;
          console.error(
            `\n⏰ ${harness.displayName} process timed out after ${timeoutMinutes} minutes, killing...`,
          );
          reapTree(agent, "SIGTERM");
          setTimeout(() => {
            if (!agent.killed) {
              reapTree(agent, "SIGKILL");
            }
            sandboxCleanup().catch(() => {});
          }, 10_000);
        },
        timeoutMinutes * 60 * 1000,
      );

      if (agent.stdout) {
        agent.stdout.on("data", (data: Buffer) => {
          const text = data.toString();
          stdoutOutput += text;
          idleWatch.onOutput("stdout", stdoutOutput);
          if (echoAgent) process.stdout.write(text);
        });
      }

      if (agent.stderr) {
        agent.stderr.on("data", (data: Buffer) => {
          const text = data.toString();
          stderrOutput += text;
          idleWatch.onOutput("stderr", stderrOutput);
          if (echoAgent) process.stderr.write(text);
        });
      }

      agent.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timeout);
        idleWatch.dispose();
        stopQuotaWatch();
        sandboxCleanup().catch(() => {});
        resolve({
          success: false,
          output: `Failed to run ${harness.displayName}: ${error.message}`,
          stdout: stdoutOutput,
          failureReason: `failed to run ${harness.displayName}: ${error.message}`,
        });
      });

      agent.on("close", (code: number | null) => {
        clearTimeout(timeout);
        idleWatch.dispose();
        stopQuotaWatch();
        sandboxCleanup().catch(() => {});
        const events = run?.events();
        const usage = classifyHarnessLimit(harness, {
          exitCode: code,
          stdout: stdoutOutput,
          stderr: stderrOutput,
          ...(events ? { events } : {}),
        });
        if (usage.limited && !timedOut) {
          reject(new UsageLimitError(usage.resetsAt, usage.period, usage.source));
          return;
        }
        const maxTurnsReached = detectMaxTurnsReached(
          stdoutOutput,
          stderrOutput,
          harness.supportsMaxTurns === true,
        );
        const output = stdoutOutput + stderrOutput;
        const success = code === 0 && !maxTurnsReached && !timedOut;
        const failureReason = classifyAgentFailure({
          code,
          timedOut,
          maxTurnsReached,
          timeoutMinutes,
        });

        resolve({
          success,
          output: timedOut ? output + `\n\nTimed out after ${timeoutMinutes} minutes` : output,
          stdout: stdoutOutput,
          maxTurnsReached,
          ...(failureReason ? { failureReason } : {}),
        });
      });
    })().catch((error) => {
      if (error instanceof UsageLimitError) {
        reject(error);
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      resolve({
        success: false,
        output: `Failed to run ${harness.displayName}: ${detail}`,
        stdout: "",
        failureReason: `failed to run ${harness.displayName}: ${detail}`,
      });
    });
  });
}

type ReviewAdapter = Awaited<ReturnType<typeof createReviewAdapter>>;
type ChangeRequest = ReviewAdapter["change"];
type GitAuthor = ReviewAdapter["gitAuthor"];
type AgentHarness = ReturnType<typeof resolveHarness>["harness"];

/**
 * Build the agent prompt and record the run's start. Returns null when there is
 * no feedback to address (the caller stops without failing).
 */
async function prepareReviewPrompt(
  adapter: ReviewAdapter,
  pr: ChangeRequest,
  repoSlug: string,
  prUrl: string,
  prNumber: number,
  ciFeedback: CiFailureFeedback | undefined,
): Promise<{ prompt: string; commitSummary: string } | null> {
  if (ciFeedback) {
    if (ciFeedback.failures.length === 0) {
      throw new Error("CI feedback contains no failing checks.");
    }
    console.log(
      `\n🤖 CI failure mode: fixing ${ciFeedback.failures.length} failing check(s) ` +
        `(${ciFeedback.failures.map((failure) => failure.name).join(", ")})`,
    );
    beginRun({
      origin: "ci_fix",
      repo: repoSlug,
      prNumber,
      prUrl,
      branch: pr.head.ref,
      harness: resolveHarness({ warnDeprecated: false }).harness.name,
    });
    recordRunStage("change_request", {
      status: "succeeded",
      summary: `fixing ${ciFeedback.failures.length} failing check(s) on ${pr.head.ref}`,
      detail: { failures: ciFeedback.failures, hasLogs: Boolean(ciFeedback.logs) },
    });
    return {
      prompt: formatCiFixPrompt({
        ...ciFeedback,
        repository: ciFeedback.repository || repoSlug,
        prTitle: pr.title,
        branch: pr.head.ref,
      }),
      commitSummary: "Fix CI failures",
    };
  }

  const selection = await adapter.loadFeedback();
  if (!selection) return null;
  beginRun({
    origin: "pr_mention",
    repo: repoSlug,
    prNumber,
    prUrl,
    branch: pr.head.ref,
    harness: resolveHarness({ warnDeprecated: false }).harness.name,
    ...(selection.dashboardRequest
      ? {
          dashboardProposalId: selection.dashboardRequest.proposalId,
          ...(selection.dashboardRequest.chatId
            ? { dashboardChatId: selection.dashboardRequest.chatId }
            : {}),
          ...(selection.dashboardRequest.actor
            ? { dashboardActor: selection.dashboardRequest.actor }
            : {}),
        }
      : {}),
  });
  recordRunStage("change_request", {
    status: "succeeded",
    summary: selection.stageSummary,
    detail: selection.stageDetail,
  });
  return {
    prompt: formatReviewPrompt(selection.feedback),
    commitSummary: `Address review feedback from ${selection.feedback.reviewer}`,
  };
}

/**
 * Point the worktree's git identity at the bot author. The identity goes to
 * the worktree's own config, so parallel PR jobs on the repository never
 * write (or restore over) each other's shared config.
 */
async function configureBotGitAuthor(
  workDir: string,
  gitAuthor: GitAuthor | undefined,
  verbose: boolean,
): Promise<GitIdentityRestore | null> {
  if (!gitAuthor) return null;
  const restore = await setWorktreeGitIdentity(workDir, gitAuthor, { verbose });
  if (verbose) {
    console.log(`   Set git config to bot author: ${gitAuthor.name} <${gitAuthor.email}>`);
  }
  return restore;
}

/** Switch back to the PR branch if the agent drifted off it, stashing if needed. */
async function ensureOnPrBranch(workDir: string, prBranch: string): Promise<void> {
  const currentBranch = await Utils.getCurrentBranch(workDir);
  if (!currentBranch || currentBranch === prBranch) {
    return;
  }
  console.warn(
    `⚠️  Agent switched from '${prBranch}' to '${currentBranch}' during execution, switching back...`,
  );
  const switched = switchBackKeepingWork(workDir, prBranch);
  if (switched.stashed && !switched.restored) {
    console.warn(
      `⚠️  Could not re-apply uncommitted work; it is still in 'git stash list': ${switched.error}`,
    );
  }
  if (!switched.success) {
    console.error(`❌ Failed to switch back to branch '${prBranch}': ${switched.error}`);
    throw new Error(`Failed to switch back to branch '${prBranch}'`);
  }
  console.log(`✅ Switched back to '${prBranch}'`);
}

/**
 * What DevIntern must commit itself after the agent ran.
 *
 * Normally only when the agent committed nothing. But the worktree's sandbox
 * excludes file hides real new files at paths like `.claude/skills/` or
 * `.mcp.json` from the agent's own `git add -A`, so even after the agent
 * committed, any it left behind are committed (`hidden`).
 *
 * @param workDir - Review worktree
 * @param hasUnpushed - The agent made commits of its own
 * @param hasUncommitted - Real uncommitted work remains (`hasUncommittedWork`)
 */
export function leftoverToCommit(
  workDir: string,
  hasUnpushed: boolean,
  hasUncommitted: boolean,
): { kind: "none" } | { kind: "uncommitted" } | { kind: "hidden"; paths: string[] } {
  if (!hasUncommitted) return { kind: "none" };
  if (!hasUnpushed) return { kind: "uncommitted" };
  const hidden = realWorkHiddenFromGit(workDir);
  if (!hidden.success || hidden.paths.length === 0) return { kind: "none" };
  return { kind: "hidden", paths: hidden.paths };
}

/** Commit uncommitted agent changes, retrying through fixable git-hook failures. */
async function commitWithHookRetry(params: {
  workDir: string;
  prNumber: number;
  commitSummary: string;
  verbose: boolean;
  gitAuthor: GitAuthor | undefined;
  hookRetries: number;
  harness: AgentHarness;
  executablePath: string;
  maxTurns: number;
  prBranch: string;
}): Promise<void> {
  let commitAttempt = 0;
  let commitSuccess = false;

  while (commitAttempt <= params.hookRetries && !commitSuccess) {
    commitAttempt++;
    const commitResult = await Utils.commitChanges(`PR-${params.prNumber}`, params.commitSummary, {
      verbose: params.verbose,
      author: params.gitAuthor,
      cwd: params.workDir,
    });

    if (commitResult.success) {
      console.log("✅ Changes committed successfully");
      commitSuccess = true;
      break;
    }

    if (commitResult.hookError && commitAttempt <= params.hookRetries) {
      console.log(`\n⚠️  Git hook failed (attempt ${commitAttempt}/${params.hookRetries + 1})`);
      const fixed = await runAgentHarnessToFixGitHook(
        "commit",
        params.harness,
        params.executablePath,
        params.maxTurns,
        { cwd: params.workDir, expectedBranch: params.prBranch },
      );
      if (fixed) {
        if (await isCommitAlreadyComplete(params.workDir)) {
          console.log("✅ Commit already completed during hook fix");
          commitSuccess = true;
          break;
        }
        console.log(`\n🔄 Retrying commit after ${params.harness.displayName} fixed the issues...`);
        continue;
      }
      console.log("\n❌ Could not fix git hook errors automatically");
      break;
    }

    if (commitAttempt > params.hookRetries) {
      console.log(`\n❌ Max retries (${params.hookRetries}) exceeded for git hook fixes`);
    }
    console.error(`\n❌ Failed to commit changes: ${commitResult.message}`);
    // A commit only fails on a hook (lint, tests) or the agent's tree; the
    // hook output must not read as an environment problem.
    throw tagOutcomeClass(new Error(`Commit failed: ${commitResult.message}`), "agent", {
      definite: commitResult.hookError !== undefined,
    });
  }

  if (!commitSuccess) {
    throw tagOutcomeClass(new Error("Failed to commit changes after retries"), "agent");
  }
}

/** Push the review fix, letting the agent repair a failing pre-push hook. Exported for tests. */
export async function pushWithHookRetry(params: {
  workDir: string;
  verbose: boolean;
  hookRetries: number;
  harness: AgentHarness;
  executablePath: string;
  maxTurns: number;
  prBranch: string;
  /** PR branch and commit recorded before the agent ran, so a rebase can be published. */
  lease?: PushFixLease;
}): Promise<void> {
  let pushAttempt = 0;
  let pushSuccess = false;

  while (pushAttempt <= params.hookRetries && !pushSuccess) {
    pushAttempt++;
    const pushResult = await Utils.pushCurrentBranch({
      verbose: params.verbose,
      cwd: params.workDir,
      expectedBranch: params.prBranch,
      lease: params.lease,
    });

    if (pushResult.success) {
      console.log("✅ Changes pushed successfully");
      pushSuccess = true;
      break;
    }

    if (pushResult.hookError && pushAttempt <= params.hookRetries) {
      console.log(
        `\n⚠️  Git pre-push hook failed (attempt ${pushAttempt}/${params.hookRetries + 1})`,
      );
      const fixed = await runAgentHarnessToFixGitHook(
        "push",
        params.harness,
        params.executablePath,
        params.maxTurns,
        { cwd: params.workDir, expectedBranch: params.prBranch, lease: params.lease },
      );
      if (fixed) {
        console.log(
          `\n🔄 Retrying push after ${params.harness.displayName} fixed and amended the commit...`,
        );
        continue;
      }
      console.log("\n❌ Could not fix git pre-push hook errors automatically");
      break;
    }

    if (pushAttempt > params.hookRetries) {
      console.log(`\n❌ Max retries (${params.hookRetries}) exceeded for git hook fixes`);
    }
    console.error(`\n❌ Failed to push changes: ${pushResult.message}`);
    const error = new Error(`Push failed: ${pushResult.message}`);
    // A server-side refusal (token scope, branch protection) is the setup.
    if (pushResult.remoteRejection) {
      throw tagOutcomeClass(error, "environment", { definite: true });
    }
    // `hookError` is set for every push failure but divergence; only a repo
    // with a pre-push hook can have had the hook (the agent's work) reject it.
    if (pushResult.hookError && (await Utils.hasPrePushHook(params.workDir))) {
      throw tagOutcomeClass(error, "agent", { definite: true });
    }
    throw error;
  }

  if (!pushSuccess) {
    throw new Error("Failed to push changes after retries");
  }
}

/** Remove untracked files left behind by linters/tools/agent. */
async function cleanupUntrackedFiles(workDir: string, verbose: boolean): Promise<void> {
  const statusResult = await Utils.executeGitCommand(["status", "--porcelain"], {
    verbose: false,
    cwd: workDir,
  });
  if (!statusResult.success || !statusResult.output.trim()) {
    return;
  }
  const untrackedLines = statusResult.output.split("\n").filter((line) => line.startsWith("??"));
  if (untrackedLines.length === 0) {
    return;
  }
  if (verbose) {
    console.log("\n🧹 Cleaning up untracked files...");
    untrackedLines.forEach((line) => {
      const file = line.substring(3).trim();
      console.log(`   Removing: ${file}`);
    });
  }
  await Utils.executeGitCommand(GIT_CLEAN_ARGS, { verbose: false, cwd: workDir });
}

/** Undo the identity change made by {@link configureBotGitAuthor}. */
async function restoreBotGitAuthor(
  workDir: string,
  restore: GitIdentityRestore | null,
  verbose: boolean,
): Promise<void> {
  if (!restore) return;
  await restoreWorktreeGitIdentity(workDir, restore);
  if (verbose) {
    console.log("   Restored original git config");
  }
}

type ReviewIdentity = NonNullable<ReturnType<typeof parseChangeRequestUrl>>;

/** Parse and validate the PR/MR URL, rejecting unsupported hosts. */
function parseReviewIdentity(prUrl: string): ReviewIdentity {
  const identity = parseChangeRequestUrl(prUrl, {
    gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
  });
  if (!identity || identity.provider === "bitbucket") {
    throw new Error(
      `Invalid PR URL: ${prUrl}\n` +
        "Expected a GitHub pull request or configured GitLab merge-request URL.",
    );
  }
  return identity;
}

/**
 * Refuse stale CI feedback when the head moved since the job was queued.
 *
 * @throws {PrHeadMovedError} Before any run is opened, so the CLI exits
 *   `PR_HEAD_MOVED_EXIT_CODE` and the worker treats the repair as superseded.
 */
function assertExpectedHead(actualSha: string, expected: string | undefined, label: string): void {
  if (expected && actualSha !== expected) {
    throw new PrHeadMovedError(
      `${label} head changed before CI repair started; refusing stale feedback.`,
    );
  }
}

/** Stop without failing when the agent produced no commits or working changes. */
function stopIfNoChanges(
  hasUncommitted: boolean,
  hasUnpushed: boolean,
  ciFeedback: CiFailureFeedback | undefined,
  prUrl: string,
): boolean {
  if (hasUncommitted || hasUnpushed) return false;
  console.log("\n⚠️  No changes were made by @devintern/code");
  console.log(`   View PR: ${prUrl}`);
  if (ciFeedback) {
    throw new CiFixNoChangesError();
  }
  endRun("succeeded", "agent made no changes");
  return true;
}

/** Tell whoever asked (a dashboard request) that the agent changed nothing; never fails the run. */
async function reportNoChangesIfAsked(
  adapter: ReviewAdapter,
  ciFeedback: CiFailureFeedback | undefined,
  noReply: boolean,
): Promise<void> {
  if (ciFeedback || noReply) return;
  try {
    await adapter.reportNoChanges?.();
  } catch (error) {
    console.warn(`⚠️  Could not post the no-change reply: ${(error as Error).message}`);
  }
}

/** Longest output excerpt appended to a failure message (keeps events readable). */
const AGENT_FAILURE_EXCERPT_MAX = 500;

/** Return the last non-empty output line, stripped of ANSI and bounded in size. */
function lastMeaningfulOutputLine(output: string): string | undefined {
  // Split on raw line breaks first: `stripAnsi` deletes `\r`, so splitting after
  // it would merge `\r`-based progress updates (and the real error at the end)
  // into one line.
  const lines = output
    .split(/\r\n|\r|\n/)
    .map((line) => stripAnsi(line).trim())
    .filter(Boolean);
  const last = lines.at(-1);
  if (!last) return undefined;
  // Keep the tail: the actionable error is the end of a long progress line.
  return last.length > AGENT_FAILURE_EXCERPT_MAX
    ? `...${last.slice(-AGENT_FAILURE_EXCERPT_MAX)}`
    : last;
}

/**
 * Build the error message for a failed agent run.
 *
 * Always names the harness outcome (`exited with code 1`, a spawn failure, a
 * timeout) and appends the last meaningful output line, because a bare
 * "Agent failed to complete successfully" is not actionable in logs or error
 * tracking. The spawn-error output already contains the reason, so it is not
 * repeated.
 *
 * Both the reason and the excerpt are passed through `redactSecrets`, because
 * this message is thrown and reaches error tracking (see `captureError`),
 * where the generic Sentry `redactText` does not mask env-style credentials.
 *
 * @param result - A run result whose `success` is false.
 * @returns Human-readable, bounded, credential-free failure description.
 */
export function describeAgentFailure(result: AgentRunResult): string {
  const reason = redactSecrets(result.failureReason ?? "agent process did not report success");
  const message = `Agent failed to complete successfully: ${reason}`;
  const lastLine = lastMeaningfulOutputLine(redactSecrets(result.output));
  if (!lastLine || reason.toLowerCase().includes(lastLine.toLowerCase())) {
    return message;
  }
  return `${message}\nLast agent output: ${lastLine}`;
}

/** Validate the agent run outcome, throwing on max-turns or failure. */
function assertAgentSucceeded(agentResult: AgentRunResult): void {
  if (agentResult.maxTurnsReached) {
    console.error("\n❌ Agent reached max turns limit without completing the task");
    throw tagOutcomeClass(
      new Error("Agent reached max turns limit. Increase CLAUDE_MAX_TURNS environment variable."),
      "agent",
    );
  }
  if (!agentResult.success) {
    const message = describeAgentFailure(agentResult);
    console.error(`\n❌ ${message}`);
    throw tagOutcomeClass(new Error(message), "agent");
  }
  console.log("\n✅ Agent completed successfully");
}

/** Mark review comments addressed unless suppressed by CI-fix / no-reply / no-push. */
async function acknowledgeIfRequested(
  adapter: ReviewAdapter,
  ciFeedback: CiFailureFeedback | undefined,
  noReply: boolean,
  noPush: boolean,
  agentOutput: string,
): Promise<void> {
  if (ciFeedback) return;
  if (noReply) {
    console.log("\n⏭️  Skipping marking comments (--no-reply flag)");
    return;
  }
  if (!noPush) {
    await adapter.acknowledge(agentOutput);
  }
}

/** Log the final success line for a review or CI-fix run. */
function logReviewSuccess(
  identity: ReviewIdentity,
  prNumber: number,
  prUrl: string,
  ciFeedback: CiFailureFeedback | undefined,
): void {
  const kind = identity.provider === "gitlab" ? "MR" : "PR";
  console.log(
    ciFeedback
      ? `\n✅ Successfully pushed a CI fix for ${kind} #${prNumber}`
      : `\n✅ Successfully addressed review for ${kind} #${prNumber}`,
  );
  console.log(`   View ${kind}: ${prUrl}`);
}

/**
 * Return the prepared review worktree path or throw.
 *
 * @throws {WorktreeBusyError} When another live job holds the worktree (two
 *   open PRs from one head branch): temporary contention, not a failure. The
 *   CLI entrypoint exits `WORKTREE_BUSY_EXIT_CODE` so the worker defers.
 * @throws {Error} For any other preparation failure.
 */
export function requirePreparedWorktree(result: {
  success: boolean;
  path?: string;
  error?: string;
  inUse?: boolean;
}): string {
  if (result.success && result.path) return result.path;
  if (result.inUse) {
    throw new WorktreeBusyError(`Review worktree busy: ${result.error}`);
  }
  throw new Error(`Failed to prepare worktree: ${result.error ?? "no worktree path"}`);
}

/**
 * Fetch PR review feedback and run an agent to address unaddressed comments.
 *
 * @param prUrl - Full GitHub pull request or GitLab merge-request URL
 * @param options - Control push, comment marking, and verbosity
 * @throws When the PR is not open, worktree setup fails, or agent/commit/push fails
 */
export async function addressReview(
  prUrl: string,
  options: AddressReviewOptions = {},
): Promise<void> {
  const { noPush = false, noReply = false, verbose = false } = options;

  console.log("🔍 Parsing PR URL...");
  const identity = parseReviewIdentity(prUrl);
  const prNumber = identity.number;
  const repoSlug = identity.projectPath;
  const changeKind = identity.provider === "gitlab" ? "MR" : "PR";
  console.log(`   Repository: ${repoSlug}`);
  console.log(`   ${changeKind} #${prNumber}`);

  if (options.mention && options.mention.kind !== "dashboard" && identity.provider !== "github") {
    console.warn("⚠️  --mention applies to GitHub PRs only; ignoring it.");
  }
  const adapter = await createReviewAdapter(identity, verbose, { mention: options.mention });
  const { change: pr, gitAuthor } = adapter;
  console.log(`   Title: ${pr.title}`);
  console.log(`   Branch: ${pr.head.ref}`);
  console.log(`   State: ${pr.state}`);
  assertExpectedHead(pr.head.sha, options.expectedHeadSha, changeKind);

  const ciFeedback = options.ciFeedbackPath
    ? readCiFeedbackFile(options.ciFeedbackPath)
    : undefined;

  const prepared = await prepareReviewPrompt(adapter, pr, repoSlug, prUrl, prNumber, ciFeedback);
  if (!prepared) return;
  const { prompt, commitSummary } = prepared;

  // Fork PRs: the worktree below fetches and pushes `origin/<head ref>`, i.e. a
  // branch of the base repository. A fork branch that shares its name with an
  // upstream branch (`main`, `release/*`) would make this run edit and push
  // that upstream branch. Refuse before any checkout; feedback was already
  // gated, so only an authorized user's request gets the explanation.
  if (adapter.forkHeadRepo) {
    const reason =
      `${changeKind} #${prNumber} comes from ${adapter.forkHeadRepo}; DevIntern does not run ` +
      "on fork branches because it would push to a branch of this repository";
    console.warn(`⛔ Refusing to run: ${reason}`);
    await adapter
      .postRefusal?.(
        `DevIntern did not run on this ${changeKind}: its branch \`${pr.head.ref}\` lives in ` +
          `${adapter.forkHeadRepo}, and the agent only pushes to branches of this repository, ` +
          "never to a branch of the same name here. Please apply the change on the fork yourself.",
      )
      .catch(() => {});
    endRun("failed", reason, { failure: { outcomeClass: "review_hold", stage: "fork_pr" } });
    return;
  }

  // Prepare the review worktree
  console.log(`\n🌿 Preparing review worktree for branch: ${pr.head.ref}`);

  // Check if we're in a git repo
  const isGitRepo = await Utils.isGitRepository();
  if (!isGitRepo) {
    throw new Error("Not in a git repository. Please run this command from within the repository.");
  }
  if (identity.provider === "gitlab") {
    await assertCurrentGitLabOrigin(identity, { verbose: false });
  }

  // Prepare the single reusable worktree for this review
  const worktreeResult = await Utils.prepareReviewWorktree(pr.head.ref, {
    verbose,
  });

  const workDir = requirePreparedWorktree(worktreeResult);
  console.log(`✅ Worktree ready at: ${workDir}`);

  // Set git config for bot author if available (so Agent's commits are attributed to bot)
  const identityRestore = await configureBotGitAuthor(workDir, gitAuthor, verbose);

  try {
    // Recorded before the agent can rebase or amend the PR branch.
    const lease = await readPublishedBranch({ cwd: workDir });

    // Run Agent (prompt is passed via stdin, no file created)
    console.log("\n🤖 Running Agent to address review feedback...");
    const agentResult = await runAgent(prompt, workDir, verbose);
    assertAgentSucceeded(agentResult);

    // Check if there are unpushed commits (Agent should have committed)
    const unpushedResult = await Utils.executeGitCommand(
      ["log", `origin/${pr.head.ref}..HEAD`, "--oneline"],
      { verbose, cwd: workDir },
    );
    const hasUnpushed = unpushedResult.success && unpushedResult.output.trim().length > 0;

    // Check if there are uncommitted changes (fallback if Agent didn't commit).
    // Untracked sandbox placeholders do not count (commitChanges skips them).
    const work = hasUncommittedWork(workDir);
    const hasUncommitted = work.success && work.dirty;

    if (!hasUncommitted && !hasUnpushed) await reportNoChangesIfAsked(adapter, ciFeedback, noReply);
    if (stopIfNoChanges(hasUncommitted, hasUnpushed, ciFeedback, prUrl)) {
      return;
    }

    // Get hook retries configuration
    const hookRetries = parseInt(process.env.HOOK_RETRIES || "10", 10);
    const { harness, path: executablePath } = resolveHarness();
    const maxTurns = parseInt(process.env.CLAUDE_MAX_TURNS || "500", 10);
    const prBranch = pr.head.ref;

    // Verify Agent didn't switch branches during execution (e.g., checking out main for comparison)
    await ensureOnPrBranch(workDir, prBranch);

    // Prefer Agent's commits, but handle uncommitted changes as fallback
    if (hasUnpushed) {
      console.log("\n✅ Changes committed by @devintern/code");
    }
    const leftover = leftoverToCommit(workDir, hasUnpushed, hasUncommitted);
    if (leftover.kind === "hidden") {
      console.log(
        `\n📝 Agent's commit left out files git ignores in this worktree, committing now: ${leftover.paths.join(", ")}`,
      );
    } else if (leftover.kind === "uncommitted") {
      console.log("\n📝 Agent left changes uncommitted, committing now...");
    }
    if (leftover.kind !== "none") {
      await commitWithHookRetry({
        workDir,
        prNumber,
        commitSummary,
        verbose,
        gitAuthor,
        hookRetries,
        harness,
        executablePath,
        maxTurns,
        prBranch,
      });
    }

    // Push changes if requested
    if (!noPush) {
      await adapter.beforePush();
      console.log("\n📤 Pushing changes...");
      await pushWithHookRetry({
        workDir,
        verbose,
        hookRetries,
        harness,
        executablePath,
        maxTurns,
        prBranch,
        lease,
      });
    } else {
      console.log("\n⏭️  Skipping push (--no-push flag)");
    }

    // Mark comments as addressed if requested (only if push succeeded)
    await acknowledgeIfRequested(adapter, ciFeedback, noReply, noPush, agentResult.output);

    logReviewSuccess(identity, prNumber, prUrl, ciFeedback);
    endRun("succeeded");
    return;
  } catch (error) {
    if (error instanceof UsageLimitError) {
      endRun("deferred", error.message);
    } else {
      endRun("failed", (error as Error).message, {
        failure: failureFromError(error, currentRunStep() ?? "address_review"),
      });
    }
    throw error;
  } finally {
    // Clean up any untracked files left by linters/tools/agent
    await cleanupUntrackedFiles(workDir, verbose);

    // Restore original git config if we changed it
    await restoreBotGitAuthor(workDir, identityRestore, verbose);
    // Keep the worktree for the next review of this branch, but let other
    // jobs' cleanups count it as idle again.
    Utils.releaseReviewWorktree(workDir);
  }
}
