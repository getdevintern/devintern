/**
 * The `addressed_comments` table: PR feedback comments this worker has already
 * addressed. Split out of `worker-state.ts` (the store), which exposes these as
 * methods.
 */

import type { Database } from "bun:sqlite";

/**
 * `review` = inline review comment, `conversation` = PR issue comment,
 * `review_body` = a review's own body (addressed when the review @mentioned
 * the bot).
 */
export type AddressedCommentType = "review" | "conversation" | "review_body";

const INSERT_ADDRESSED_COMMENT = `INSERT OR IGNORE INTO addressed_comments (repo, comment_type, comment_id, addressed_at)
   VALUES (?, ?, ?, ?)`;

/** Whether a PR feedback comment was already addressed by this worker. */
export function isCommentAddressed(
  db: Database,
  repo: string,
  commentType: AddressedCommentType,
  commentId: number,
): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM addressed_comments WHERE repo = ? AND comment_type = ? AND comment_id = ?`,
      )
      .get(repo, commentType, commentId) !== null
  );
}

/** Record PR feedback comments as addressed (idempotent, single transaction). */
export function markCommentsAddressed(
  db: Database,
  repo: string,
  commentType: AddressedCommentType,
  commentIds: readonly number[],
): void {
  if (commentIds.length === 0) return;
  const now = Date.now();
  db.transaction(() => {
    for (const commentId of commentIds) {
      db.run(INSERT_ADDRESSED_COMMENT, [repo, commentType, commentId, now]);
    }
  })();
}
