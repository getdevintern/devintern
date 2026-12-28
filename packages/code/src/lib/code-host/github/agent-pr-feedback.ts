/**
 * Feedback scope on a PR the worker created. People do not have to mention the
 * bot there, so every new inline comment counts, whichever review GitHub filed
 * it under ("Add single comment" makes one `COMMENTED` review per comment).
 */
import { isBotAuthored, isWorkerComment } from "../../review/mention-trigger";
import type { WorkerState } from "../../state/worker-state";
import type { FeedbackReview } from "./mention-item";
import type { ProcessedReviewBody, ProcessedReviewComment } from "../../../types/github-webhooks";

/** When the worker started watching its PR, in whole seconds like GitHub's timestamps. */
export function agentPrWatchedSince(
  workerState: WorkerState,
  repoSlug: string,
  prNumber: number,
): number {
  const pr = workerState.listOpenAgentPrs(repoSlug).find((row) => row.prNumber === prNumber);
  return pr ? Math.floor(pr.createdAt / 1000) * 1000 : 0;
}

/**
 * Ids of the inline comments people wrote since the PR is watched.
 *
 * @param comments - Unaddressed comments by authors who may steer the agent
 */
export function newAgentPrCommentIds(
  comments: ReadonlyArray<{
    id: number;
    body: string;
    created_at: string;
    user: { login: string; type?: string };
  }>,
  watchedSince: number,
  botNames: readonly string[],
): Set<number> {
  return new Set(
    comments
      .filter(
        (comment) =>
          !isBotAuthored(comment, botNames) &&
          new Date(comment.created_at).getTime() >= watchedSince,
      )
      .map((comment) => comment.id),
  );
}

/**
 * The review that still belongs in the prompt next to the selected comments.
 * One that was handled before is dropped, or loses its handled body, so the
 * agent does not act on it twice.
 *
 * @param input.actionable - The review is a change request or mentions the bot
 */
export function pendingAgentPrReview(input: {
  review: FeedbackReview | null;
  bodyPending: boolean;
  actionable: boolean;
  comments: readonly ProcessedReviewComment[];
  allComments: ReadonlyArray<{ id: number; pull_request_review_id?: number }>;
  conversationComments: number;
}): FeedbackReview | null {
  const { review, bodyPending } = input;
  if (!review) return null;
  const own = new Set(
    input.allComments
      .filter((comment) => comment.pull_request_review_id === review.reviewId)
      .map((comment) => comment.id),
  );
  const pending =
    input.comments.some(
      ({ id, threadRootId }) =>
        own.has(id) || (threadRootId !== undefined && own.has(threadRootId)),
    ) ||
    input.conversationComments > 0 ||
    (input.actionable && bodyPending);
  if (!pending) return null;
  return bodyPending ? review : { ...review, body: null };
}

/**
 * Unaddressed bodies of the reviews that own a selected comment, next to the
 * run's main review. The comments get marked as addressed, so a body left out
 * here would never reach the agent.
 *
 * @param input.reviews - Reviews by authors who may steer the agent
 */
export function otherAgentPrReviewBodies(input: {
  reviews: ReadonlyArray<{ id: number; body: string | null; user: { login: string } }>;
  mainReview: FeedbackReview | null;
  comments: readonly ProcessedReviewComment[];
  allComments: ReadonlyArray<{ id: number; pull_request_review_id?: number }>;
  isAddressed: (reviewId: number) => boolean;
}): ProcessedReviewBody[] {
  const selected = new Set(input.comments.map((comment) => comment.id));
  const owners = new Set(
    input.allComments
      .filter((comment) => selected.has(comment.id))
      .map((comment) => comment.pull_request_review_id),
  );
  const bodies = input.reviews.flatMap(({ id, body, user }) =>
    body?.trim() &&
    id !== input.mainReview?.reviewId &&
    owners.has(id) &&
    !isWorkerComment(body) &&
    !input.isAddressed(id)
      ? [{ id, author: user.login, body }]
      : [],
  );
  if (bodies.length > 0) {
    const authors = [...new Set(bodies.map(({ author }) => `@${author}`))].join(", ");
    console.log(`   Including ${bodies.length} more review body(ies) from ${authors}`);
  }
  return bodies;
}
