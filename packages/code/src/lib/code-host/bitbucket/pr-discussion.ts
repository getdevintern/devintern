import { z } from "zod";

import { collectDiscussion, readCommentPages } from "../change-discussion";
import type { ChangeComment, ChangeDiscussion } from "../change-discussion";
import { requestHost } from "../change-diff";

const API_URL = "https://api.bitbucket.org/2.0";

const pullSchema = z.object({ description: z.string().nullish() });

const commentSchema = z.object({
  id: z.number(),
  content: z.object({ raw: z.string().nullish() }).nullish(),
  user: z.object({ display_name: z.string().nullish() }).nullish(),
  created_on: z.string(),
  deleted: z.boolean().nullish(),
  pending: z.boolean().nullish(),
  inline: z
    .object({ path: z.string(), from: z.number().nullish(), to: z.number().nullish() })
    .nullish(),
});

const commentsSchema = z.object({ next: z.string().optional(), values: z.array(commentSchema) });

function toComment(raw: z.infer<typeof commentSchema>): ChangeComment {
  const line = raw.inline?.to ?? raw.inline?.from;
  return {
    id: `comment-${raw.id}`,
    kind: raw.inline ? "inline" : "conversation",
    author: raw.user?.display_name ?? "unknown",
    createdAt: raw.created_on,
    body: raw.content?.raw ?? "",
    ...(raw.inline ? { path: raw.inline.path } : {}),
    ...(line ? { line } : {}),
  };
}

/**
 * Read one pull request's description and comments. Bitbucket has no review
 * summaries; deleted comments and unpublished drafts are left out.
 *
 * @param projectPath - `workspace/repository`
 */
export function fetchBitbucketPrDiscussion(
  token: string,
  projectPath: string,
  prNumber: number,
  deadline: AbortSignal,
): Promise<ChangeDiscussion> {
  const base = `${API_URL}/repositories/${projectPath}/pullrequests/${prNumber}`;
  const get = async (url: string): Promise<unknown> => {
    const response = await requestHost("Bitbucket", deadline, (signal) =>
      fetch(url, {
        signal,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      }),
    );
    return response.json();
  };
  const description = async (): Promise<string> =>
    pullSchema.parse(await get(base)).description ?? "";
  const comments = readCommentPages(`${base}/comments?pagelen=100`, async (url) => {
    const page = commentsSchema.parse(await get(url));
    return {
      comments: page.values.filter((raw) => !raw.deleted && !raw.pending).map(toComment),
      // The token only ever goes to the Bitbucket API.
      next: page.next?.startsWith(`${API_URL}/`) ? page.next : undefined,
    };
  });

  return collectDiscussion({ name: "Bitbucket", deadline }, description(), [
    { label: "Comments", page: comments },
  ]);
}
