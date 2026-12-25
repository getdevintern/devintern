import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { UsageLimitError } from "@devintern/agent-harness";
import { captureError } from "@devintern/utils";
import { reportStepHarnessSuccess } from "../agent/harness-limit-hold";
import { readPublishedBranch } from "../agent/run-harness-git";
import { GitHubReviewsClient } from "../code-host/github/reviews";
import { beginRun, endRun } from "../state/run-recorder";
import { failureFromError } from "../state/run-outcome";
import type { RunFailure } from "../state/run-outcome";
import type { RunOutcomeDetail } from "../state/run-recorder";
import { WorkerState } from "../state/worker-state";
import { formatReviewPrompt } from "../review/formatter";
import { closedPrState, replyToClosedPrMention } from "../review/closed-pr-mention";
import type { ClosedPrState } from "../review/closed-pr-mention";
import { isBotAuthored } from "../review/mention-trigger";
import { Utils } from "../utils";
import { hasUncommittedWork } from "../utils/git-stage";
import { WorktreeBusyError } from "../worker/usage-limit-protocol";
import {
  processReviewComment,
  processReviewEvent,
  reviewMentionsBot,
  shouldProcessReview,
} from "../code-host/github/webhook";
import type {
  IssueCommentEvent,
  ProcessedReviewComment,
  PullRequestReviewEvent,
  WebhookServerConfig,
} from "../../types/github-webhooks";

import { debugLog, handleUsageLimit, resolveActiveHarness, reviewQueue, runtime } from "./runtime";
import type { WebhookDeliveryRef } from "./runtime";
import { keepAuthorizedComments, refuseReview } from "./review-guards";
import { listenerMayAct } from "./public-access";
import { botMentionCandidates } from "../acquirers/mention-sweep";
import { classifyWebhookError } from "./webhook-errors";
import type { ReviewGitContext } from "./review-git";
import {
  commitUncommittedReviewChanges,
  configureReviewGitAuthor,
  countCommitsAhead,
  filterAddressedReviewComments,
  prepareRepository,
  publishReviewChanges,
  resolveReviewGitAuthor,
  restoreReviewBranch,
  runTriggeredAutoReview,
} from "./review-git";
import { ensureWorkerFailover } from "../worker/failover";
import { isHarnessDeferralError } from "../agent/provider-block";
import { deferIfProviderBlocked, selectHarnessForEvent } from "./provider-block-defer";
import { runAgentHarnessForReview } from "./agent-review";

/**
 * Trigger phrases that indicate the reviewer wants an auto-review loop
 * instead of addressing specific comments.
 */
/** Delay before retrying a review whose worktree another job holds. */
const WORKTREE_BUSY_RETRY_MS = 60_000;

const AUTO_REVIEW_TRIGGER_PHRASES = [
  "enhance",
  "improve",
  "improve pr",
  "improve this",
  "improve this pr",
  "make it better",
  "polish",
  "refine",
  "clean up",
  "cleanup",
  "self-review",
  "self review",
  "auto-review",
  "auto review",
  "review yourself",
  "review it",
];

/**
 * Detect auto-review trigger phrases in a review body (after stripping bot mention).
 *
 * @param reviewBody - Review summary comment body
 * @param botName - Bot login used to strip `@mentions`
 */
function isAutoReviewTrigger(reviewBody: string | null, botName?: string): boolean {
  if (!reviewBody) return false;

  // Remove bot mention if present (e.g., "@devintern[bot]" or "@devintern")
  let normalizedBody = reviewBody.toLowerCase().trim();
  if (botName) {
    // Strip [bot] suffix from botName if present to get the base name
    const baseBotName = botName.toLowerCase().replace(/\[bot\]$/, "");

    // Remove various forms of bot mention (with and without [bot] suffix)
    normalizedBody = normalizedBody
      .replace(new RegExp(`@${baseBotName}\\[bot\\]`, "g"), "")
      .replace(new RegExp(`@${baseBotName}`, "g"), "")
      .trim();
  }

  // Check if the remaining text matches a trigger phrase
  return AUTO_REVIEW_TRIGGER_PHRASES.some(
    (phrase) => normalizedBody === phrase || normalizedBody === phrase + ".",
  );
}

/** A held event is acknowledged like a handled one, without any work. */
async function unlessHeld(fullName: string, work: () => Promise<void>): Promise<void> {
  if (await listenerMayAct({ provider: "github", projectPath: fullName })) await work();
}

/** Release a failed event's delivery claim: handled when permanent, else retryable. */
function settleFailedDelivery(delivery: WebhookDeliveryRef | undefined, permanent: boolean): void {
  if (!delivery || !runtime.queue) return;
  if (permanent) {
    runtime.queue.completeDelivery(delivery.source, delivery.externalId);
  } else {
    runtime.queue.abandonDelivery(delivery.source, delivery.externalId);
  }
}

/**
 * Run {@link processReviewAsync} with SQLite queue status updates.
 *
 * @param eventId - Persisted queue event id, if any
 * @param event - Pull request review webhook payload
 * @param config - Server configuration
 * @param delivery - Provider delivery claim to settle when processing ends
 */
export async function processReviewWithPersistence(
  eventId: string | undefined,
  event: PullRequestReviewEvent,
  config: WebhookServerConfig,
  delivery?: WebhookDeliveryRef,
): Promise<void> {
  // Mark as processing
  if (eventId && runtime.queue) {
    runtime.queue.markProcessing(eventId);
  }

  try {
    await unlessHeld(event.repository.full_name, () => {
      // Return to a recovered agent, or hold the event while the network is refused.
      selectHarnessForEvent();
      return processReviewAsync(event, config);
    });

    // Record the delivery as handled first, so a crash before the row is
    // removed cannot make a later redelivery run it again.
    if (delivery && runtime.queue) {
      runtime.queue.completeDelivery(delivery.source, delivery.externalId);
    }
    // Mark as completed (removes from queue)
    if (eventId && runtime.queue) {
      runtime.queue.markCompleted(eventId);
    }
  } catch (error) {
    const rerun = () => processReviewWithPersistence(eventId, event, config, delivery);
    if (deferIfProviderBlocked(error, eventId, rerun)) return;
    if (error instanceof UsageLimitError) {
      // Deferred by an account-global usage limit — fail over to the next
      // harness (or pause and re-queue for after reset) instead of counting
      // a failure. The delivery stays in flight until the retry settles.
      handleUsageLimit(error);
      if (eventId && runtime.queue) {
        runtime.queue.requeuePending(eventId);
      }
      reviewQueue
        .add(() => processReviewWithPersistence(eventId, event, config, delivery))
        .catch((e) => console.error("❌ Error reprocessing deferred review:", e));
      return;
    }
    if (error instanceof WorktreeBusyError) {
      // Another job holds this branch's worktree. Keep the event pending (no
      // attempt consumed, no error report) and retry once that job is likely
      // done. The delivery stays in flight until the retry settles.
      console.log(`⏳ ${error.message}; retrying in ${WORKTREE_BUSY_RETRY_MS / 1000}s`);
      if (eventId && runtime.queue) {
        runtime.queue.requeuePending(eventId);
      }
      setTimeout(() => {
        reviewQueue
          .add(() => processReviewWithPersistence(eventId, event, config, delivery))
          .catch((e) => console.error("❌ Error reprocessing deferred review:", e));
      }, WORKTREE_BUSY_RETRY_MS);
      return;
    }
    const permanent = classifyWebhookError(error) === "permanent";
    if (eventId && runtime.queue) {
      // Permanent failures are terminal (ack + record); transient ones retry.
      if (permanent) {
        runtime.queue.markCompleted(eventId);
      } else {
        runtime.queue.markFailed(eventId, (error as Error).message);
      }
    }
    settleFailedDelivery(delivery, permanent);
    captureError(error, {
      stage: "webhook-review",
      pr: `${event.repository.full_name}#${event.pull_request.number}`,
    });
    throw error; // Re-throw so the queue's catch handler logs it
  }
}

/**
 * Run {@link processIssueCommentAsync} with SQLite queue status updates.
 *
 * @param eventId - Persisted queue event id, if any
 * @param event - Issue comment webhook payload
 * @param config - Server configuration
 * @param delivery - Provider delivery claim to settle when processing ends
 */
export async function processIssueCommentWithPersistence(
  eventId: string | undefined,
  event: IssueCommentEvent,
  config: WebhookServerConfig,
  delivery?: WebhookDeliveryRef,
): Promise<void> {
  if (eventId && runtime.queue) {
    runtime.queue.markProcessing(eventId);
  }

  try {
    await unlessHeld(event.repository.full_name, () => {
      // Return to a recovered agent, or hold the event while the network is refused.
      selectHarnessForEvent();
      return processIssueCommentAsync(event, config);
    });

    if (delivery && runtime.queue) {
      runtime.queue.completeDelivery(delivery.source, delivery.externalId);
    }
    if (eventId && runtime.queue) {
      runtime.queue.markCompleted(eventId);
    }
  } catch (error) {
    const rerun = () => processIssueCommentWithPersistence(eventId, event, config, delivery);
    if (deferIfProviderBlocked(error, eventId, rerun)) return;
    if (error instanceof UsageLimitError) {
      handleUsageLimit(error);
      if (eventId && runtime.queue) {
        runtime.queue.requeuePending(eventId);
      }
      reviewQueue
        .add(() => processIssueCommentWithPersistence(eventId, event, config, delivery))
        .catch((e) => console.error("❌ Error reprocessing deferred PR comment:", e));
      return;
    }
    const permanent = classifyWebhookError(error) === "permanent";
    if (eventId && runtime.queue) {
      if (permanent) {
        runtime.queue.markCompleted(eventId);
      } else {
        runtime.queue.markFailed(eventId, (error as Error).message);
      }
    }
    settleFailedDelivery(delivery, permanent);
    // Usage-limit deferrals are re-queued, not failures; everything else is a
    // PR-comment processing the user expected to happen.
    captureError(error, {
      stage: "webhook-comment",
      pr: `${event.repository.full_name}#${event.issue.number}`,
      eventId,
    });
    throw error; // Re-throw so the queue's catch handler logs it
  }
}

/**
 * Process a top-level PR comment by adapting it into a review-shaped event and
 * routing it through the same batch pipeline as `commented`/`changes_requested`
 * reviews. Fetches the PR to resolve the head branch (the issue_comment payload
 * doesn't carry it), then defers the bot-mention gate to {@link processReviewAsync}.
 *
 * @param event - Issue comment webhook payload (already confirmed to be on a PR)
 * @param config - Server configuration
 */
export async function processIssueCommentAsync(
  event: IssueCommentEvent,
  config: WebhookServerConfig,
): Promise<void> {
  const [owner, repo] = event.repository.full_name.split("/");
  const prNumber = event.issue.number;

  console.log(`\n📋 Resolving PR #${prNumber} for comment on ${owner}/${repo}`);

  const githubClient = new GitHubReviewsClient({ preferAppAuth: true });
  const pr = await githubClient.getPullRequest(owner, repo, prNumber);

  // Adapt the comment into a synthetic "commented" review so the existing
  // review pipeline (comment fetch, mention gate, worktree, agent, push) applies
  // unchanged. The comment body becomes the review body, which is where the
  // mention check and auto-review trigger look.
  const syntheticEvent: PullRequestReviewEvent = {
    action: "submitted",
    review: {
      id: event.comment.id,
      user: event.comment.user,
      body: event.comment.body,
      state: "commented",
      commit_id: pr.head.sha,
      submitted_at: event.comment.created_at,
      html_url: event.comment.html_url,
    },
    pull_request: {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      state: pr.state,
      merged: pr.merged,
      merged_at: pr.merged_at,
      html_url: pr.html_url,
      user: event.issue.user,
      // The PR's own head repository, so the fork refusal applies here too.
      head: { ref: pr.head.ref, sha: pr.head.sha, repo: pr.head.repo },
      base: { ref: pr.base.ref, sha: "", repo: event.repository },
    },
    repository: event.repository,
    sender: event.sender,
    installation: event.installation,
  };

  await processReviewAsync(syntheticEvent, config);
}

/**
 * Add hooray reactions to top-level review comments after a successful fix.
 *
 * @param client - GitHub reviews client
 * @param owner - Repository owner
 * @param repo - Repository name
 * @param comments - Comments to mark as addressed
 * @param verbose - Log reaction failures when true
 */
async function markCommentsAsAddressed(
  client: GitHubReviewsClient,
  owner: string,
  repo: string,
  comments: ProcessedReviewComment[],
  _verbose = false,
): Promise<void> {
  if (comments.length === 0) {
    return;
  }

  // Local dedupe marker: record every in-scope comment (replies included) so
  // the thread dedupes fully. Reactions skip replies — the thread root carries
  // the single human-readable 🎉.
  const workerState = new WorkerState();
  try {
    workerState.markCommentsAddressed(
      `${owner}/${repo}`,
      "review",
      comments.map((c) => c.id),
    );
  } finally {
    workerState.close();
  }

  const topLevelComments = comments.filter((c) => !c.isReply);
  const replyCount = comments.length - topLevelComments.length;

  if (replyCount > 0) {
    console.log(`   Skipping ${replyCount} reply comment(s) (only marking top-level)`);
  }

  if (topLevelComments.length === 0) {
    console.log(`   No top-level comments to mark`);
    return;
  }

  console.log(`🎉 Marking ${topLevelComments.length} comment(s) as addressed...`);
  let successCount = 0;
  let failCount = 0;

  for (const comment of topLevelComments) {
    try {
      await client.addReactionToComment(owner, repo, comment.id, "hooray");
      successCount++;
    } catch (error) {
      failCount++;
      // Cosmetic only — dedupe is local, so a reaction failure can never
      // cause the comment to be re-processed.
      console.warn(
        `   ⚠️  Failed to add reaction to comment ${comment.id}: ${(error as Error).message}`,
      );
    }
  }

  if (successCount > 0) {
    console.log(`🎉 Reacted to ${successCount} comment(s) (visual feedback)`);
  }
  if (failCount > 0) {
    console.warn(`⚠️  Failed to mark ${failCount} comment(s) (cosmetic only)`);
  }
}

/**
 * Drop this process's lease on a review worktree, keeping the directory for
 * the next review of the branch (deps stay cached).
 */
function releaseLeasedWorktree(worktreePath: string | null): void {
  if (worktreePath) Utils.releaseReviewWorktree(worktreePath);
}

/** Real uncommitted work (sandbox placeholders excluded); `false` when git fails. */
function hasLeftoverWork(worktreePath: string): boolean {
  const work = hasUncommittedWork(worktreePath);
  return work.success && work.dirty;
}

/**
 * A review or comment on a PR that is no longer open: when it @mentions the
 * bot and its author has push access (the same gates as a run), reply once on
 * the PR instead of running. The webhook delivery id dedupes redeliveries.
 * Anything else is skipped silently, as before. Only the review body (or the
 * comment body of an `issue_comment`) is checked for the mention.
 *
 * @param event - Review (or comment adapted into a review) on the closed PR
 * @param state - Whether the PR was merged or closed
 */
async function handleClosedPrMention(
  event: PullRequestReviewEvent,
  state: ClosedPrState,
): Promise<void> {
  const githubClient = new GitHubReviewsClient({ preferAppAuth: true });
  const [owner, repo] = event.repository.full_name.split("/");
  const prNumber = event.pull_request.number;
  const botName = (await githubClient.getBotUsername(owner, repo)) ?? undefined;
  if (
    isBotAuthored(event.review, botName ? [botName] : []) ||
    !reviewMentionsBot(event, [], botName)
  ) {
    console.log(`⏭️  Skipping review on ${owner}/${repo}#${prNumber}: PR is ${state} (not open)`);
    return;
  }
  const actor = event.review.user.login;
  if (!(await githubClient.userHasPushAccessOrThrow(owner, repo, actor))) {
    console.log(
      `⛔ Skipping mention on ${state} PR ${owner}/${repo}#${prNumber}: @${actor} does not have push access`,
    );
    return;
  }
  await replyToClosedPrMention(
    { repo: `${owner}/${repo}`, prNumber, state, actor },
    (body) => githubClient.postPullRequestComment(owner, repo, prNumber, body),
    "[webhook]",
  );
}

/**
 * Process a review: on a closed or merged PR, at most a reply to an @mention
 * (no run); otherwise the full review run.
 *
 * @param event - Pull request review webhook payload
 * @param config - Server configuration
 */
async function processReviewAsync(
  event: PullRequestReviewEvent,
  config: WebhookServerConfig,
): Promise<void> {
  const closed = closedPrState(event.pull_request);
  if (closed) {
    await handleClosedPrMention(event, closed);
    return;
  }
  await processOpenPrReviewAsync(event, config);
}

/**
 * Write the prompt to a fresh private temp directory (outside the worktree to
 * avoid git issues), run the agent against it, and remove the directory.
 */
async function runAgentWithPromptFile(
  prompt: string,
  prNumber: number,
  worktreePath: string,
): ReturnType<typeof runAgentHarnessForReview> {
  const promptDir = mkdtempSync(join(tmpdir(), `devintern-review-prompt-${prNumber}-`));
  try {
    const promptFile = join(promptDir, "prompt.md");
    writeFileSync(promptFile, prompt, { encoding: "utf8", mode: 0o600 });
    console.log(`💾 Saved review prompt to: ${promptFile}`);
    return await runAgentHarnessForReview(promptFile, worktreePath);
  } finally {
    rmSync(promptDir, { recursive: true, force: true });
  }
}

/**
 * A usage limit or network block is not this event's failure: signal the
 * wrapper to fail over to the next harness, or to hold the event until one is
 * usable again.
 *
 * @param result - Outcome of the agent run
 * @param harness - Harness the run used, charged with a usage limit
 */
function throwIfAgentDeferred(
  result: Awaited<ReturnType<typeof runAgentWithPromptFile>>,
  harness: string,
): void {
  if (result.providerBlocked) throw result.providerBlocked;
  if (result.usageLimited) {
    throw new UsageLimitError(result.usageResetHint, undefined, result.usageSource, harness);
  }
}

/**
 * Process a `changes_requested` review: worktree, agent, commit, push, reactions.
 *
 * @param event - Pull request review webhook payload
 * @param config - Server configuration
 */
async function processOpenPrReviewAsync(
  event: PullRequestReviewEvent,
  config: WebhookServerConfig,
): Promise<void> {
  const [owner, repo] = event.repository.full_name.split("/");
  const prNumber = event.pull_request.number;
  const branch = event.pull_request.head.ref;

  console.log(`\n📋 Processing review for ${owner}/${repo}#${prNumber}`);

  let runStatus: "succeeded" | "failed" | "deferred" = "succeeded";
  let runReason: string | undefined;
  let runOutcome: RunOutcomeDetail = {};
  /** Record a failed run with its class and stage (one statement per exit path). */
  const fail = (reason: string, failure: RunFailure): void => {
    runStatus = "failed";
    runReason = reason;
    runOutcome = { failure };
  };
  let leasedWorktree: string | null = null;

  try {
    // Initialize GitHub client (App-first so the bot identity resolves)
    const githubClient = new GitHubReviewsClient({ preferAppAuth: true });

    // Get GitHub App author info if available (for commit attribution). In serve
    // mode we always prefer the bot identity when App credentials exist, even if
    // a GITHUB_TOKEN is also set.
    const gitAuthor = await resolveReviewGitAuthor(config);

    // Fetch ALL review comments for the PR (not just from this review)
    console.log("📥 Fetching review comments...");
    const allRawComments = await githubClient.getPullRequestReviewComments(owner, repo, prNumber);

    console.log(`   Found ${allRawComments.length} total comment(s)`);

    // Local dedupe: filter out comments this worker already addressed. GitHub
    // reactions are visual feedback only and carry no gating meaning.
    const { rawComments, alreadyAddressed } = filterAddressedReviewComments(
      owner,
      repo,
      allRawComments,
    );

    if (alreadyAddressed > 0) {
      console.log(`   ${alreadyAddressed} already addressed (skipping)`);
    }
    console.log(`   ${rawComments.length} remaining to address`);

    // Check bot mention requirement (deferred from handleWebhook to avoid blocking 200 response)
    // Use ALL comments (before filtering addressed) so we don't miss mentions in addressed comments
    const allProcessedComments = allRawComments.map(processReviewComment);
    const botName = await githubClient.getBotUsername(owner, repo);
    const botNameOrUndefined = botName || undefined;
    const botCandidates = botMentionCandidates(botName);
    debugLog(config, `Bot username: ${botName || "unknown"}`);

    if (
      !shouldProcessReview(event, {
        requireBotMention: true,
        botName: botNameOrUndefined,
        comments: allProcessedComments,
      })
    ) {
      const reason = botName
        ? `No @${botName} mention found in review`
        : "No bot mention found in review";
      console.log(`⏭️  Skipping review: ${reason}`);
      return;
    }

    if (botName) {
      console.log(`   Bot mention: @${botName} detected`);
    }

    // Permission gate: only users who can push to the repo may direct the
    // agent. Anyone can comment on a public repo; without this check a
    // drive-by @mention from a read-only user would trigger an agent run.
    // An API error (5xx, rate limit) is not a denial: it propagates to the
    // persistence wrapper, which classifies it and retries transient failures
    // through the webhook queue. The agent never runs without a confirmed grant.
    const actor = event.review.user.login;
    const actorHasPushAccess = await githubClient.userHasPushAccessOrThrow(owner, repo, actor);
    if (!actorHasPushAccess) {
      console.log(
        `⛔ Skipping review: @${actor} does not have push access to ${owner}/${repo} ` +
          `(mention-triggered automation requires write, maintain, or admin permission)`,
      );
      return;
    }
    debugLog(config, `Permission gate passed for @${actor}`);

    const mention = { comments: allRawComments, botName: botNameOrUndefined, botCandidates };
    if (await refuseReview(githubClient, event, mention)) return;
    const authorizedComments = await keepAuthorizedComments(
      githubClient,
      { owner, repo, prNumber },
      rawComments,
      botCandidates,
    );

    // Attribute every harness execution this review performs to a durable run so
    // its transcript surfaces on the dashboard. Without an active run the sink
    // writes an unattributable `norun__nokey` log that `listRunHarnessLogs`
    // can never match.
    beginRun({
      origin: "pr_mention",
      repo: `${owner}/${repo}`,
      prNumber,
      prUrl: event.pull_request.html_url,
      branch,
      harness: resolveActiveHarness().harness.name,
    });

    // Process unaddressed comments for feedback
    const processedComments = authorizedComments.map(processReviewComment);

    // Build feedback object
    const feedback = processReviewEvent(event, processedComments);

    // Prepare the single reusable worktree for this review
    console.log(`🌿 Preparing worktree for branch: ${branch}`);
    const worktreePath = await prepareRepository(branch, config.debug);
    leasedWorktree = worktreePath;

    if (!worktreePath) {
      console.error("❌ Failed to prepare repository");
      fail("Failed to prepare repository", { outcomeClass: "internal", stage: "worktree_setup" });
      return;
    }

    // Set git config for bot author if available (so Agent's commits are attributed to bot)
    if (gitAuthor) {
      await configureReviewGitAuthor(worktreePath, gitAuthor, config);
    }

    // Check if this is an auto-review trigger (e.g., "@bot enhance", "@bot improve")
    const reviewBody = event.review.body;
    const isAutoReviewRequest = isAutoReviewTrigger(reviewBody, botNameOrUndefined);

    if (isAutoReviewRequest && config.autoReview) {
      await runTriggeredAutoReview({
        owner,
        repo,
        prNumber,
        branch,
        baseBranch: event.pull_request.base.ref,
        worktreePath,
        config,
        reviewBody,
      });
      return;
    }

    // Format prompt for Agent
    const prompt = formatReviewPrompt(feedback);

    // Recorded before the agent can rebase or amend the PR branch.
    const lease = await readPublishedBranch({ cwd: worktreePath });

    // Run Agent to address the feedback
    console.log("🤖 Running Agent to address review feedback...");
    // Captured before the spawn: a limit window can end during the run and
    // change the active harness.
    const agentHarness = resolveActiveHarness().harness.name;
    const agentResult = await runAgentWithPromptFile(prompt, prNumber, worktreePath);

    const hitMaxTurns = agentResult.maxTurnsReached === true;

    throwIfAgentDeferred(agentResult, agentHarness);

    if (!agentResult.success) {
      console.error(`❌ Agent failed: ${agentResult.message}`);
      fail(agentResult.message, { outcomeClass: "agent", stage: "address_review" });
      return;
    }

    // The agent got through, so a later network block starts from the short wait.
    ensureWorkerFailover().recordSuccess(agentHarness);

    if (hitMaxTurns) {
      console.warn("⚠️  Agent hit max turns limit");
    }

    const hookRetries = parseInt(process.env.HOOK_RETRIES || "10", 10);
    const { harness, path: executablePath } = resolveActiveHarness();
    const maxTurns = parseInt(process.env.CLAUDE_MAX_TURNS || "500", 10);

    const ctx: ReviewGitContext = {
      owner,
      repo,
      prNumber,
      branch,
      baseBranch: event.pull_request.base.ref,
      worktreePath,
      config,
      gitAuthor,
      harness,
      executablePath,
      maxTurns,
      hookRetries,
      lease,
    };

    // Verify Agent didn't switch branches during execution (e.g., checking out main for comparison)
    if (!(await restoreReviewBranch(ctx))) {
      fail("Agent left the review branch", { outcomeClass: "agent", stage: "address_review" });
      return;
    }

    // Check for uncommitted changes (indicates Agent didn't commit or hook failed).
    // Untracked sandbox placeholders do not count: commitChanges would skip them
    // and report "No changes to commit", failing a run whose fix is committed.
    const hasUncommitted = hasLeftoverWork(worktreePath);

    // Check if there are commits to push
    const commitsAhead = await countCommitsAhead(worktreePath, branch);

    if (!hasUncommitted && commitsAhead === 0) {
      console.warn("⚠️  No changes were made by @devintern/code");
      // Still continue to mark comments as addressed if Agent determined no changes needed
    } else if (hasUncommitted) {
      // Agent left uncommitted changes - try to commit with hook retry logic
      console.log("\n📝 Agent left changes uncommitted, committing now...");
      if (!(await commitUncommittedReviewChanges(ctx))) {
        fail("Failed to commit review changes", { outcomeClass: "agent", stage: "commit" });
        return;
      }
    }

    // Re-check commits to push after potential commit
    const finalCommitsAhead = await countCommitsAhead(worktreePath, branch);

    if (finalCommitsAhead === 0) {
      console.warn("⚠️  No new commits to push - Agent may not have made any changes");
      // Still continue to mark comments as addressed
    } else if (!(await publishReviewChanges(ctx, finalCommitsAhead))) {
      fail("Failed to publish review changes", { outcomeClass: "internal", stage: "publish" });
      return;
    }

    // Mark comments as addressed with hooray reaction
    await markCommentsAsAddressed(githubClient, owner, repo, processedComments, config.debug);

    // The quota works, so a remembered text limit was not confirmed.
    reportStepHarnessSuccess(agentHarness);

    console.log(`\n✅ Successfully addressed review for PR #${prNumber}`);
  } catch (error) {
    if (error instanceof WorktreeBusyError) {
      runStatus = "deferred";
      runReason = error.message;
      throw error;
    }
    if (isHarnessDeferralError(error)) {
      // Usage limit or network block: propagate to the persistence wrapper so
      // it can fail over to the next harness (or re-queue for later) without burning the event as a failure.
      runStatus = "deferred";
      runReason = (error as Error).message;
      throw error;
    }
    fail((error as Error).message, failureFromError(error, "address_review"));
    console.error(`❌ Error processing review: ${(error as Error).message}`);
    if (config.debug) {
      console.error((error as Error).stack);
    }
    // Propagate so the persistence wrapper can classify the failure: permanent
    // errors are acknowledged and recorded, transient ones retry. The wrapper
    // reports the error to tracking (with the PR context) exactly once.
    throw error;
  } finally {
    // No-op when no run was started (or it already failed to open).
    endRun(runStatus, runReason, runOutcome);
    // Keep the worktree (reused across reviews of the same PR, deps stay
    // cached) but drop the lease so later cleanups may count it as idle.
    releaseLeasedWorktree(leasedWorktree);
  }
  // Worktrees from other branches are pruned by prepareReviewWorktree on the
  // next review once they are idle.
}
