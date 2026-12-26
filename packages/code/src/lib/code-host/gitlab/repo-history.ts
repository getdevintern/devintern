/**
 * {@link RepoHistory} from GitLab pipelines and project events. GitLab lists
 * retried jobs only one pipeline at a time, so re-runs are not offered.
 */

import { z } from "zod";

import { isWorkerComment } from "../../review/mention-trigger";
import { countReviewComments, HISTORY_PAGE_SIZE, summarizeCi } from "../repo-history";
import type { RepoHistory } from "../repo-history";
import { gitLabErrorMessage } from "./api";
import type { GitLabApi } from "./api";
import { bodyParser, listOf } from "./response-schemas";

/** Bot accounts by name: `project_12_bot_ab34`, `renovate-bot`. */
const BOT_NAME = /(^|[-_.])bot([-_.\d]|$)|^service_account_/i;
/** Each costs a request; authors beyond these are judged by name only. */
const MAX_AUTHORS_CHECKED = 10;

const projectSchema = z.object({ default_branch: z.string().min(1) });
const pipelineSchema = z.object({ sha: z.string(), status: z.string() });
const mergeRequestSchema = z.object({ iid: z.number(), merged_at: z.string().nullish() });
const userSchema = z.object({ bot: z.boolean().optional().catch(undefined) });
/** A comment event; a comment on the code is a `DiffNote`. */
const commentEventSchema = z.object({
  note: z.object({
    type: z.literal("DiffNote"),
    noteable_type: z.literal("MergeRequest"),
    noteable_iid: z.number(),
    system: z.boolean().catch(false),
    body: z.string().catch(""),
    author: z.object({ id: z.number(), username: z.string() }),
  }),
});

export function createGitLabRepoHistory(
  api: Pick<GitLabApi, "request">,
  projectPath: string,
  signal: AbortSignal,
): RepoHistory {
  const project = `/projects/${encodeURIComponent(projectPath)}`;
  const get = async <T>(schema: z.ZodType<T>, path: string) => {
    const what = path.split("?")[0] ?? path;
    const response = await api.request(path, { signal });
    if (!response.ok) {
      throw new Error(`GitLab API error (${await gitLabErrorMessage(response)}) for ${what}`);
    }
    const body: unknown = await response.json();
    // Not by size: GitLab leaves entries the token may not see out of a full page.
    return { data: bodyParser(schema, what)(body), last: !response.headers.get("x-next-page") };
  };
  const bots = new Map<number, boolean>();
  const isBot = async ({ id, username }: { id: number; username: string }): Promise<boolean> => {
    if (BOT_NAME.test(username)) return true;
    const known = bots.get(id);
    if (known !== undefined) return known;
    if (bots.size >= MAX_AUTHORS_CHECKED) return false;
    const bot = (await get(userSchema, `/users/${id}`)).data.bot === true;
    bots.set(id, bot);
    return bot;
  };
  return {
    async ciOnDefaultBranch(since) {
      const { default_branch: branch } = (await get(projectSchema, project)).data;
      const query = `ref=${encodeURIComponent(branch)}&source=push&updated_after=${since.toISOString()}&per_page=${HISTORY_PAGE_SIZE}`;
      const { data } = await get(listOf(pipelineSchema), `${project}/pipelines?${query}`);
      return summarizeCi(
        data.flatMap(({ sha, status }) =>
          status === "failed" || status === "success" ? [{ sha, failed: status === "failed" }] : [],
        ),
      );
    },
    reviewComments(since, enough) {
      return countReviewComments(
        enough,
        async (page) => {
          const query = `state=merged&order_by=updated_at&updated_after=${since.toISOString()}&per_page=${HISTORY_PAGE_SIZE}&page=${page}`;
          const path = `${project}/merge_requests?${query}`;
          const { data, last } = await get(listOf(mergeRequestSchema), path);
          return {
            changes: data
              .filter(({ merged_at: at }) => at && Date.parse(at) >= since.getTime())
              .map(({ iid }) => iid),
            last,
          };
        },
        async (page, merged) => {
          const query = `action=commented&after=${since.toISOString().slice(0, 10)}&per_page=${HISTORY_PAGE_SIZE}&page=${page}`;
          const path = `${project}/events?${query}`;
          const { data, last } = await get(listOf(commentEventSchema), path);
          const changes: number[] = [];
          for (const { note } of data) {
            const { noteable_iid: iid, system, body, author } = note;
            if (system || !merged.has(iid) || isWorkerComment(body)) continue;
            if (!(await isBot(author))) changes.push(iid);
          }
          return { changes, last };
        },
      );
    },
    isRateLimit: (error) => String(error).includes("GitLab API error (429"),
  };
}
