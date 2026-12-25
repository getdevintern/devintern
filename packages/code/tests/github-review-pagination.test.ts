/**
 * Every thread reply the worker posts adds a review to the pull request, and
 * GitHub lists reviews oldest first, so a new one can sit on a late page. The
 * real client runs against a fetch stub with GitHub's paging and ETags.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { createReviewAdapter } from "../src/lib/code-host/review-provider-factory";
import { FEEDBACK_REPLY_MARKER } from "../src/lib/review/feedback-outcomes";
import { Utils } from "../src/lib/utils";
import { fetchPrReviews, reviewFeedGitHub } from "../src/lib/workspace/fleet-mention-github";

const PULL = "/repos/acme/project/pulls/47";
const ENV_KEYS = ["WEBHOOK_QUEUE_DB", "GITHUB_TOKEN"];

let dir: string;
let saved: Record<string, string | undefined>;
let reviews: Array<Record<string, unknown>>;
let comments: Array<Record<string, unknown>>;

const review = (id: number, state: string, body: string, login = "alice") => ({
  id,
  state,
  body,
  submitted_at: new Date(Date.UTC(2026, 11, 1, 0, id)).toISOString(),
  user: { login, type: "User" },
});

/** The inline comment of review `reviewId`. */
const inlineComment = (reviewId: number, body: string, login: string) => ({
  id: 1_000 + reviewId,
  body,
  path: "a.ts",
  line: 1,
  side: "RIGHT",
  diff_hunk: "@@",
  user: { login, type: "User" },
  pull_request_review_id: reviewId,
  created_at: "2026-12-01T00:00:00Z",
});

/** A review by a person, `replies` worker thread replies, then a new change request. */
function reviewedAgainAfter(replies: number): number {
  reviews = [review(1, "CHANGES_REQUESTED", "Old request")];
  comments = [];
  for (let id = 2; id < replies + 2; id++) {
    reviews.push(review(id, "COMMENTED", "", "worker"));
    comments.push({
      ...inlineComment(id, `No change made. Because.\n\n${FEEDBACK_REPLY_MARKER}`, "worker"),
      in_reply_to_id: 1_000,
    });
  }
  const newest = replies + 2;
  reviews.push(review(newest, "CHANGES_REQUESTED", "New request"));
  comments.push(inlineComment(newest, "Rename this", "alice"));
  return newest;
}

/** One page as GitHub serves it: 30 elements by default, 100 at most, with an ETag. */
function page(url: URL, items: unknown[], init?: RequestInit): Response {
  const size = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
  const start = (Number(url.searchParams.get("page") ?? 1) - 1) * size;
  const body = JSON.stringify(items.slice(start, start + size));
  const etag = `"${Bun.hash(body)}"`;
  if (new Headers(init?.headers).get("If-None-Match") === etag) {
    return new Response(null, { status: 304 });
  }
  return new Response(body, { headers: { etag } });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "review-pagination-"));
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
  process.env.GITHUB_TOKEN = "test-token";
  spyOn(Utils, "fetchWithRetry").mockImplementation((async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === `${PULL}/reviews`) return page(url, reviews, init);
    if (url.pathname === `${PULL}/comments`) return page(url, comments, init);
    if (url.pathname === "/repos/acme/project/issues/47/comments") return page(url, [], init);
    if (url.pathname === PULL) {
      return Response.json({
        number: 47,
        title: "Change",
        state: "open",
        head: { ref: "feature", sha: "head" },
        base: { ref: "main", sha: "base" },
      });
    }
    throw new Error(`unexpected request ${url.href}`);
  }) as typeof Utils.fetchWithRetry);
  spyOn(GitHubReviewsClient.prototype, "getBotUsername").mockResolvedValue(null);
  spyOn(GitHubReviewsClient.prototype, "userHasPushAccessOrThrow").mockResolvedValue(true);
});

afterEach(() => {
  mock.restore();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("a change request after many worker replies", () => {
  test.each([29, 35, 98, 99, 230])("is the review a run addresses (%i replies)", async (count) => {
    const newest = reviewedAgainAfter(count);
    const adapter = await createReviewAdapter(
      {
        provider: "github",
        instanceUrl: "https://github.com",
        projectPath: "acme/project",
        number: 47,
        webUrl: "https://github.com/acme/project/pull/47",
      },
      false,
      {},
    );
    const selection = await adapter.loadFeedback();
    expect(selection?.feedback.reviewBody).toBe("New request");
    expect(selection?.feedback.reviewBodyId).toBe(newest);
    expect(selection?.feedback.comments.map(({ id }) => id)).toEqual([1_000 + newest]);
  });

  test("reaches the mention feeds", async () => {
    const newest = reviewedAgainAfter(230);
    const feed = reviewFeedGitHub(new GitHubReviewsClient(), "acme/project");
    expect((await feed.listReviews(47)).at(-1)?.id).toBe(newest);
  });
});

describe("the poller's conditional review list", () => {
  const fetchReviews = (etag?: string) =>
    fetchPrReviews<{ id: number }>(new GitHubReviewsClient(), "acme/project", 47, etag);

  test("a list of one page revalidates with its ETag", async () => {
    reviewedAgainAfter(5);
    const { etag, data } = await fetchReviews();
    expect(data).toHaveLength(7);
    expect(await fetchReviews(etag)).toMatchObject({ data: null, notModified: true });
  });

  test.each([98, 150])("a new review on a later page is never hidden by a 304 (%i)", async (n) => {
    reviewedAgainAfter(n);
    const before = await fetchReviews();
    expect(before.data).toHaveLength(n + 2);
    reviews.push(review(9_000, "CHANGES_REQUESTED", "Newest"));
    const after = await fetchReviews(before.etag);
    expect(after.data?.at(-1)?.id).toBe(9_000);
  });
});
