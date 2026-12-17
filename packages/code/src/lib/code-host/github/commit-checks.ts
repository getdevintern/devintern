/**
 * Read every CI signal on one commit: Checks API check runs and legacy
 * commit statuses, all pages. Each result says whether it is complete, so a
 * truncated list is never mistaken for "no failures".
 */

import { z } from "zod";
import { Utils } from "../../utils";
import { apiErrorMessage } from "./github-errors";
import { bodyParser, checkRunPageSchema, combinedStatusPageSchema } from "./response-schemas";
import type { BodyParser } from "./response-schemas";
import type { GitHubReviewsClient } from "./reviews";
import type { CheckRun, CombinedStatus } from "./reviews-types";

/** Pages read before giving up (100 entries each). */
const MAX_PAGES = 10;

type Getter = Pick<GitHubReviewsClient, "conditionalGet">;
type TokenSource = Pick<GitHubReviewsClient, "getToken">;

/** GET one page; the response is never a 304 without an ETag. */
async function getPage<T>(
  client: Getter,
  path: string,
  owner: string,
  repo: string,
  parse: BodyParser<T>,
): Promise<T> {
  const { data } = await client.conditionalGet<unknown>(path, owner, repo);
  if (data === null) throw new Error(`GitHub returned no data for ${path}`);
  return parse(data);
}

/** Every check run on `ref` (latest per check name). */
export async function listCheckRunsForRef(
  client: Getter,
  owner: string,
  repo: string,
  ref: string,
): Promise<{ checkRuns: CheckRun[]; complete: boolean }> {
  const checkRuns: CheckRun[] = [];
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const path = `/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}/check-runs?filter=latest&per_page=100&page=${page}`;
    const batch = await getPage(client, path, owner, repo, bodyParser(checkRunPageSchema, path));
    total = batch.total_count;
    checkRuns.push(...batch.check_runs.items);
    if (batch.check_runs.size < 100 || checkRuns.length >= total) break;
  }
  return { checkRuns, complete: checkRuns.length >= total };
}

/** The latest legacy commit status per context on `ref`. */
export async function listLatestCommitStatuses(
  client: Getter,
  owner: string,
  repo: string,
  ref: string,
): Promise<{ statuses: CombinedStatus["statuses"]; complete: boolean }> {
  const statuses: CombinedStatus["statuses"] = [];
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const path = `/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}/status?per_page=100&page=${page}`;
    const parse = bodyParser(combinedStatusPageSchema, path);
    const batch = await getPage(client, path, owner, repo, parse);
    total = batch.total_count;
    statuses.push(...batch.statuses.items);
    if (batch.statuses.size < 100 || statuses.length >= total) break;
  }
  return { statuses, complete: statuses.length >= total };
}

const ROLLUP_QUERY = `query($owner: String!, $repo: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $repo) {
    object(oid: $sha) {
      ... on Commit { statusCheckRollup { state contexts { totalCount } } }
    }
  }
}`;

/**
 * The GraphQL envelope. `errors` elements stay `unknown`, so a malformed entry
 * still counts as a refusal; a non-array `errors` fails the parse.
 */
const rollupResponseSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.unknown()).nullish(),
});

/** A commit that resolved; `statusCheckRollup` is null when it has no checks. */
const rollupDataSchema = z.object({
  repository: z.object({
    object: z.object({
      statusCheckRollup: z
        .object({ state: z.string(), contexts: z.object({ totalCount: z.number() }) })
        .nullish(),
    }),
  }),
});

const graphQLErrorSchema = z.object({ message: z.string() });

/**
 * GitHub's combined CI state for a commit (`statusCheckRollup`), readable
 * without the Checks permission. Fine-grained personal access tokens cannot
 * be granted Checks, so for them this is the only view of check runs: the
 * overall state and how many checks (runs plus statuses) there are, but not
 * their names. `state` is null when the commit has no checks.
 */
export async function checkRollupForRef(
  client: TokenSource,
  owner: string,
  repo: string,
  sha: string,
): Promise<{ state: string | null; total: number }> {
  const token = await client.getToken(owner, repo);
  const http = await Utils.fetchWithRetry("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "devintern",
    },
    body: JSON.stringify({ query: ROLLUP_QUERY, variables: { owner, repo, sha } }),
  });
  if (!http.ok) throw new Error(apiErrorMessage(http.status, http.statusText));
  const parsed = rollupResponseSchema.safeParse(await http.json());
  if (!parsed.success)
    throw new Error(`GitHub returned an unreadable CI state response for ${sha}`);
  const response = parsed.data;
  // A refused field comes back as null next to an error; never read that as "no checks".
  if (response.errors?.length) {
    const detail = response.errors
      .map((error) => graphQLErrorSchema.safeParse(error).data?.message ?? "")
      .join("; ");
    throw new Error(`GitHub refused the CI state for ${sha}: ${detail}`);
  }
  // A missing commit and an unreadable rollup both throw: neither means "no checks".
  const data = rollupDataSchema.safeParse(response.data);
  if (!data.success) throw new Error(`GitHub returned no CI state for ${sha}`);
  const rollup = data.data.repository.object.statusCheckRollup;
  return rollup
    ? { state: rollup.state, total: rollup.contexts.totalCount }
    : { state: null, total: 0 };
}
