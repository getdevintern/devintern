/**
 * The PR/MR comments base-branch sync posts: the success note, the failure
 * variants (matched to how far the resolution got), and the sanitizer that
 * keeps credentials and local paths out of anything posted publicly.
 */

import { redactText } from "@devintern/utils";

/** Failure comment variants, matched to how far the resolution got. */
export type FailureKind =
  /** Nothing started (worktree/fetch problems); no changes were made. */
  | "setup"
  /** The merge was rolled back locally (agent failure, bad tree). */
  | "aborted"
  /** A merge exists locally but never reached the PR. */
  | "push-failed"
  /** The push was accepted, but GitHub could not confirm a healthy PR. */
  | "landed-but-unconfirmed"
  /** The base kept advancing after each pushed merge until the round cap. */
  | "base-churn";

export function failureCommentBody(
  kind: FailureKind,
  baseRef: string,
  detail: string,
  providerLabel = "code host",
): string {
  switch (kind) {
    case "setup":
      return `⚠️ devintern tried to sync this branch with \`${baseRef}\` but could not start safely (${detail}). No changes were made; manual resolution needed.`;
    case "aborted":
      return `⚠️ devintern attempted to resolve this branch's merge conflicts with \`${baseRef}\` but could not finish safely (${detail}). The merge was aborted; manual resolution needed.`;
    case "push-failed":
      return `⚠️ devintern resolved this branch's merge conflicts with \`${baseRef}\` but could not publish the merge to this PR (${detail}). No changes landed on the PR; manual action needed.`;
    case "landed-but-unconfirmed":
      return `⚠️ devintern pushed a merge of \`${baseRef}\` into this branch, but ${providerLabel} still reports a problem with the change request (${detail}). The merge commit is on the branch — please re-run conflict resolution or check its state manually.`;
    case "base-churn":
      return `⚠️ devintern merged \`${baseRef}\` into this branch, but \`${baseRef}\` kept advancing while it worked (${detail}). The latest merge commit is on the branch; it will be retried automatically, or re-run conflict resolution.`;
  }
}

/**
 * Upper bound for raw error text embedded in a public PR comment; long
 * subprocess/agent dumps belong in the local log, not on the PR.
 */
const MAX_PUBLIC_COMMENT_DETAIL_LENGTH = 300;

/**
 * Make raw subprocess/API error text safe to post publicly. Git errors echo
 * remote URLs (which can carry embedded credentials) and worktree/fetch
 * failures expose absolute local filesystem paths; neither belongs on a PR
 * that anyone can read. Callers keep the unsanitized original local-only
 * (console.error / result message).
 */
export function sanitizeErrorForPublicComment(detail: string): string {
  // The lookbehinds anchor each match to the start of its run so a long run
  // without a match is scanned once, not from every offset.
  let sanitized = detail
    // URL credentials: https://user:token@host → https://***@host.
    .replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^@\s/?]*@/gi, (match) => {
      const schemeEnd = match.indexOf(":");
      return `${match.slice(0, schemeEnd)}://***@`;
    })
    // Bare credential pairs: user:token@host → user:***@host.
    .replace(/(?<![^\s:@/'"])([^\s:@/'"]+):([^\s:@/'"]{1,1024})@/g, "$1:***@");
  // Shared credential shapes (tokens, Bearer, PEM blocks, KEY=value secrets).
  sanitized = redactText(sanitized)
    // Absolute local paths (POSIX and drive-letter form), keeping the delimiter.
    .replace(/(^|[\s"'=([])((?:\/|\w:\\)[\w@.+-]*(?:[/\\][\w@.+-]+)+)/g, "$1[path]")
    .replace(/\s+/g, " ")
    .trim();
  if (sanitized.length > MAX_PUBLIC_COMMENT_DETAIL_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_PUBLIC_COMMENT_DETAIL_LENGTH)}…`;
  }
  return sanitized;
}

export function successCommentBody(outcome: "clean" | "resolved", baseRef: string): string {
  return outcome === "clean"
    ? `🔀 Merged \`${baseRef}\` into this branch (no conflicts).`
    : `🔀 This branch had merge conflicts with \`${baseRef}\`; devintern resolved them and pushed the merge. Please double-check the resolution.`;
}

/** Post a sync outcome comment; a failed post is logged, never thrown. */
export async function postOutcomeComment(
  post: (body: string) => Promise<void>,
  body: string,
): Promise<void> {
  try {
    await post(body);
  } catch (error) {
    console.warn(`⚠️  Failed to post conflict-resolution comment: ${(error as Error).message}`);
  }
}
