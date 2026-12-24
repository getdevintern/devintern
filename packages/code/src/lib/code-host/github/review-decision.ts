/**
 * Read a pull request's `reviewDecision` (GraphQL; REST has no equivalent).
 */

import { z } from "zod";
import { Utils } from "../../utils";
import { apiErrorMessage } from "./github-errors";
import type { GitHubReviewsClient } from "./reviews";

const REVIEW_DECISION_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewDecision } }
}`;

/**
 * The GraphQL envelope. `errors` elements stay `unknown`, so a malformed entry
 * still counts as a refusal; a non-array `errors` fails the parse.
 */
const reviewDecisionResponseSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.unknown()).nullish(),
});

/** The field must be present: an omitted `reviewDecision` is not the same as `null`. */
const reviewDecisionDataSchema = z.object({
  repository: z.object({
    pullRequest: z
      .looseObject({ reviewDecision: z.string().nullish() })
      .refine((pullRequest) => "reviewDecision" in pullRequest),
  }),
});

const graphQLErrorSchema = z.object({ message: z.string() });

/**
 * GitHub's `reviewDecision` for a pull request: `APPROVED`,
 * `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or `null` when the base branch
 * requires no review. It states what the branch's rules require, whether or
 * not this credential could bypass them. Throws when GitHub refuses or omits
 * the field, so a caller never reads that as `null`.
 */
export async function pullRequestReviewDecision(
  client: Pick<GitHubReviewsClient, "getToken">,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string | null> {
  const token = await client.getToken(owner, repo);
  const http = await Utils.fetchWithRetry("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "devintern",
    },
    body: JSON.stringify({
      query: REVIEW_DECISION_QUERY,
      variables: { owner, repo, number: prNumber },
    }),
  });
  if (!http.ok) throw new Error(apiErrorMessage(http.status, http.statusText));
  const parsed = reviewDecisionResponseSchema.safeParse(await http.json());
  if (!parsed.success) {
    throw new Error(`GitHub returned an unreadable review decision response for #${prNumber}`);
  }
  const response = parsed.data;
  if (response.errors?.length) {
    const detail = response.errors
      .map((error) => graphQLErrorSchema.safeParse(error).data?.message ?? "")
      .join("; ");
    throw new Error(`GitHub refused the review decision for #${prNumber}: ${detail}`);
  }
  const data = reviewDecisionDataSchema.safeParse(response.data);
  if (!data.success) throw new Error(`GitHub returned no review decision for #${prNumber}`);
  return data.data.repository.pullRequest.reviewDecision ?? null;
}
