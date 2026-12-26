import { z } from "zod";
import type { AuthorGate } from "../../review/author-gate";
import { isBotAuthored } from "../../review/mention-trigger";
import type { CommentMentionTrigger } from "../../review/mention-trigger";
import { isGitHubNotFound } from "./github-errors";
import type { GitHubReviewsClient } from "./reviews";

/**
 * Metadata of the review a run will act on.
 */
export interface FeedbackReview {
  reviewId: number;
  reviewer: string;
  body: string | null;
  submittedAt: string;
  /** GitHub REST review state (`CHANGES_REQUESTED` or `COMMENTED`). */
  state: string;
}

/** The comment or review that @mentioned the bot, as fetched by the run. */
export interface MentionItem {
  trigger: CommentMentionTrigger;
  author: string;
  body: string | null;
  createdAt: string;
  /** Set when the mention is a review: that review drives the run. */
  review?: FeedbackReview;
}

export const MENTION_KIND_LABEL: Record<CommentMentionTrigger["kind"], string> = {
  issue_comment: "conversation comment",
  review_comment: "review comment",
  review: "review",
};

const optionalText = z.string().optional().catch(undefined);

/** Raw comment or review payload, as far as {@link fetchMention} reads it. */
const rawMentionSchema = z.object({
  id: z.number().optional().catch(undefined),
  body: z.string().nullable().catch(null),
  user: z.looseObject({ login: z.string(), type: optionalText }),
  created_at: optionalText,
  submitted_at: optionalText,
  state: optionalText,
  issue_url: optionalText,
  pull_request_url: optionalText,
});

type RawMention = z.infer<typeof rawMentionSchema>;

/** Fetch the raw mention (comment or review) for {@link loadMention}. */
async function fetchMention(
  client: GitHubReviewsClient,
  owner: string,
  repo: string,
  prNumber: number,
  trigger: CommentMentionTrigger,
): Promise<MentionItem & { user: RawMention["user"]; prUrl?: string }> {
  const base = `/repos/${owner}/${repo}`;
  const path =
    trigger.kind === "issue_comment"
      ? `${base}/issues/comments/${trigger.id}`
      : trigger.kind === "review_comment"
        ? `${base}/pulls/comments/${trigger.id}`
        : `${base}/pulls/${prNumber}/reviews/${trigger.id}`;
  const { data: body } = await client.conditionalGet<unknown>(path, owner, repo);
  const data = rawMentionSchema.safeParse(body).data;
  if (!data) {
    throw new Error(`GitHub returned no ${MENTION_KIND_LABEL[trigger.kind]} ${trigger.id}`);
  }
  const createdAt = data.submitted_at ?? data.created_at ?? "";
  return {
    trigger,
    user: data.user,
    author: data.user.login,
    body: data.body,
    createdAt,
    prUrl: data.issue_url ?? data.pull_request_url,
    ...(trigger.kind === "review"
      ? {
          review: {
            reviewId: data.id ?? trigger.id,
            reviewer: data.user.login,
            body: data.body,
            submittedAt: createdAt,
            state: data.state ?? "COMMENTED",
          },
        }
      : {}),
  };
}

/**
 * Fetch the mention that triggered this run. Returns `null` (logged) when it
 * no longer exists, belongs to another PR, or was written by the bot or the
 * worker itself: acting on those would loop the agent on its own output.
 */
export async function loadMention(
  client: GitHubReviewsClient,
  pr: { owner: string; repo: string; prNumber: number },
  trigger: CommentMentionTrigger,
  botNames: string[],
): Promise<MentionItem | null> {
  const { owner, repo, prNumber } = pr;
  const label = MENTION_KIND_LABEL[trigger.kind];
  let item: Awaited<ReturnType<typeof fetchMention>>;
  try {
    item = await fetchMention(client, owner, repo, prNumber, trigger);
  } catch (error) {
    if (isGitHubNotFound(error)) {
      console.log(`⏭️  The ${label} that mentioned the bot (${trigger.id}) no longer exists.`);
      return null;
    }
    throw error;
  }
  const match = item.prUrl ? /\/(?:pulls|issues)\/(\d+)$/.exec(item.prUrl) : null;
  if (match && Number(match[1]) !== prNumber) {
    console.log(`⏭️  The ${label} ${trigger.id} belongs to another PR (#${match[1]}); skipping.`);
    return null;
  }
  if (isBotAuthored({ user: item.user, body: item.body }, botNames)) {
    console.log(`⏭️  The ${label} ${trigger.id} was written by the bot itself; not acting on it.`);
    return null;
  }
  const { user: _user, prUrl: _prUrl, ...mentionItem } = item;
  return mentionItem;
}

/** Whether the mention's author may steer a run; logs why not. */
export async function mentionAuthorized(gate: AuthorGate, item: MentionItem): Promise<boolean> {
  if (await gate.authorizeOrThrow(item.author)) return true;
  console.log(
    `⛔ Ignoring ${MENTION_KIND_LABEL[item.trigger.kind]} ${item.trigger.id} by @${item.author}: ` +
      "no write access to the repository",
  );
  return false;
}
