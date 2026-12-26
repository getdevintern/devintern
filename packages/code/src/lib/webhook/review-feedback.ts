/** The feedback of one `webhook serve` review event: what the agent gets, and how it is answered. */
import { settleGitHubFeedback } from "../code-host/github/feedback-settlement";
import type { GitHubReviewsClient } from "../code-host/github/reviews";
import { processReviewEvent } from "../code-host/github/webhook";
import { recordFeedbackOutcomes } from "../review/feedback-outcomes";
import type { FeedbackResolution } from "../review/feedback-outcomes";
import { WorkerState } from "../state/worker-state";
import type {
  ProcessedReviewComment,
  ProcessedReviewFeedback,
  PullRequestReviewEvent,
} from "../../types/github-webhooks";

/** Where a review-shaped event came from; decides what its body is recorded as. */
export type FeedbackSource = "review" | "issue_comment";

/**
 * The event as feedback for the agent. The body of a PR comment is a
 * conversation comment of its own; a review's body belongs to the review.
 */
export function buildFeedback(
  event: PullRequestReviewEvent,
  comments: ProcessedReviewComment[],
  source: FeedbackSource,
): ProcessedReviewFeedback {
  const feedback = processReviewEvent(event, comments);
  const { id, body, user, submitted_at: createdAt } = event.review;
  if (!body?.trim()) return feedback;
  if (source === "review") return { ...feedback, reviewBodyId: id };
  return {
    ...feedback,
    reviewBody: null,
    conversationComments: [{ id, body, author: user.login, createdAt }],
  };
}

/** Whether an earlier run of this event already answered its body. */
function bodyAnswered(event: PullRequestReviewEvent, feedback: ProcessedReviewFeedback): boolean {
  // An edit asks something new under the same id.
  if (event.action === "edited") return false;
  const kind = feedback.reviewBodyId === undefined ? "conversation" : "review_body";
  const workerState = new WorkerState();
  try {
    return workerState.isCommentAddressed(event.repository.full_name, kind, event.review.id);
  } finally {
    workerState.close();
  }
}

/** The resolution without the items that are not inline comments. */
function inlineOnly(resolution: FeedbackResolution): FeedbackResolution {
  return resolution.kind === "itemized"
    ? {
        ...resolution,
        results: resolution.results.filter(({ item }) => item.kind === "review"),
      }
    : { ...resolution, items: resolution.items.filter((item) => item.kind === "review") };
}

/**
 * React to and answer the feedback, and return the outcome reason for the run.
 * An event that is processed again (recovered after a crash) does not get a
 * second answer to its body; inline comments are not in the feedback then.
 */
export async function settleFeedback(
  client: GitHubReviewsClient,
  event: PullRequestReviewEvent,
  feedback: ProcessedReviewFeedback,
  resolution: FeedbackResolution,
): Promise<string | undefined> {
  const [owner = "", repo = ""] = event.repository.full_name.split("/");
  const { reviewBodyId, prNumber } = feedback;
  // Without a block, a changed PR comment has never been acknowledged here.
  const silent = resolution.kind === "unstructured" && resolution.codeChanged;
  await settleGitHubFeedback(
    client,
    { owner, repo, prNumber },
    {
      comments: feedback.comments,
      conversationComments: silent ? [] : (feedback.conversationComments ?? []),
      reviewBodyIds: reviewBodyId === undefined ? [] : [reviewBodyId],
    },
    bodyAnswered(event, feedback) ? inlineOnly(resolution) : resolution,
  );
  return recordFeedbackOutcomes(resolution);
}
