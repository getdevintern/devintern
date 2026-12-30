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

import { execFileSync } from "child_process";
import { join } from "path";
import { isHarnessDeferralError } from "../agent/provider-block";
import { repairSettings, runJudgingPass } from "../agent/step-agent";
import { blockerReportInstructions, fixPassOutcomeFields } from "../agent/blocked-outcome-review";
import { FIX_PASS_SUMMARY_INSTRUCTIONS, fixPassHistoryFields } from "../agent/delivery-summary";
import { SCRATCH_DIR_NOTE } from "../prompts/scratch-dir";
import type { FixPassHistoryFields } from "../agent/delivery-summary";
import { loadPrompt } from "../prompts/loader";
import { untrustedContentBlock } from "../prompts/untrusted-content";
import { DEFAULT_AUTO_REVIEW_ITERATIONS } from "./auto-review-config";
import { detectNonConvergence } from "./convergence";
import { logIterationHeader, logNonConvergence } from "./auto-review-log";
import { fixerLedgerSection, reviewerLedgerSection } from "./review-ledger";
import type { ReviewRound } from "./review-ledger";
import { harnessRoundLabel } from "../observability/harness-logs";
import { gitCredentialEnv } from "../utils/git-credentials";
import { readHeadSha } from "../utils/git-head";
import { sharedCloneGitEnv } from "../utils/shared-clone-git-env";
import { runAgentPrompt } from "./agent-prompt";
import { parseReviewFeedback } from "./parse-feedback";
import { amendCommit, assertOnExpectedBranch, commitChanges, pushChanges } from "./auto-review-git";
import { reportIterationFeedback, saveIterationArtifacts } from "./iteration-report";
import type {
  AutoReviewLoopOptions,
  AutoReviewLoopResult,
  AutoReviewStopReason,
  NonConvergenceSignal,
  ReviewFeedback,
  ReviewFeedbackItem,
  ReviewPriority,
} from "../../types/auto-review.js";
import { refreshGitHubToken } from "../code-host/github/auth";

// Kept exported here because callers and tests import them from this module.
export { amendCommit, commitChanges } from "./auto-review-git";
export { runAgentPrompt } from "./agent-prompt";
export type { AgentPromptOptions } from "./agent-prompt";
export { parseReviewFeedback } from "./parse-feedback";
export type { ParseReviewFeedbackOptions } from "./parse-feedback";

const PRIORITY_WEIGHTS: Record<ReviewPriority, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

/** What a review or fix prompt must know besides the diff or the findings. */
interface ReviewPromptContext {
  /** Earlier rounds, oldest first. */
  priorRounds?: ReviewRound[];
  /** The operator's replies as a trusted prompt section, or `""`. */
  operatorReply?: string;
}

/** What a fix prompt must know besides {@link ReviewPromptContext}. */
interface FixPromptContext extends ReviewPromptContext {
  /** The blocker the implementation reported, when it reported one. */
  reportedBlocker?: { reason?: string };
}

/**
 * Generate a review prompt for the agent based on the PR diff.
 *
 * @param repository - GitHub repository slug (`owner/repo`)
 * @param prNumber - Pull request number
 * @param prDiff - Unified diff text for the PR
 * @param iteration - Current auto-review iteration (1-based)
 * @param context - Earlier rounds (a ledger from iteration 2 on) and the operator's replies
 * @returns Prompt instructing the agent to return structured JSON feedback
 */
export function generateReviewPrompt(
  repository: string,
  prNumber: number,
  prDiff: string,
  iteration: number,
  { priorRounds = [], operatorReply = "" }: ReviewPromptContext = {},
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
      operatorReply: operatorReply ? `${operatorReply}\n\n` : "",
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
 * @param context - Earlier rounds, so the fixer keeps their fixes, the operator's replies, and the
 *   blocker the implementation reported
 * @returns Fix prompt for the agent harness
 */
export function generateFixPrompt(
  feedbackItems: ReviewFeedbackItem[],
  iteration: number,
  { priorRounds = [], operatorReply = "", reportedBlocker }: FixPromptContext = {},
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
      operatorReply: operatorReply ? `${operatorReply}\n\n` : "",
      priorRounds: fixerLedgerSection(priorRounds),
      commitInstruction,
    },
    { useAmbientOverrides: false },
  );
  // The summary lets the run's PR body and implementation stage describe what
  // this pass changed and what it verified (see `delivery-summary.ts`).
  const sections = [prompt, SCRATCH_DIR_NOTE, FIX_PASS_SUMMARY_INSTRUCTIONS];
  if (reportedBlocker) sections.push(blockerReportInstructions(reportedBlocker.reason));
  return sections.join("\n\n");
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
 * Run a git network command synchronously with code-host HTTPS credentials
 * (see {@link gitCredentialEnv}); returns stdout, throws on failure.
 */
function gitNetworkSync(args: string[], workingDir: string): string {
  return execFileSync("git", args, {
    cwd: workingDir,
    encoding: "utf-8",
    stdio: "pipe",
    env: sharedCloneGitEnv(
      args,
      gitCredentialEnv(args, process.env, { cwd: workingDir }),
      workingDir,
    ),
  });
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
  /**
   * Commit each review is about to examine. Tests pass a stub; the default
   * reads `HEAD` from the working directory.
   */
  readHeadSha: (cwd: string) => string | undefined;
}

const defaultLoopDeps: AutoReviewLoopDeps = {
  getPRDiff,
  runAgentPrompt,
  assertOnExpectedBranch,
  commitChanges,
  amendCommit,
  pushChanges,
  waitForPush: () => new Promise((resolve) => setTimeout(resolve, 2000)),
  readHeadSha,
};

/**
 * Commit a fix pass's changes: a new commit in the first iteration, amended
 * into it later. A failure is logged, not thrown.
 *
 * @param reviewedSha - `HEAD` before the fix pass
 * @returns Whether the pass's changes are committed. The agent may have
 *   committed them itself, so this is judged by `HEAD` having moved.
 */
function commitFix(
  deps: AutoReviewLoopDeps,
  iteration: number,
  workingDir: string,
  reviewedSha: string | undefined,
): boolean {
  try {
    if (iteration === 1) {
      deps.commitChanges("fix: address PR review feedback", workingDir);
    } else {
      deps.amendCommit(`Iteration ${iteration}: address additional review feedback`, workingDir);
    }
  } catch (error) {
    console.log(`⚠️  No changes committed: ${error}`);
    return false;
  }
  const head = deps.readHeadSha(workingDir);
  return reviewedSha !== undefined && head !== undefined && head !== reviewedSha;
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
    stepAgent,
    maxIterations = DEFAULT_AUTO_REVIEW_ITERATIONS,
    minPriority = "medium",
    workingDir,
    outputDir,
    skipPush = false,
    operatorReply,
    reportedBlocker,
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
  // Declared outside the loop so the result still names the last review's commit
  // when the loop breaks before recording that review (branch mismatch).
  let reviewCommitSha: string | undefined;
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
    await refreshGitHubToken();
    const prDiff = deps.getPRDiff(baseBranch, workingDir);
    // The review describes HEAD as it is now, before this round's fixes.
    reviewCommitSha = deps.readHeadSha(workingDir);

    // Step 2: Generate review prompt and request feedback
    if (iteration === 1) {
      console.log("🔍 Requesting initial PR review...");
    } else {
      console.log(
        `🔍 Re-reviewing PR to check if iteration ${iteration - 1} fixes resolved issues...`,
      );
    }
    const reviewPrompt = generateReviewPrompt(repository, prNumber, prDiff, iteration, {
      priorRounds: history,
      operatorReply,
    });
    const agentReviewOutput = await runJudgingPass(deps.runAgentPrompt, {
      step: stepAgent,
      own: { harness, path: executablePath },
      prompt: reviewPrompt,
      workingDir,
      options: {
        label: harnessRoundLabel("review", iteration),
        verdict: true,
        usageStep: "auto-review",
      },
    });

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
        commitSha: reviewCommitSha,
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
        commitSha: reviewCommitSha,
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
        commitSha: reviewCommitSha,
      });
      break;
    }

    console.log(`\n🔧 Addressing ${toAddress.length} ${minPriority}+ priority issue(s)...\n`);

    // Step 5: Generate fix prompt and run Agent to address issues
    const fixPrompt = generateFixPrompt(toAddress, iteration, {
      priorRounds: history,
      operatorReply,
      reportedBlocker,
    });
    console.log("🤖 Running Agent to address feedback...");
    fixCycles++;

    let fixReport: FixPassHistoryFields = {};
    let fixOutput: string | undefined;
    try {
      fixOutput = await deps.runAgentPrompt(fixPrompt, workingDir, harness, executablePath, {
        label: harnessRoundLabel("review fix", iteration),
        usageStep: "auto-review-fix",
        settings: repairSettings(stepAgent, harness.name),
      });
      fixReport = fixPassHistoryFields(fixOutput);
    } catch (error) {
      if (isHarnessDeferralError(error)) {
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
      // This review ran, so it belongs in the history even though the fixes it
      // asked for were never committed. Without the entry the recorded stage
      // omits the review and its `commitSha` falls back to the previous round.
      history.push({
        iteration,
        feedback: currentFeedback,
        addressed: [],
        commitSha: reviewCommitSha,
      });
      break;
    }

    // Step 6: Commit changes (first iteration creates, subsequent amend)
    const fixCommitted = commitFix(deps, iteration, workingDir, reviewCommitSha);

    // Step 7: Push changes (unless skipPush is enabled)
    // After amending (iteration 2+), force-with-lease is needed
    if (!skipPush) {
      console.log("📤 Pushing changes...");
      await refreshGitHubToken();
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
      ...(reportedBlocker ? fixPassOutcomeFields(fixOutput, fixCommitted) : {}),
      commitSha: reviewCommitSha,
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
    commitSha: reviewCommitSha,
    history,
  };
}
