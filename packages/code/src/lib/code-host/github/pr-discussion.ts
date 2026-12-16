import { z } from "zod";

import { collectDiscussion, readCommentPages } from "../change-discussion";
import type {
  ChangeComment,
  ChangeDiscussion,
  ChangeReviewState,
  CommentPage,
} from "../change-discussion";
import { requestHost } from "../change-diff";

const API_URL = "https://api.github.com";

const userSchema = z.object({ login: z.string() }).nullish();
const pullSchema = z.object({ body: z.string().nullish() });
const issueCommentsSchema = z.array(
  z.object({
    id: z.number(),
    user: userSchema,
    body: z.string().nullish(),
    created_at: z.string(),
  }),
);
const reviewsSchema = z.array(
  z.object({
    id: z.number(),
    user: userSchema,
    body: z.string().nullish(),
    state: z.string(),
    submitted_at: z.string().nullish(),
  }),
);
const lineCommentsSchema = z.array(
  z.object({
    id: z.number(),
    user: userSchema,
    body: z.string().nullish(),
    created_at: z.string(),
    path: z.string(),
    line: z.number().nullish(),
    original_line: z.number().nullish(),
  }),
);

const REVIEW_STATES: Record<string, ChangeReviewState> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

const author = (user: { login: string } | null | undefined): string => user?.login ?? "unknown";

function conversation(raw: unknown): ChangeComment[] {
  return issueCommentsSchema.parse(raw).map((comment) => ({
    id: `conversation-${comment.id}`,
    kind: "conversation",
    author: author(comment.user),
    createdAt: comment.created_at,
    body: comment.body ?? "",
  }));
}

/**
 * Pending reviews are private drafts. A `commented` review without text only
 * groups line comments, which are listed on their own.
 */
function reviews(raw: unknown): ChangeComment[] {
  return reviewsSchema.parse(raw).flatMap((review) => {
    const reviewState = REVIEW_STATES[review.state];
    const body = review.body ?? "";
    if (!reviewState || !review.submitted_at || (reviewState === "commented" && !body.trim())) {
      return [];
    }
    return {
      id: `review-${review.id}`,
      kind: "review" as const,
      author: author(review.user),
      createdAt: review.submitted_at,
      body,
      reviewState,
    };
  });
}

function inline(raw: unknown): ChangeComment[] {
  return lineCommentsSchema.parse(raw).map((comment) => {
    const line = comment.line ?? comment.original_line;
    return {
      id: `inline-${comment.id}`,
      kind: "inline",
      author: author(comment.user),
      createdAt: comment.created_at,
      body: comment.body ?? "",
      path: comment.path,
      ...(line ? { line } : {}),
      ...(comment.line ? {} : { outdated: true }),
    };
  });
}

/**
 * Read one pull request's description, conversation comments, review summaries
 * and line comments.
 *
 * @param repo - `owner/name`
 */
export function fetchGitHubPrDiscussion(
  token: string,
  repo: string,
  prNumber: number,
  deadline: AbortSignal,
): Promise<ChangeDiscussion> {
  const get = (path: string): Promise<Response> =>
    requestHost("GitHub", deadline, (signal) =>
      fetch(`${API_URL}/repos/${repo}${path}`, {
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "devintern",
        },
      }),
    );
  const list = (path: string, parse: (raw: unknown) => ChangeComment[]): Promise<CommentPage> =>
    readCommentPages("1", async (page) => {
      const response = await get(`${path}?per_page=100&page=${page}`);
      const more = response.headers.get("link")?.includes('rel="next"') ?? false;
      return {
        comments: parse(await response.json()),
        next: more ? String(Number(page) + 1) : undefined,
      };
    });
  const description = async (): Promise<string> =>
    pullSchema.parse(await (await get(`/pulls/${prNumber}`)).json()).body ?? "";

  return collectDiscussion({ name: "GitHub", deadline }, description(), [
    { label: "Comments", page: list(`/issues/${prNumber}/comments`, conversation) },
    { label: "Reviews", page: list(`/pulls/${prNumber}/reviews`, reviews) },
    { label: "Line comments", page: list(`/pulls/${prNumber}/comments`, inline) },
  ]);
}
