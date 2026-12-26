/** Threads of inline review comments on a GitHub pull request. */
import type { ProcessedReviewComment } from "../../../types/github-webhooks";
import { isWorkerComment } from "../../review/mention-trigger";

/** The fields of a raw review comment that describe its thread. */
interface ThreadComment {
  id: number;
  body: string;
  user: { login: string };
  in_reply_to_id?: number;
  pull_request_review_id?: number;
}

/** Id of the first comment in `comment`'s thread, as far as `all` holds it. */
export function threadRootId(
  comment: { id: number; in_reply_to_id?: number },
  all: ReadonlyArray<{ id: number; in_reply_to_id?: number }>,
): number {
  let current = comment;
  const visited = new Set<number>();
  while (current.in_reply_to_id !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    const parentId: number = current.in_reply_to_id;
    // A deleted parent is still the id GitHub threads the reply under.
    current = all.find((candidate) => candidate.id === parentId) ?? { id: parentId };
  }
  return current.id;
}

/**
 * Give each selected reply the earlier messages of its thread, so the agent
 * sees what a follow-up refers to. Messages this run addresses itself are left
 * out: they are in the prompt already.
 *
 * @param keepAuthorized - Drops messages whose author may not steer the agent
 */
export async function attachThreads<T extends ThreadComment>(
  selected: ProcessedReviewComment[],
  all: T[],
  keepAuthorized: (comments: T[]) => Promise<T[]>,
): Promise<ProcessedReviewComment[]> {
  const selectedIds = new Set(selected.map((comment) => comment.id));
  const latestReply = new Map<number, number>();
  for (const { id, isReply, threadRootId: root } of selected) {
    if (isReply && root !== undefined)
      latestReply.set(root, Math.max(id, latestReply.get(root) ?? 0));
  }
  const earlier = all.filter(
    (comment) =>
      !selectedIds.has(comment.id) &&
      comment.id < (latestReply.get(threadRootId(comment, all)) ?? 0),
  );
  if (earlier.length === 0) return selected;
  const authorized = await keepAuthorized(earlier);
  return selected.map((comment) => {
    if (!comment.isReply) return comment;
    const thread = authorized
      .filter(
        (candidate) =>
          candidate.id < comment.id && threadRootId(candidate, all) === comment.threadRootId,
      )
      .map(({ id, user, body }) => ({ id, author: user.login, body }));
    return thread.length > 0 ? { ...comment, thread } : comment;
  });
}

/**
 * Whether a review only wraps replies the worker posted: GitHub files every
 * thread reply as a `COMMENTED` review without a body.
 */
export function isWorkerReplyReview(
  review: { id: number; body: string | null },
  comments: readonly ThreadComment[],
): boolean {
  if (review.body?.trim()) return isWorkerComment(review.body);
  const own = comments.filter((comment) => comment.pull_request_review_id === review.id);
  return own.length > 0 && own.every((comment) => isWorkerComment(comment.body));
}
