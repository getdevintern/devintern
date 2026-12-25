/**
 * Close the loop on review feedback on GitHub: mark it handled locally, react
 * to the comments that were changed, and answer the rest. Shared by
 * `address-review` and `webhook serve`.
 */
import type {
  ProcessedConversationComment,
  ProcessedReviewComment,
} from "../../../types/github-webhooks";
import {
  dashboardOutcome,
  isChanged,
  renderReplies,
  renderUnstructuredReply,
  resultsToAnswer,
} from "../../review/feedback-outcomes";
import type { FeedbackResolution, FeedbackResult } from "../../review/feedback-outcomes";
import { dashboardFeedbackReply } from "../../review/dashboard-feedback";
import type { DashboardFeedbackTrigger } from "../../review/mention-trigger";
import { WorkerState } from "../../state/worker-state";
import type { GitHubReviewsClient } from "./reviews";

/** The pull request whose feedback is settled. */
interface PullRequestRef {
  owner: string;
  repo: string;
  prNumber: number;
}

/** Feedback of one run that exists on GitHub. */
export interface GitHubFeedback {
  comments: ProcessedReviewComment[];
  conversationComments: ProcessedConversationComment[];
  /** Reviews whose own body was part of the feedback. */
  reviewBodyIds: number[];
}

/** Record the feedback as handled, so no later run processes it again. */
function markHandled(repoSlug: string, feedback: GitHubFeedback): void {
  const workerState = new WorkerState();
  try {
    // A review body has no reaction API; the local marker is its only dedupe.
    workerState.markCommentsAddressed(repoSlug, "review_body", feedback.reviewBodyIds);
    // Replies included: the local marker is per comment, not per thread.
    workerState.markCommentsAddressed(
      repoSlug,
      "review",
      feedback.comments.map((comment) => comment.id),
    );
    workerState.markCommentsAddressed(
      repoSlug,
      "conversation",
      feedback.conversationComments.map((comment) => comment.id),
    );
  } finally {
    workerState.close();
  }
}

/**
 * The changed inline comments that carry a 🎉. A reply is left out only when
 * its thread root gets one in the same run. The root of a follow-up was settled
 * by an earlier run, often with an answer instead of a 🎉, so the follow-up
 * needs its own.
 */
function changedThreadComments(
  comments: ProcessedReviewComment[],
  resolution: FeedbackResolution,
): ProcessedReviewComment[] {
  const changed = comments.filter((comment) => isChanged(resolution, "review", comment.id));
  const changedRoots = new Set(
    changed.filter((comment) => !comment.isReply).map((comment) => comment.id),
  );
  return changed.filter(
    ({ isReply, threadRootId }) =>
      !isReply || threadRootId === undefined || !changedRoots.has(threadRootId),
  );
}

/** Add 🎉 to each comment. Visual feedback only: a failure is logged. */
async function react(
  label: string,
  ids: number[],
  addReaction: (id: number) => Promise<void>,
): Promise<void> {
  if (ids.length === 0) return;
  let successCount = 0;
  for (const id of ids) {
    try {
      await addReaction(id);
      successCount++;
    } catch (error) {
      const { message } = error as Error;
      const hint = message.includes("not accessible by integration")
        ? " (the App installation lacks reaction permissions; dedupe is local, so this is cosmetic only)"
        : "";
      console.warn(`   ⚠️  Could not add 🎉 to ${label} ${id}: ${message}${hint}`);
    }
  }
  if (successCount > 0) {
    console.log(`   🎉 Reacted to ${successCount} ${label}(s) (visual feedback)`);
  }
}

/** Run one post. The work is done, so a failure must not fail (or repeat) the run. */
async function tryPost(what: string, post: () => Promise<unknown>): Promise<void> {
  try {
    await post();
    console.log(`   💬 Posted ${what}`);
  } catch (error) {
    console.warn(`   ⚠️  Could not post ${what}: ${(error as Error).message}`);
  }
}

/** Answer in the comments' threads, and everything else in one PR comment. */
async function postReplies(
  client: GitHubReviewsClient,
  { owner, repo, prNumber }: PullRequestRef,
  feedback: GitHubFeedback,
  resolution: FeedbackResolution,
): Promise<void> {
  const byThread = new Map<number, FeedbackResult[]>();
  const outsideThreads: FeedbackResult[] = [];
  for (const result of resultsToAnswer(resolution)) {
    if (result.item.kind !== "review") {
      outsideThreads.push(result);
      continue;
    }
    const { sourceId } = result.item;
    const comment = feedback.comments.find((candidate) => candidate.id === sourceId);
    const rootId = comment?.threadRootId ?? sourceId;
    byThread.set(rootId, [...(byThread.get(rootId) ?? []), result]);
  }
  for (const [rootId, results] of byThread) {
    const body = renderReplies(results, resolution.confidential, { inThread: true });
    await tryPost(`the reply to review comment ${rootId}`, () =>
      client.replyToComment(owner, repo, prNumber, rootId, body),
    );
  }
  const body =
    outsideThreads.length > 0
      ? renderReplies(outsideThreads, resolution.confidential)
      : renderUnstructuredReply(resolution);
  if (body) {
    await tryPost("the answer to the feedback", () =>
      client.postPullRequestComment(owner, repo, prNumber, body),
    );
  }
}

/**
 * Settle one run's feedback on its pull request.
 *
 * The local marks come first: whatever fails on GitHub afterwards, a retry
 * neither runs the agent again nor posts a reply twice.
 */
export async function settleGitHubFeedback(
  client: GitHubReviewsClient,
  pr: PullRequestRef,
  feedback: GitHubFeedback,
  resolution: FeedbackResolution,
): Promise<void> {
  const { owner, repo } = pr;
  markHandled(`${owner}/${repo}`, feedback);
  const changedComments = changedThreadComments(feedback.comments, resolution);
  await react(
    "review comment",
    changedComments.map((comment) => comment.id),
    (id) => client.addReactionToComment(owner, repo, id, "hooray"),
  );
  await react(
    "conversation comment",
    feedback.conversationComments
      .filter((comment) => isChanged(resolution, "conversation", comment.id))
      .map((comment) => comment.id),
    (id) => client.addReactionToIssueComment(owner, repo, id, "hooray"),
  );
  await postReplies(client, pr, feedback, resolution);
}

/** Leave the worker's reply on the PR for a request typed in the dashboard. */
export async function postDashboardReply(
  client: GitHubReviewsClient,
  { owner, repo, prNumber }: PullRequestRef,
  request: DashboardFeedbackTrigger,
  resolution: FeedbackResolution,
): Promise<void> {
  const { outcome, answer } = dashboardOutcome(resolution);
  await tryPost("the dashboard feedback reply", () =>
    client.createPullRequestComment(
      owner,
      repo,
      prNumber,
      dashboardFeedbackReply(request, outcome, answer),
    ),
  );
}
