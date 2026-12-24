/**
 * Provider-neutral description and comments of one pull or merge request, as
 * read for the dashboard: the shapes each host reader returns, the size limits,
 * and partial-failure handling. Bodies are untrusted host content; the UI
 * renders them as sanitized markdown.
 */

import { ChangeDiffHostError } from "./change-diff";

/** Most comments returned for one change, oldest first. */
export const MAX_COMMENTS = 200;
/** Pages of 100 read from each comment list of a host. */
export const MAX_COMMENT_PAGES = 3;
/** Longest description returned, in characters. */
export const MAX_DESCRIPTION_CHARS = 64 * 1024;
/** Longest single comment returned, in characters. */
export const MAX_COMMENT_CHARS = 16 * 1024;
/** Comment characters returned for one change, across all comments. */
export const MAX_COMMENTS_TOTAL_CHARS = 512 * 1024;

export type ChangeCommentKind = "conversation" | "review" | "inline";
export type ChangeReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

export interface ChangeComment {
  id: string;
  kind: ChangeCommentKind;
  author: string;
  /** ISO timestamp. */
  createdAt: string;
  body: string;
  /** True when `body` was cut to the size limit. */
  bodyTruncated?: boolean;
  /** File and line of an inline comment. */
  path?: string;
  line?: number;
  /** True when the commented line is no longer part of the diff. */
  outdated?: boolean;
  /** Verdict of a review summary. */
  reviewState?: ChangeReviewState;
}

export interface ChangeDiscussion {
  /** Null when it could not be read. */
  description: string | null;
  descriptionTruncated: boolean;
  comments: ChangeComment[];
  /** True when the change has more comments than are returned. */
  commentsTruncated: boolean;
  /** Parts that could not be read, in our own words. */
  errors: string[];
}

/** One comment list read from a host. */
export interface CommentPage {
  comments: ChangeComment[];
  /** True when the host has more than were read. */
  more: boolean;
}

/**
 * Read one host list page by page, up to {@link MAX_COMMENT_PAGES}.
 *
 * @param read - Reads the page at `cursor`; returns the next cursor, if any
 */
export async function readCommentPages(
  first: string,
  read: (cursor: string) => Promise<{ comments: ChangeComment[]; next: string | undefined }>,
): Promise<CommentPage> {
  const comments: ChangeComment[] = [];
  let cursor: string | undefined = first;
  for (let page = 0; cursor && page < MAX_COMMENT_PAGES; page++) {
    const result: { comments: ChangeComment[]; next: string | undefined } = await read(cursor);
    comments.push(...result.comments);
    cursor = result.next;
  }
  return { comments, more: Boolean(cursor) };
}

/** Cut `text` to `limit` characters without splitting a surrogate pair. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

function limitComments(pages: readonly CommentPage[]): {
  comments: ChangeComment[];
  commentsTruncated: boolean;
} {
  const all = pages
    .flatMap((page) => page.comments)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const comments: ChangeComment[] = [];
  let used = 0;
  for (const comment of all.slice(0, MAX_COMMENTS)) {
    const body = cut(comment.body, MAX_COMMENT_CHARS);
    if (used + body.length > MAX_COMMENTS_TOTAL_CHARS) break;
    used += body.length;
    comments.push(
      body.length < comment.body.length ? { ...comment, body, bodyTruncated: true } : comment,
    );
  }
  return {
    comments,
    commentsTruncated: comments.length < all.length || pages.some((page) => page.more),
  };
}

/** Message for a failed part; anything but our own host errors stays private. */
function partError(label: string, reason: unknown, host: string, deadline: AbortSignal): string {
  // An expired deadline surfaces as whatever step it interrupted.
  if (deadline.aborted) return `${label}: ${host} did not answer in time.`;
  if (reason instanceof ChangeDiffHostError) return `${label}: ${reason.message}`;
  console.warn(
    `⚠️  [dashboard] reading PR ${label.toLowerCase()} failed: ${reason instanceof Error ? reason.name : "unknown error"}`,
  );
  return `${label}: the code host sent a response the dashboard could not read.`;
}

/**
 * Combine the parts of a discussion, keeping whatever could be read.
 *
 * @param host - Display name and deadline of the read, for errors
 * @param description - Reads the change's description
 * @param sources - Comment lists, each with the label used when it fails
 */
export async function collectDiscussion(
  host: { name: string; deadline: AbortSignal },
  description: Promise<string>,
  sources: ReadonlyArray<{ label: string; page: Promise<CommentPage> }>,
): Promise<ChangeDiscussion> {
  const [text, ...pages] = await Promise.allSettled([
    description,
    ...sources.map((source) => source.page),
  ]);
  const errors: string[] = [];
  if (text.status === "rejected")
    errors.push(partError("Description", text.reason, host.name, host.deadline));
  const read: CommentPage[] = [];
  pages.forEach((result, index) => {
    const page = result as PromiseSettledResult<CommentPage>;
    if (page.status === "fulfilled") read.push(page.value);
    else {
      errors.push(partError(sources[index]!.label, page.reason, host.name, host.deadline));
    }
  });
  const full = text.status === "fulfilled" ? (text.value as string) : null;
  const shown = full === null ? null : cut(full, MAX_DESCRIPTION_CHARS);
  return {
    description: shown,
    descriptionTruncated: shown !== null && shown.length < full!.length,
    ...limitComments(read),
    errors,
  };
}
