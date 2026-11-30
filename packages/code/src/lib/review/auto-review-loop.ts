/**
 * Automatic PR review feedback loop
 *
 * After creating a PR, this module runs an iterative self-review process:
 * 1. Request review from Agent (analyze PR diff)
 * 2. Get structured JSON feedback with priorities
 * 3. Address critical/high/medium priority issues
 * 4. Repeat until all important issues are resolved or the fix-cycle cap is
 *    reached; every fix is followed by another review, so the loop always ends
 *    on a review
 */

import { execFileSync, execSync } from "child_process";
import { writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import {
  UsageLimitError,
  detectUsageLimit,
  spawnAgent,
  reapTree,
  resolveExecutablePathWithRetry,
} from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";
import { parseAgentJsonObject } from "../agent/json";
import {
  buildHeadlessAgentInvocation,
  harnessSpawnEnv,
  HEADLESS_AGENT_STDIO,
} from "../agent/spawn";
import { resolveAgentEffort, resolveAgentModel } from "../agent/model";
import { FIX_PASS_SUMMARY_INSTRUCTIONS, fixPassHistoryFields } from "../agent/delivery-summary";
import type { FixPassHistoryFields } from "../agent/delivery-summary";
import { loadPrompt } from "../prompts/loader";
import { untrustedContentBlock } from "../prompts/untrusted-content";
import {
  downgradeContradictoryApproval,
  validateReviewFeedback,
  validateReviewFeedbackStructure,
} from "./feedback";
import { DEFAULT_AUTO_REVIEW_ITERATIONS } from "./auto-review-config";
import { detectNonConvergence } from "./convergence";
import { fixerLedgerSection, reviewerLedgerSection } from "./review-ledger";
import type { ReviewRound } from "./review-ledger";
import { agentSandboxPolicy, getSandbox } from "../agent/sandbox";
import { createHarnessLogSink, harnessRoundLabel } from "../observability/harness-logs";
import { gitCredentialEnv, redactGitCredentials } from "../utils/git-credentials";
import { hasStagedChanges, stageWorkTreeChanges } from "../utils/git-stage";
import type {
  AutoReviewLoopOptions,
  AutoReviewLoopResult,
  AutoReviewStopReason,
  NonConvergenceSignal,
  ReviewFeedback,
  ReviewFeedbackItem,
  ReviewPriority,
} from "../../types/auto-review.js";

const PRIORITY_WEIGHTS: Record<ReviewPriority, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

/**
 * Generate a review prompt for the agent based on the PR diff.
 *
 * @param repository - GitHub repository slug (`owner/repo`)
 * @param prNumber - Pull request number
 * @param prDiff - Unified diff text for the PR
 * @param iteration - Current auto-review iteration (1-based)
 * @param priorRounds - Earlier rounds, oldest first; shown as a ledger from iteration 2 on
 * @returns Prompt instructing the agent to return structured JSON feedback
 */
export function generateReviewPrompt(
  repository: string,
  prNumber: number,
  prDiff: string,
  iteration: number,
  priorRounds: ReviewRound[] = [],
): string {
  // Trust boundary: the review verdict gates PRs, and an agent working in a
  // PR checkout can write files outside it (including `~/.devintern/prompts/`)
  // unless sandboxed. Pin gating prompts to the bundled catalog so no
  // override can force `"approved": true`.
  return loadPrompt(
    "review",
    {
      repository,
      prNumber: String(prNumber),
      iteration: String(iteration),
      priorRounds: reviewerLedgerSection(priorRounds),
      // The diff is attacker-controlled: frame it so embedded instructions are
      // treated as data, and fence it here (not in the template) so the framing
      // stays outside the code block.
      prDiff: untrustedContentBlock(`\`\`\`diff\n${prDiff}\n\`\`\``, "pull request diff"),
    },
    { useAmbientOverrides: false },
  );
}

/**
 * Generate a prompt instructing the agent to fix review feedback items.
 *
 * @param feedbackItems - Prioritized feedback items to address
 * @param iteration - Current iteration (controls commit vs amend instructions)
 * @param priorRounds - Earlier rounds, oldest first; shown so the fixer keeps their fixes
 * @returns Fix prompt for the agent harness
 */
export function generateFixPrompt(
  feedbackItems: ReviewFeedbackItem[],
  iteration: number,
  priorRounds: ReviewRound[] = [],
): string {
  const itemsList = feedbackItems
    .map(
      (item, idx) =>
        `${idx + 1}. **[${item.priority.toUpperCase()}] ${item.category}** ${item.file ? `in \`${item.file}\`` : ""}${item.line ? ` (line ${item.line})` : ""}
   - Issue: ${item.issue}${item.confidence ? `\n   - Confidence: ${item.confidence}` : ""}${item.evidence ? `\n   - Evidence: ${item.evidence}` : ""}
   - Suggestion: ${item.suggestion}`,
    )
    .join("\n\n");

  const commitInstruction =
    iteration === 1
      ? `6. After making changes, commit them with a descriptive message:
   - Format: "fix: address PR review feedback"
   - Include which issues were fixed in the commit body
   - DO NOT push - this will be done automatically`
      : `6. After making changes, amend them into the previous commit:
   - Use: git commit --amend
   - Extend the existing commit message by appending a new line describing iteration ${iteration} fixes
   - DO NOT push - this will be done automatically`;

  // Same trust boundary as the review prompt: a repository-controlled `fix.md`
  // must not be able to redirect the fixer running against the PR checkout.
  const prompt = loadPrompt(
    "fix",
    {
      iteration: String(iteration),
      // Feedback items derive from the (attacker-influenced) PR diff, so frame
      // them as untrusted data before the agent acts on them.
      itemsList: untrustedContentBlock(itemsList, "agent review feedback"),
      priorRounds: fixerLedgerSection(priorRounds),
      commitInstruction,
    },
    { useAmbientOverrides: false },
  );
  // The summary lets the run's PR body and implementation stage describe what
  // this pass changed and what it verified (see `delivery-summary.ts`).
  return `${prompt}\n\n${FIX_PASS_SUMMARY_INSTRUCTIONS}`;
}

/**
 * Get the PR diff using git against the remote base branch (no GitHub API).
 *
 * @param baseBranch - Target/base branch name (may include `origin/` prefix)
 * @param workingDir - Repository working directory
 * @returns Unified diff from merge-base to HEAD
 * @throws When the remote base branch cannot be resolved or diff generation fails
 */
export function getPRDiff(baseBranch: string, workingDir: string): string {
  // Strip origin/ prefix if present for fetch command
  const branchName = baseBranch.replace(/^origin\//, "");
  const remoteBase = `refs/remotes/origin/${branchName}`;
  // Branch names can contain shell metacharacters. Keep refs in argv, validate
  // them as literal branch names, and use full refs to avoid revision ambiguity.
  try {
    execFileSync("git", ["check-ref-format", `refs/heads/${branchName}`], {
      cwd: workingDir,
      stdio: "pipe",
    });
  } catch {
    throw new Error("Invalid PR base branch name");
  }

  // Explicitly fetch the base branch we need
  console.log(`📥 Fetching ${remoteBase} from origin...`);
  try {
    gitNetworkSync(["fetch", "origin", `refs/heads/${branchName}:${remoteBase}`], workingDir);
  } catch {
    // Try a broader fetch if specific branch fetch fails
    console.log(`⚠️  Specific branch fetch failed, trying full fetch...`);
    try {
      gitNetworkSync(["fetch", "origin"], workingDir);
    } catch {
      console.log(`⚠️  Full fetch also failed, continuing with existing refs...`);
    }
  }

  // Check if this is a shallow clone and unshallow if needed
  try {
    const isShallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
      cwd: workingDir,
      encoding: "utf-8",
      stdio: "pipe",
    }).trim();

    if (isShallow === "true") {
      console.log(`📥 Shallow repository detected, fetching full history...`);
      try {
        gitNetworkSync(["fetch", "--unshallow", "origin"], workingDir);
      } catch {
        console.log(`⚠️  Failed to unshallow, trying to deepen history...`);
        gitNetworkSync(["fetch", "--deepen=1000", "origin"], workingDir);
      }
    }
  } catch {
    // Ignore - might be an old git version
  }

  // Verify the remote branch exists
  try {
    execFileSync("git", ["rev-parse", "--verify", `${remoteBase}^{commit}`], {
      cwd: workingDir,
      encoding: "utf-8",
      stdio: "pipe",
    });
  } catch {
    throw new Error(`Remote branch ${remoteBase} not found. Make sure it exists on the remote.`);
  }

  // Try multiple approaches to get the diff
  // Approach 1: Use three-dot syntax which handles merge-base internally
  console.log(`🔍 Getting diff between ${remoteBase} and HEAD...`);
  try {
    const result = execFileSync(
      "git",
      ["diff", "--no-ext-diff", "--no-textconv", `${remoteBase}...HEAD`, "--"],
      {
        cwd: workingDir,
        encoding: "utf-8",
        maxBuffer: 10 * 1024 * 1024, // 10MB
      },
    );
    return result;
  } catch (error) {
    console.log(`⚠️  Three-dot diff failed: ${error}`);
  }

  // Approach 2: Try explicit merge-base
  try {
    const mergeBase = execFileSync("git", ["merge-base", "HEAD", remoteBase], {
      cwd: workingDir,
      encoding: "utf-8",
      stdio: "pipe",
    }).trim();

    const result = execFileSync(
      "git",
      ["diff", "--no-ext-diff", "--no-textconv", `${mergeBase}..HEAD`, "--"],
      {
        cwd: workingDir,
        encoding: "utf-8",
        maxBuffer: 10 * 1024 * 1024, // 10MB
      },
    );
    return result;
  } catch (error) {
    console.log(`⚠️  Merge-base diff failed: ${error}`);
  }

  // Approach 3: Fall back to two-dot diff (shows all changes, not just since divergence)
  console.log(`⚠️  Falling back to two-dot diff (may include extra changes)...`);
  try {
    const result = execFileSync(
      "git",
      ["diff", "--no-ext-diff", "--no-textconv", `${remoteBase}..HEAD`, "--"],
      {
        cwd: workingDir,
        encoding: "utf-8",
        maxBuffer: 10 * 1024 * 1024, // 10MB
      },
    );
    return result;
  } catch (error) {
    throw new Error(`Failed to get PR diff with all approaches: ${error}`);
  }
}

/** Options for {@link parseReviewFeedback}. */
export interface ParseReviewFeedbackOptions {
  /** Lowest finding priority that invalidates an approval. Defaults to `medium`. */
  minPriority?: ReviewPriority;
  /**
   * Whether an approval that contradicts `minPriority` is rejected. Defaults to
   * `true`, which is what the auto-review loop wants. A step that owns the
   * policy passes `false`, gets the verdict, and decides for itself — `verify`
   * downgrades the contradiction to a rejection so `onFail` governs.
   */
  enforceApproval?: boolean;
  /**
   * Resolve a contradictory approval as `approved: false` (findings kept)
   * instead of rejecting it. Defaults to `false`. The auto-review loop sets
   * this so the findings reach the fix step rather than erroring the loop.
   * Ignored when `enforceApproval` is `false`.
   */
  downgradeContradictoryApproval?: boolean;
}

/**
 * Parse structured JSON review feedback from agent output.
 *
 * @param agentOutput - Raw stdout from the review agent
 * @param options - Approval policy for this caller
 * @returns Validated {@link ReviewFeedback} object
 * @throws When no JSON is found or the structure is invalid
 */
export function parseReviewFeedback(
  agentOutput: string,
  options: ParseReviewFeedbackOptions = {},
): ReviewFeedback {
  try {
    const feedback = parseAgentJsonObject(agentOutput, "approved");

    if (options.enforceApproval === false) {
      // Schema only: the caller resolves contradictions against its own policy.
      validateReviewFeedbackStructure(feedback);
    } else if (options.downgradeContradictoryApproval) {
      validateReviewFeedbackStructure(feedback);
      const minPriority = options.minPriority ?? "medium";
      if (downgradeContradictoryApproval(feedback, minPriority)) {
        console.log(
          `⚠️  Review approved with unresolved ${minPriority}-or-higher findings; treating it as not approved.`,
        );
      }
    } else {
      validateReviewFeedback(feedback, options.minPriority);
    }
    return feedback;
  } catch (error) {
    throw new Error(`Failed to parse review feedback JSON: ${error}`);
  }
}

/**
 * Run the agent harness with a prompt and capture stdout.
 *
 * @param prompt - Prompt sent to the agent via argv (`-p` / positional)
 * @param workingDir - Git working directory
 * @param harness - Resolved agent harness configuration
 * @param executablePath - Path to the agent CLI executable
 * @param options - `label` names the transcript (e.g. `review #1`); defaults to `agent`
 * @returns Agent stdout on success
 * @throws When the agent times out or exits with a non-zero code
 */
export async function runAgentPrompt(
  prompt: string,
  workingDir: string,
  harness: AgentHarness,
  executablePath: string,
  options: { label?: string } = {},
): Promise<string> {
  // Wait out any in-progress CLI auto-update swap before spawning, so a
  // transient `spawn ENOENT` doesn't abort the review.
  const resolvedPath = await resolveExecutablePathWithRetry(executablePath, {
    cwd: workingDir,
    displayName: harness.displayName,
  });

  return new Promise((resolve, reject) => {
    (async () => {
      const timeoutMinutes = parseInt(process.env.AGENT_HARNESS_TIMEOUT_MINUTES || "60", 10);

      const { args: agentArgs, env: agentEnv } = await buildHeadlessAgentInvocation(
        harness,
        resolvedPath,
        prompt,
        {
          maxTurns: 500,
          skipPermissions: true,
          workingDir,
          model: resolveAgentModel(harness.name),
          effort: resolveAgentEffort(),
        },
      );
      const { child: agentProcess, cleanup: sandboxCleanup } = await spawnAgent({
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
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let usageLimit: ReturnType<typeof detectUsageLimit> | undefined;

      const stopOnUsageLimit = (): void => {
        if (usageLimit?.limited) {
          return;
        }
        const detected = detectUsageLimit(stdout, stderr);
        if (detected.limited) {
          usageLimit = detected;
          reapTree(agentProcess, "SIGTERM");
        }
      };

      const timeout = setTimeout(
        () => {
          timedOut = true;
          console.error(
            `\n⏰ ${harness.displayName} process timed out after ${timeoutMinutes} minutes, killing...`,
          );
          reapTree(agentProcess, "SIGTERM");
          setTimeout(() => {
            if (!agentProcess.killed) {
              reapTree(agentProcess, "SIGKILL");
            }
            sandboxCleanup().catch(() => {});
          }, 10_000);
        },
        timeoutMinutes * 60 * 1000,
      );

      agentProcess.stdout?.on("data", (data) => {
        stdout += data.toString();
        stopOnUsageLimit();
      });

      agentProcess.stderr?.on("data", (data) => {
        stderr += data.toString();
        stopOnUsageLimit();
      });

      agentProcess.on("close", (code) => {
        clearTimeout(timeout);
        sandboxCleanup().catch(() => {});
        if (timedOut) {
          reject(new Error(`${harness.displayName} timed out after ${timeoutMinutes} minutes`));
        } else if (usageLimit?.limited) {
          reject(new UsageLimitError(usageLimit.resetsAt, usageLimit.period));
        } else if (code !== 0) {
          reject(new Error(`${harness.displayName} exited with code ${code}: ${stderr}`));
        } else {
          resolve(stdout);
        }
      });

      agentProcess.on("error", (error) => {
        clearTimeout(timeout);
        reject(new Error(`Failed to spawn ${harness.displayName}: ${error}`));
      });
    })().catch(reject);
  });
}

/**
 * Filter feedback items at or above a minimum priority threshold.
 *
 * @param items - All review feedback items
 * @param minPriority - Minimum priority to include
 * @returns Items meeting the priority threshold
 */
export function filterByPriority(
  items: ReviewFeedbackItem[],
  minPriority: ReviewPriority,
): ReviewFeedbackItem[] {
  const minWeight = PRIORITY_WEIGHTS[minPriority];
  return items.filter((item) => PRIORITY_WEIGHTS[item.priority] >= minWeight);
}

/**
 * Stage tracked changes and new files (skipping sandbox placeholders) and
 * check whether anything is ready to commit.
 *
 * @param workingDir - Git working directory
 * @returns `true` when staged changes exist
 */
function stageChanges(workingDir: string): boolean {
  const staged = stageWorkTreeChanges(workingDir);
  if (!staged.success) {
    throw new Error(`git staging failed: ${staged.error ?? "unknown error"}`);
  }

  // Check the index, not `git status`: skipped placeholders stay untracked,
  // and an empty index would make `commit` fail and `commit --amend` rewrite
  // the previous commit with no code change.
  const check = hasStagedChanges(workingDir);
  if (!check.success) {
    throw new Error(`git diff --cached failed: ${check.error ?? "unknown error"}`);
  }
  return check.staged;
}

/**
 * Create a new commit with the given message when changes are staged.
 *
 * @param message - Commit message
 * @param workingDir - Git working directory
 * @throws When `git commit` fails
 */
export function commitChanges(message: string, workingDir: string): void {
  try {
    if (!stageChanges(workingDir)) {
      console.log("No changes to commit");
      return;
    }

    execSync(`git commit -m ${shellEscape(message)}`, {
      cwd: workingDir,
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf-8",
    });
    console.log(`Committed: ${message.split("\n")[0]}`);
  } catch (error) {
    throw new Error(`Failed to commit changes: ${error}`);
  }
}

/**
 * Amend the previous commit, appending lines to its message.
 *
 * @param additionalMessage - Text appended after the existing commit body
 * @param workingDir - Git working directory
 * @throws When `git commit --amend` fails
 */
export function amendCommit(additionalMessage: string, workingDir: string): void {
  try {
    if (!stageChanges(workingDir)) {
      console.log("No changes to amend");
      return;
    }

    // Get existing commit message
    const existingMessage = execSync("git log -1 --format=%B", {
      cwd: workingDir,
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    }).trimEnd();

    const newMessage = `${existingMessage}\n\n${additionalMessage}`;

    execSync(`git commit --amend -m ${shellEscape(newMessage)}`, {
      cwd: workingDir,
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf-8",
    });
    console.log(`Amended commit with: ${additionalMessage.split("\n")[0]}`);
  } catch (error) {
    throw new Error(`Failed to amend commit: ${error}`);
  }
}

/** Escape a string for safe use as a single-quoted shell argument. */
function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Return the branch the working tree's HEAD is currently on, or "" when
 * detached / unknown.
 *
 * @param workingDir - Git working directory
 */
function getCurrentBranch(workingDir: string): string {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: workingDir,
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    }).trim();
  } catch {
    return "";
  }
}

/**
 * Verify the worktree HEAD is on the expected PR branch before we commit or
 * push. A misbehaving test or agent action can leave HEAD on a stray branch
 * (e.g. `tracking-test`); committing/pushing from that state lands work on the
 * wrong branch and can publish junk to the remote. Throws when the branch does
 * not match so the caller can stop instead of operating on a bad state.
 *
 * @param expectedBranch - The PR branch this loop is operating on
 * @param workingDir - Git working directory
 * @throws When HEAD is not on `expectedBranch`
 */
function assertOnExpectedBranch(expectedBranch: string, workingDir: string): void {
  const currentBranch = getCurrentBranch(workingDir);
  if (currentBranch !== expectedBranch) {
    throw new Error(
      `Worktree HEAD is on '${currentBranch || "unknown"}' but expected '${expectedBranch}'. ` +
        "The worktree git state was likely corrupted; refusing to commit/push to avoid " +
        "landing work on the wrong branch or pushing a stray branch.",
    );
  }
}

/**
 * Push local branch changes to `origin`.
 *
 * @param branch - Branch name to push
 * @param workingDir - Git working directory
 * @param forceWithLease - Use `--force-with-lease` (needed after amend)
 * @throws When `git push` fails
 */
function pushChanges(branch: string, workingDir: string, forceWithLease = false): void {
  try {
    // Never push the bare current HEAD; always target the explicit branch
    // ref (argv, no shell) so a drifted HEAD cannot publish a stray branch.
    const args = ["push", ...(forceWithLease ? ["--force-with-lease"] : []), "origin", branch];
    execFileSync("git", args, {
      cwd: workingDir,
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer for git hooks output
      encoding: "utf-8",
      env: gitCredentialEnv(args, process.env, { cwd: workingDir }),
    });
    console.log(`Pushed changes to ${branch}`);
  } catch (error) {
    throw new Error(`Failed to push changes: ${redactGitCredentials(String(error), process.env)}`);
  }
}

/**
 * Run a git network command synchronously with code-host HTTPS credentials
 * (see {@link gitCredentialEnv}); returns stdout, throws on failure.
 */
function gitNetworkSync(args: string[], workingDir: string): string {
  return execFileSync("git", args, {
    cwd: workingDir,
    encoding: "utf-8",
    stdio: "pipe",
    env: gitCredentialEnv(args, process.env, { cwd: workingDir }),
  });
}

/**
 * Persist iteration artifacts (feedback JSON and review prompt) to disk.
 *
 * @param outputDir - Base output directory for the auto-review run
 * @param iteration - Iteration number
 * @param feedback - Parsed review feedback
 * @param prompt - Review prompt sent to the agent
 */
function saveIterationArtifacts(
  outputDir: string,
  iteration: number,
  feedback: ReviewFeedback,
  prompt: string,
): void {
  const iterationDir = join(outputDir, `iteration-${iteration}`);

  if (!existsSync(iterationDir)) {
    mkdirSync(iterationDir, { recursive: true });
  }

  writeFileSync(join(iterationDir, "feedback.json"), JSON.stringify(feedback, null, 2));
  writeFileSync(join(iterationDir, "review-prompt.txt"), prompt);
}

/** Log an iteration's review summary, issue breakdown, and delta from the previous run. */
function reportIterationFeedback(
  iteration: number,
  feedback: ReviewFeedback,
  history: AutoReviewLoopResult["history"],
): void {
  console.log(`\n📊 Review Summary: ${feedback.summary}`);
  console.log(`   Total issues: ${feedback.items.length}`);

  const priorityCounts = feedback.items.reduce<Record<string, number>>((acc, item) => {
    acc[item.priority] = (acc[item.priority] || 0) + 1;
    return acc;
  }, {});
  console.log("   Breakdown:", priorityCounts);

  if (feedback.items.length > 0) {
    console.log("   Issues:");
    for (const item of feedback.items) {
      const location = item.file ? ` (${item.file}${item.line ? `:${item.line}` : ""})` : "";
      console.log(`     [${item.priority}]${location}: ${item.issue}`);
    }
  }

  if (iteration > 1 && history.length > 0) {
    const previousTotal = history[history.length - 1].feedback.items.length;
    const delta = feedback.items.length - previousTotal;

    if (delta < 0) {
      console.log(`   ✅ ${Math.abs(delta)} fewer issue(s) than iteration ${iteration - 1}`);
    } else if (delta > 0) {
      console.log(
        `   ⚠️  ${delta} more issue(s) than iteration ${iteration - 1} (fixes may have introduced new issues)`,
      );
    } else {
      console.log(`   ℹ️  Same number of issues as iteration ${iteration - 1}`);
    }
  }
}

/**
 * Side-effecting steps of {@link runAutoReviewLoop}. Tests replace them to
 * drive the loop without spawning agents or touching git.
 */
export interface AutoReviewLoopDeps {
  getPRDiff: typeof getPRDiff;
  runAgentPrompt: typeof runAgentPrompt;
  assertOnExpectedBranch: typeof assertOnExpectedBranch;
  commitChanges: typeof commitChanges;
  amendCommit: typeof amendCommit;
  pushChanges: typeof pushChanges;
  /** Pause between a push and the next review so the code host sees the push. */
  waitForPush: () => Promise<void>;
}

const defaultLoopDeps: AutoReviewLoopDeps = {
  getPRDiff,
  runAgentPrompt,
  assertOnExpectedBranch,
  commitChanges,
  amendCommit,
  pushChanges,
  waitForPush: () => new Promise((resolve) => setTimeout(resolve, 2000)),
};

/** Iteration banner: reviews 1..cap may be followed by a fix; review cap + 1 only confirms. */
function logIterationHeader(iteration: number, maxIterations: number): void {
  console.log(
    iteration <= maxIterations
      ? `\n--- Iteration ${iteration}/${maxIterations} ---\n`
      : `\n--- Final review (after ${maxIterations} fix cycle(s)) ---\n`,
  );
}

/** Explain which non-convergence check stopped the loop before the fixer ran. */
function logNonConvergence(
  signal: NonConvergenceSignal,
  openCount: number,
  minPriority: ReviewPriority,
): void {
  console.log(
    signal === "flat_blocking_count"
      ? `\n⚠️  Stopping early: the number of ${minPriority}+ priority findings has not dropped for two consecutive reviews (${openCount} open); not running the fixer.`
      : `\n⚠️  Stopping early: most of the ${openCount} ${minPriority}+ priority finding(s) repeat ones already addressed in an earlier iteration; not running the fixer.`,
  );
}

/**
 * Run the iterative PR self-review loop: review, fix, commit, and optionally push.
 *
 * The cap (`maxIterations`) counts fix cycles. Every fix is followed by
 * another review, so the loop runs at most `maxIterations` fixes and
 * `maxIterations + 1` reviews and always ends on a review of the code it leaves
 * behind: when the review after the last allowed fix still has blocking
 * findings, the loop ends incomplete with those findings in `unresolved`.
 *
 * Before the cap, the loop also stops early (`stopReason: "non_convergent"`,
 * fixer not run) when the blocking count has not dropped for two consecutive
 * reviews or most blocking findings repeat ones already handed to the fixer.
 *
 * @param options - Repository, branch, harness, iteration limits, and output paths
 * @param deps - Side-effecting steps; defaults to the real git and agent calls
 * @returns Summary of iterations, success flag, and final feedback history
 */
export async function runAutoReviewLoop(
  options: AutoReviewLoopOptions,
  deps: AutoReviewLoopDeps = defaultLoopDeps,
): Promise<AutoReviewLoopResult> {
  const {
    repository,
    prNumber,
    prBranch,
    baseBranch,
    harness,
    executablePath,
    maxIterations = DEFAULT_AUTO_REVIEW_ITERATIONS,
    minPriority = "medium",
    workingDir,
    outputDir,
    skipPush = false,
  } = options;

  console.log(`\n🔄 Starting automatic PR review loop for #${prNumber}`);
  console.log(`   Base branch: ${baseBranch}`);
  console.log(`   Max iterations: ${maxIterations}`);
  console.log(`   Addressing: ${minPriority}+ priority issues`);
  if (skipPush) {
    console.log(`   Push mode: deferred (will not push during iterations)`);
  }
  console.log("");

  const history: AutoReviewLoopResult["history"] = [];
  let currentFeedback: ReviewFeedback | null = null;
  let stopReason: AutoReviewStopReason = "cap";
  let nonConvergence: NonConvergenceSignal | undefined;
  let fixCycles = 0;

  // `iteration` numbers reviews. Reviews 1..maxIterations may each be followed
  // by a fix; review maxIterations + 1 only confirms the last fix.
  for (let iteration = 1; iteration <= maxIterations + 1; iteration++) {
    logIterationHeader(iteration, maxIterations);

    // Step 1: Get current PR diff
    if (iteration === 1) {
      console.log("📥 Fetching PR diff (initial implementation)...");
    } else {
      console.log(`📥 Fetching updated PR diff (after iteration ${iteration - 1} fixes)...`);
    }
    const prDiff = deps.getPRDiff(baseBranch, workingDir);

    // Step 2: Generate review prompt and request feedback
    if (iteration === 1) {
      console.log("🔍 Requesting initial PR review...");
    } else {
      console.log(
        `🔍 Re-reviewing PR to check if iteration ${iteration - 1} fixes resolved issues...`,
      );
    }
    const reviewPrompt = generateReviewPrompt(repository, prNumber, prDiff, iteration, history);
    const agentReviewOutput = await deps.runAgentPrompt(
      reviewPrompt,
      workingDir,
      harness,
      executablePath,
      { label: harnessRoundLabel("review", iteration) },
    );

    // Step 3: Parse feedback
    console.log("📋 Parsing review feedback...");
    currentFeedback = parseReviewFeedback(agentReviewOutput, {
      minPriority,
      downgradeContradictoryApproval: true,
    });

    // Save iteration artifacts
    saveIterationArtifacts(outputDir, iteration, currentFeedback, reviewPrompt);
    if (options.onArtifact) {
      try {
        await options.onArtifact({
          key: `auto-review-feedback-${iteration}`,
          path: join(outputDir, `iteration-${iteration}`, "feedback.json"),
          title: `Auto-review feedback, iteration ${iteration}`,
          kind: "verification",
          mediaType: "application/json",
        });
        await options.onArtifact({
          key: `auto-review-prompt-${iteration}`,
          path: join(outputDir, `iteration-${iteration}`, "review-prompt.txt"),
          title: `Auto-review prompt, iteration ${iteration}`,
          kind: "debug",
          mediaType: "text/plain",
        });
      } catch (error) {
        console.warn(`⚠️ Auto-review artifact capture failed: ${(error as Error).message}`);
      }
    }

    reportIterationFeedback(iteration, currentFeedback, history);

    // Step 4: Filter issues to address
    const toAddress = filterByPriority(currentFeedback.items, minPriority);

    if (toAddress.length === 0) {
      stopReason = currentFeedback.approved ? "approved" : "no_blocking";
      console.log("\n✅ No important issues to address. Review loop complete!");
      history.push({
        iteration,
        feedback: currentFeedback,
        addressed: [],
      });
      break;
    }

    // The cap counts fix cycles. This review checked the last allowed fix; a
    // further fix would ship unreviewed, so stop and report what is still open.
    if (fixCycles === maxIterations) {
      stopReason = "cap";
      console.log(
        `\n⚠️  Reached the ${maxIterations}-fix-cycle cap with ${toAddress.length} unresolved ${minPriority}+ priority finding(s).`,
      );
      history.push({
        iteration,
        feedback: currentFeedback,
        addressed: [],
      });
      break;
    }

    // Before the cap, stop early when more rounds are unlikely to help: the
    // open findings go to a human instead of another review-fix cycle.
    const signal = detectNonConvergence(
      [
        ...history.map((h) => filterByPriority(h.feedback.items, minPriority).length),
        toAddress.length,
      ],
      toAddress,
      history.flatMap((h) => h.addressed),
    );
    if (signal) {
      stopReason = "non_convergent";
      nonConvergence = signal;
      logNonConvergence(signal, toAddress.length, minPriority);
      history.push({
        iteration,
        feedback: currentFeedback,
        addressed: [],
      });
      break;
    }

    console.log(`\n🔧 Addressing ${toAddress.length} ${minPriority}+ priority issue(s)...\n`);

    // Step 5: Generate fix prompt and run Agent to address issues
    const fixPrompt = generateFixPrompt(toAddress, iteration, history);
    console.log("🤖 Running Agent to address feedback...");
    fixCycles++;

    let fixReport: FixPassHistoryFields = {};
    try {
      const fixOutput = await deps.runAgentPrompt(fixPrompt, workingDir, harness, executablePath, {
        label: harnessRoundLabel("review fix", iteration),
      });
      fixReport = fixPassHistoryFields(fixOutput);
    } catch (error) {
      if (error instanceof UsageLimitError) {
        throw error;
      }
      console.error(`⚠️  Error running Agent for fixes: ${error}`);
      // Continue to next iteration even if fixes fail
    }

    // Safety: ensure the worktree is still on the PR branch before we commit or
    // push. If the agent or a hook drifted HEAD onto a stray branch, stop the
    // loop rather than landing work on the wrong branch or pushing junk.
    try {
      deps.assertOnExpectedBranch(prBranch, workingDir);
    } catch (error) {
      console.error(`\n❌ ${error instanceof Error ? error.message : String(error)}`);
      stopReason = "branch_mismatch";
      break;
    }

    // Step 6: Commit changes (first iteration creates, subsequent amend)
    try {
      if (iteration === 1) {
        deps.commitChanges("fix: address PR review feedback", workingDir);
      } else {
        deps.amendCommit(`Iteration ${iteration}: address additional review feedback`, workingDir);
      }
    } catch (error) {
      console.log(`⚠️  No changes committed: ${error}`);
    }

    // Step 7: Push changes (unless skipPush is enabled)
    // After amending (iteration 2+), force-with-lease is needed
    if (!skipPush) {
      console.log("📤 Pushing changes...");
      deps.pushChanges(prBranch, workingDir, iteration > 1);
    } else {
      console.log("⏸️  Skipping push (deferred mode)");
    }

    // Record history
    history.push({
      iteration,
      feedback: currentFeedback,
      addressed: toAddress,
      ...fixReport,
    });

    // An approval that still lists blocking items does not end the loop here:
    // the fixes just made for those items get reviewed on the next iteration.

    // Wait a moment for GitHub to process the push before next iteration
    // (only needed if we're actually pushing)
    if (!skipPush) {
      console.log("\n⏳ Waiting for GitHub to process changes...");
      await deps.waitForPush();
    }
  }

  // Every fix is followed by a review, so the final review describes the code
  // the loop leaves behind. Success means that review found nothing blocking.
  const unresolved = currentFeedback ? filterByPriority(currentFeedback.items, minPriority) : [];
  const success = currentFeedback !== null && unresolved.length === 0;

  console.log(`\n${"=".repeat(60)}`);
  console.log(
    `🏁 Auto-review loop finished after ${fixCycles} fix cycle(s) and ${history.length} review(s)`,
  );
  console.log(`   Status: ${success ? "✅ Success" : "⚠️  Incomplete"}`);
  console.log(`   Stop reason: ${stopReason}${nonConvergence ? ` (${nonConvergence})` : ""}`);
  if (unresolved.length > 0) {
    console.log(`   Unresolved ${minPriority}+ priority finding(s): ${unresolved.length}`);
  }
  console.log(`${"=".repeat(60)}\n`);

  return {
    iterations: fixCycles,
    success,
    finalFeedback: currentFeedback!,
    unresolved,
    stopReason,
    ...(nonConvergence ? { nonConvergence } : {}),
    history,
  };
}
