/** The `addressed_comments` rows: PR feedback comments this worker already handled. */

import type { Database } from "bun:sqlite";

/**
 * `review` = inline review comment, `conversation` = PR issue comment,
 * `review_body` = a review's own body (addressed when the review @mentioned
 * the bot).
 */
export type AddressedCommentType = "review" | "conversation" | "review_body";

/** Whether a PR feedback comment has an addressed row. */
export function hasAddressedComment(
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
export function insertAddressedComments(
  db: Database,
  repo: string,
  commentType: AddressedCommentType,
  commentIds: number[],
): void {
  if (commentIds.length === 0) return;
  const now = Date.now();
  db.transaction(() => {
    for (const commentId of commentIds) {
      db.run(
        `INSERT OR IGNORE INTO addressed_comments (repo, comment_type, comment_id, addressed_at)
         VALUES (?, ?, ?, ?)`,
        [repo, commentType, commentId, now],
      );
    }
  })();
}
