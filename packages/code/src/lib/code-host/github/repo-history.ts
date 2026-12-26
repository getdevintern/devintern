/** {@link RepoHistory} from GitHub Actions and pull request review comments. */

import { z } from "zod";

import { isBotAuthored } from "../../review/mention-trigger";
import { countReviewComments, HISTORY_PAGE_SIZE, summarizeCi } from "../repo-history";
import type { RepoHistory } from "../repo-history";
import { isGitHubTransientError } from "./github-errors";
import { bodyParser, listOf, pageOf } from "./response-schemas";
import type { GitHubReviewsClient } from "./reviews";

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
/** Each re-run costs one request to learn how its first attempt ended. */
const MAX_RERUNS_CHECKED = 5;

const repositorySchema = z.object({ default_branch: z.string().min(1) });
const runSchema = z.object({
  id: z.number(),
  head_sha: z.string(),
  conclusion: z.string().nullable(),
  run_attempt: z.number().catch(1),
});
const runsSchema = z.object({ workflow_runs: listOf(runSchema) });
const attemptSchema = z.object({ conclusion: z.string().nullable() });
const closedPullSchema = z.object({
  number: z.number(),
  merged_at: z.string().nullable(),
  updated_at: z.string(),
});
const commentSchema = z.object({
  pull_request_url: z.string(),
  body: z.string().nullish(),
  // Null for a deleted account.
  user: z.object({ login: z.string(), type: z.string().optional() }).nullish(),
});

/** @param slug - `owner/repo` */
export function createGitHubRepoHistory(
  client: Pick<GitHubReviewsClient, "conditionalGet">,
  slug: string,
  signal: AbortSignal,
): RepoHistory {
  const [owner = "", repo = ""] = slug.split("/");
  const get = async <T>(schema: z.ZodType<T>, path: string): Promise<T> => {
    const url = `/repos/${owner}/${repo}${path}`;
    const { data } = await client.conditionalGet(url, owner, repo, undefined, signal);
    return bodyParser(schema, url.split("?")[0] ?? url)(data);
  };
  const runs = async (since: Date, filter: string) => {
    const created = encodeURIComponent(`>=${since.toISOString().slice(0, 10)}`);
    const query = `${filter}&created=${created}&per_page=${HISTORY_PAGE_SIZE}`;
    return (await get(runsSchema, `/actions/runs?${query}`)).workflow_runs;
  };
  return {
    async ciOnDefaultBranch(since) {
      const { default_branch: branch } = await get(repositorySchema, "");
      const filter = `branch=${encodeURIComponent(branch)}&event=push&status=completed`;
      // Cancelled and skipped runs say nothing about the commit.
      return summarizeCi(
        (await runs(since, filter)).flatMap(({ head_sha: sha, conclusion }) => {
          const failed = FAILED.has(conclusion ?? "");
          return failed || conclusion === "success" ? [{ sha, failed }] : [];
        }),
      );
    },
    async passedOnRerun(since, enough) {
      const passed = await runs(since, "status=success");
      const rerun = passed.filter((run) => run.run_attempt > 1);
      if (rerun.length < enough) return rerun.length;
      const firstAttempts = await Promise.all(
        rerun
          .slice(0, MAX_RERUNS_CHECKED)
          .map(({ id }) => get(attemptSchema, `/actions/runs/${id}/attempts/1`)),
      );
      const count = firstAttempts.filter(({ conclusion }) => FAILED.has(conclusion ?? "")).length;
      return count < enough && rerun.length > MAX_RERUNS_CHECKED ? null : count;
    },
    reviewComments(since, enough) {
      return countReviewComments(
        enough,
        async (page) => {
          const query = `state=closed&sort=updated&direction=desc&per_page=${HISTORY_PAGE_SIZE}&page=${page}`;
          const { items, size } = await get(pageOf(closedPullSchema), `/pulls?${query}`);
          return {
            changes: items
              .filter((pull) => pull.merged_at && Date.parse(pull.merged_at) >= since.getTime())
              .map((pull) => pull.number),
            last:
              size < HISTORY_PAGE_SIZE ||
              items.some((pull) => Date.parse(pull.updated_at) < since.getTime()),
          };
        },
        async (page) => {
          const query = `sort=created&direction=desc&since=${since.toISOString()}&per_page=${HISTORY_PAGE_SIZE}&page=${page}`;
          const { items, size } = await get(pageOf(commentSchema), `/pulls/comments?${query}`);
          return {
            changes: items
              .filter((comment) => !isBotAuthored(comment))
              .map((comment) => Number(comment.pull_request_url.split("/").at(-1))),
            last: size < HISTORY_PAGE_SIZE,
          };
        },
      );
    },
    isRateLimit: (error) =>
      /GitHub API error \((403|429)\)/.test(String(error)) && isGitHubTransientError(error),
  };
}
