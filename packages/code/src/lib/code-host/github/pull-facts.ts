/** {@link PullHistory} from GitHub's GraphQL API, which answers for many pull requests at once. */

import { z } from "zod";

import { Utils } from "../../utils";
import { findReverted, isDocsOrTestPath } from "../pull-facts";
import type { BranchCommit, PullFacts, PullHistory } from "../pull-facts";
import { apiErrorMessage } from "./github-errors";
import type { GitHubReviewsClient } from "./reviews";

const PULLS_PER_REQUEST = 10;
const MAX_PARALLEL = 4;
const MAX_COMMITS = 50;
const MAX_FILES = 100;
/** 500 commits of the default branch; with more, reverts are unknown. */
const MAX_HISTORY_PAGES = 5;

// `totalCount` of `timelineItems` ignores `itemTypes`; only `filteredCount` counts the asked events.
const PULL_FIELDS = `
  number title createdAt mergedAt baseRefName
  mergedBy { __typename login }
  mergeCommit { oid }
  requested: reviews(states: [CHANGES_REQUESTED], first: 1) { totalCount }
  dismissed: timelineItems(itemTypes: [REVIEW_DISMISSED_EVENT], first: 50) {
    totalCount: filteredCount
    nodes { ... on ReviewDismissedEvent { previousReviewState } }
  }
  ready: timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], last: 1) {
    nodes { ... on ReadyForReviewEvent { createdAt } }
  }
  forced: timelineItems(itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT], first: 1) {
    totalCount: filteredCount
  }
  files(first: ${MAX_FILES}) { totalCount nodes { path changeType } }
  commits(first: ${MAX_COMMITS}) {
    totalCount
    nodes { commit {
      oid messageHeadline authoredDate committedDate
      parents(first: 1) { totalCount }
      author { email user { login } }
      committer { email }
      statusCheckRollup { state }
    } }
  }
  head: commits(last: 1) {
    nodes { commit { statusCheckRollup { contexts(first: 1) { totalCount } } } }
  }`;

const HISTORY_QUERY = `query($owner: String!, $repo: String!, $since: GitTimestamp!, $after: String) {
  repository(owner: $owner, name: $repo) { defaultBranchRef { name target { ... on Commit {
    history(since: $since, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { oid message associatedPullRequests(first: 1) { nodes { number } } }
    }
  } } } }
}`;

const time = z.string().transform((text, context) => {
  const at = Date.parse(text);
  if (Number.isFinite(at)) return at;
  context.addIssue("not a time");
  return z.NEVER;
});
const count = z.object({ totalCount: z.number() });
const identity = z.object({ email: z.string().nullable() }).nullable();

const commitSchema = z.object({
  oid: z.string(),
  messageHeadline: z.string(),
  authoredDate: time,
  committedDate: time,
  parents: count,
  author: z
    .object({ email: z.string().nullable(), user: z.object({ login: z.string() }).nullable() })
    .nullable(),
  committer: identity,
  statusCheckRollup: z.object({ state: z.string() }).nullable(),
});

const pullSchema = z.object({
  number: z.number(),
  title: z.string(),
  createdAt: time,
  mergedAt: time.nullable(),
  baseRefName: z.string(),
  mergedBy: z.object({ __typename: z.string(), login: z.string() }).nullable(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
  requested: count,
  dismissed: z.object({
    totalCount: z.number(),
    nodes: z.array(z.object({ previousReviewState: z.string() })),
  }),
  ready: z.object({ nodes: z.array(z.object({ createdAt: time })) }),
  forced: count,
  files: z.object({
    totalCount: z.number(),
    nodes: z.array(z.object({ path: z.string(), changeType: z.string() })),
  }),
  commits: z.object({ totalCount: z.number(), nodes: z.array(z.object({ commit: commitSchema })) }),
  head: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({ statusCheckRollup: z.object({ contexts: count }).nullable() }),
      }),
    ),
  }),
});

type Pull = z.infer<typeof pullSchema>;
type Commit = z.infer<typeof commitSchema>;

const historySchema = z.object({
  repository: z.object({
    defaultBranchRef: z.object({
      name: z.string(),
      target: z.object({
        history: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(
            z.object({
              oid: z.string(),
              message: z.string(),
              associatedPullRequests: z.object({
                nodes: z.array(z.object({ number: z.number() })),
              }),
            }),
          ),
        }),
      }),
    }),
  }),
});

const envelopeSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.unknown()).nullish(),
});

const isBot = (login: string) => login.endsWith("[bot]");

const CI_RESULTS: Record<string, "passed" | "failed"> = {
  SUCCESS: "passed",
  FAILURE: "failed",
  ERROR: "failed",
};

/** Whether two commits name the same author and the same committer; unknown ones never do. */
function sameIdentity(a: Commit, b: Commit | undefined): boolean {
  const same = (x?: string | null, y?: string | null) => Boolean(x) && x === y;
  return same(a.author?.email, b?.author?.email) && same(a.committer?.email, b?.committer?.email);
}

function docsOrTestsOnly({ files }: Pull): boolean | null {
  if (files.nodes.length < files.totalCount) return null;
  // A rename does not tell where the file came from.
  return (
    files.totalCount > 0 &&
    files.nodes.every(({ path, changeType }) => changeType !== "RENAMED" && isDocsOrTestPath(path))
  );
}

function toFacts(pull: Pull, reverted: boolean | null): PullFacts {
  const commits = pull.commits.nodes.map(({ commit }) => commit);
  return {
    number: pull.number,
    readyAt: pull.ready.nodes[0]?.createdAt ?? pull.createdAt,
    mergedAt: pull.mergedAt,
    mergedByPerson: pull.mergedBy?.__typename === "User" && !isBot(pull.mergedBy.login),
    changesRequested:
      pull.requested.totalCount > 0 ||
      // More than were read could hide one.
      pull.dismissed.totalCount > pull.dismissed.nodes.length ||
      pull.dismissed.nodes.some((node) => node.previousReviewState === "CHANGES_REQUESTED"),
    rewritten: pull.forced.totalCount > 0,
    hasChecks: (pull.head.nodes[0]?.commit.statusCheckRollup?.contexts.totalCount ?? 0) > 0,
    reverted,
    docsOrTestsOnly: docsOrTestsOnly(pull),
    commits:
      commits.length < pull.commits.totalCount
        ? null
        : commits.map((commit) => ({
            authoredAt: commit.authoredDate,
            committedAt: commit.committedDate,
            byUser: commit.author?.user != null && !isBot(commit.author.user.login),
            likeFirst: sameIdentity(commit, commits[0]),
            isMerge: commit.parents.totalCount > 1,
            ci: CI_RESULTS[commit.statusCheckRollup?.state ?? ""] ?? null,
          })),
  };
}

/**
 * Read these pull requests of one repository.
 *
 * @param slug - `owner/repo`
 * @param numbers - Bounded by the caller
 * @throws When GitHub refuses any part: a missing part never reads as "nothing there"
 */
export async function readGitHubPullFacts(
  client: Pick<GitHubReviewsClient, "getToken">,
  slug: string,
  numbers: readonly number[],
  signal: AbortSignal,
): Promise<PullHistory["pulls"]> {
  const [owner = "", repo = ""] = slug.split("/");
  const query = async <T>(
    schema: z.ZodType<T>,
    text: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> => {
    const response = await Utils.fetchWithRetry(
      "https://api.github.com/graphql",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await client.getToken(owner, repo)}`,
          "Content-Type": "application/json",
          "User-Agent": "devintern",
        },
        body: JSON.stringify({ query: text, variables: { owner, repo, ...variables } }),
        signal,
      },
      { maxRetries: 0 },
    );
    if (!response.ok) throw new Error(apiErrorMessage(response.status, response.statusText));
    const { data, errors } = envelopeSchema.parse(await response.json());
    // A refused field comes back as null next to an error.
    if (errors?.length) {
      const limited = JSON.stringify(errors).includes("RATE_LIMITED");
      throw new Error(
        limited
          ? "GitHub API error (429): rate limit exceeded"
          : "GitHub refused part of the query",
      );
    }
    return schema.parse(data);
  };

  const readBatch = async (batch: readonly number[]): Promise<Pull[]> => {
    const fields = batch.map((n, index) => `p${index}: pullRequest(number: ${n}) {${PULL_FIELDS}}`);
    const text = `query($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) { ${fields.join("\n")} }
    }`;
    const { repository } = await query(z.object({ repository: z.looseObject({}) }), text);
    return batch.map((_, index) => pullSchema.parse(repository[`p${index}`]));
  };

  /** The default branch; `commits` is null when there are more than are read. */
  const historySince = async (
    since: number,
  ): Promise<{ branch: string; commits: BranchCommit[] | null }> => {
    let branch = "";
    const commits: BranchCommit[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
      const variables: Record<string, unknown> = { since: new Date(since).toISOString(), after };
      const { repository }: z.infer<typeof historySchema> = await query(
        historySchema,
        HISTORY_QUERY,
        variables,
      );
      branch = repository.defaultBranchRef.name;
      const { nodes, pageInfo } = repository.defaultBranchRef.target.history;
      commits.push(
        ...nodes.map(({ oid, message, associatedPullRequests }) => ({
          sha: oid,
          message,
          pull: associatedPullRequests.nodes[0]?.number,
        })),
      );
      if (!pageInfo.hasNextPage) return { branch, commits };
      after = pageInfo.endCursor;
    }
    return { branch, commits: null };
  };

  if (numbers.length === 0) return [];
  const batches: number[][] = [];
  for (let at = 0; at < numbers.length; at += PULLS_PER_REQUEST) {
    batches.push(numbers.slice(at, at + PULLS_PER_REQUEST));
  }
  const pulls: Pull[] = [];
  for (let at = 0; at < batches.length; at += MAX_PARALLEL) {
    pulls.push(...(await Promise.all(batches.slice(at, at + MAX_PARALLEL).map(readBatch))).flat());
  }

  const merged = pulls.filter((pull) => pull.mergedAt !== null);
  if (merged.length === 0) return pulls.map((pull) => toFacts(pull, false));
  const firstMergedAt = Math.min(...merged.map((pull) => pull.mergedAt ?? Infinity));
  const { branch, commits: history } = await historySince(firstMergedAt);
  const reverted =
    history &&
    findReverted(
      merged.map((pull) => ({
        number: pull.number,
        title: pull.title,
        shas: [
          ...pull.commits.nodes.map(({ commit }) => commit.oid),
          ...(pull.mergeCommit ? [pull.mergeCommit.oid] : []),
        ],
        headlines: pull.commits.nodes.map(({ commit }) => commit.messageHeadline),
      })),
      history,
    );
  return pulls.map((pull) => {
    if (pull.mergedAt === null) return toFacts(pull, false);
    if (reverted?.has(pull.number)) return toFacts(pull, true);
    // Commits of another branch are not read, so a revert there would be missed.
    return toFacts(pull, reverted && pull.baseRefName === branch ? false : null);
  });
}
