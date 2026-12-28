/**
 * Titles and descriptions of many pull or merge requests of one repository,
 * read from its code host with bounded parallelism and time. What cannot be
 * read is left out and explained; nothing here throws.
 */

import { z } from "zod";

import { ChangeDiffHostError, requestHost } from "./change-diff";
import { gitHubRepoToken } from "./github/repo-token";
import type { Unavailable } from "./github/repo-token";
import { GitLabApi } from "./gitlab/api";
import type { CodeHostProvider, CodeHostRepository } from "./provider";
import { resolveGitLabCodeHostConfig } from "./shared";

type Env = Record<string, string | undefined>;

/** What the host shows for one pull or merge request. */
export interface ChangeText {
  title: string;
  body: string;
}

export interface ChangeTexts {
  /** By pull or merge request number. */
  texts: ReadonlyMap<number, ChangeText>;
  /** Why the others are missing, in words for a person. */
  problems: readonly string[];
}

/** Reads one batch; a number the host does not return is simply absent. */
interface TextReader {
  batchSize: number;
  read: (numbers: readonly number[]) => Promise<Map<number, ChangeText>>;
}

const LOOKUP_TIMEOUT_MS = 30_000;
const MAX_PARALLEL = 4;

const HOST_NAMES: Record<CodeHostProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
};

const gitHubPullSchema = z.object({ title: z.string(), body: z.string().nullish() });
const gitHubAnswerSchema = z.object({
  data: z
    .object({ repository: z.record(z.string(), gitHubPullSchema.nullable()).nullish() })
    .nullish(),
  errors: z.array(z.looseObject({ type: z.string().optional() })).nullish(),
});

function gitHubReader(token: string, slug: string, deadline: AbortSignal): TextReader {
  const [owner = "", repo = ""] = slug.split("/");
  return {
    batchSize: 40,
    read: async (numbers) => {
      const fields = numbers.map((n) => `p${n}: pullRequest(number: ${n}) { title body }`);
      const query = `query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) { ${fields.join("\n")} }
      }`;
      const response = await requestHost("GitHub", deadline, (signal) =>
        fetch("https://api.github.com/graphql", {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "User-Agent": "devintern",
          },
          body: JSON.stringify({ query, variables: { owner, repo } }),
        }),
      );
      // A pull request GitHub refuses comes back as null next to an error; the rest is usable.
      const { data, errors } = gitHubAnswerSchema.parse(await response.json());
      if (errors?.some((error) => error.type === "RATE_LIMITED")) {
        throw new ChangeDiffHostError("GitHub's rate limit is used up; try again later.", 429);
      }
      return new Map(
        numbers.flatMap((n): [number, ChangeText][] => {
          const pull = data?.repository?.[`p${n}`];
          return pull ? [[n, { title: pull.title, body: pull.body ?? "" }]] : [];
        }),
      );
    },
  };
}

const gitLabListSchema = z.array(
  z.object({ iid: z.number(), title: z.string(), description: z.string().nullish() }),
);

function gitLabReader(api: GitLabApi, projectPath: string, deadline: AbortSignal): TextReader {
  return {
    batchSize: 50,
    read: async (numbers) => {
      const query = new URLSearchParams({ scope: "all", state: "all", per_page: "100" });
      for (const n of numbers) query.append("iids[]", String(n));
      const path = `/projects/${encodeURIComponent(projectPath)}/merge_requests?${query}`;
      const response = await requestHost("GitLab", deadline, (signal) =>
        api.request(path, { signal }, { maxRetries: 0 }),
      );
      const found = gitLabListSchema.parse(await response.json());
      return new Map(found.map((mr) => [mr.iid, { title: mr.title, body: mr.description ?? "" }]));
    },
  };
}

const bitbucketPullSchema = z.object({ title: z.string(), description: z.string().nullish() });

function bitbucketReader(token: string, projectPath: string, deadline: AbortSignal): TextReader {
  const base = `https://api.bitbucket.org/2.0/repositories/${projectPath}/pullrequests`;
  return {
    batchSize: 1,
    read: async (numbers) => {
      const texts = new Map<number, ChangeText>();
      for (const n of numbers) {
        const response = await requestHost("Bitbucket", deadline, (signal) =>
          fetch(`${base}/${n}`, {
            signal,
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          }),
        );
        const pull = bitbucketPullSchema.parse(await response.json());
        texts.set(n, { title: pull.title, body: pull.description ?? "" });
      }
      return texts;
    },
  };
}

/** The reader for the repository's host, with the credentials in `env`. */
async function openReader(
  { provider, instanceUrl, projectPath }: CodeHostRepository,
  env: Env,
  deadline: AbortSignal,
): Promise<TextReader | Unavailable> {
  if (provider === "github") {
    const token = await gitHubRepoToken(env, projectPath);
    return typeof token === "string" ? gitHubReader(token, projectPath, deadline) : token;
  }
  if (provider === "gitlab") {
    const config = resolveGitLabCodeHostConfig(instanceUrl, env);
    if (!config.ok) return { reason: config.message };
    return gitLabReader(new GitLabApi(config), projectPath, deadline);
  }
  if (!env.BITBUCKET_TOKEN) {
    return { reason: "No BITBUCKET_TOKEN is configured for this repository." };
  }
  return bitbucketReader(env.BITBUCKET_TOKEN, projectPath, deadline);
}

/** Whether further requests would fail the same way: refused, rate limited, or unreachable. */
function isFinal(error: unknown): boolean {
  if (!(error instanceof ChangeDiffHostError)) return false;
  return error.status === undefined || [401, 403, 429].includes(error.status);
}

/** Rejects once `deadline` passes: getting a token does not watch the signal. */
function expiry(deadline: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    deadline.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
  });
}

/**
 * Read the title and description of each of these pull or merge requests.
 * Never rejects.
 *
 * @param env - Environment with the repository's own credentials
 */
export async function readChangeTexts(
  repository: CodeHostRepository,
  env: Env,
  numbers: readonly number[],
  { timeoutMs = LOOKUP_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<ChangeTexts> {
  if (numbers.length === 0) return { texts: new Map(), problems: [] };
  const host = HOST_NAMES[repository.provider];
  const deadline = AbortSignal.timeout(timeoutMs);
  const texts = new Map<number, ChangeText>();
  const problems = new Set<string>();
  const note = (error: unknown): void => {
    if (deadline.aborted) problems.add(`${host} did not answer in time.`);
    else if (error instanceof ChangeDiffHostError) problems.add(error.message);
    // Other errors may quote what the host sent.
    else problems.add(`${host} sent an answer that could not be read.`);
  };

  const readAll = async (): Promise<void> => {
    const reader = await openReader(repository, env, deadline);
    if ("reason" in reader) {
      problems.add(reader.reason);
      return;
    }
    const batches: (readonly number[])[] = [];
    for (let at = 0; at < numbers.length; at += reader.batchSize) {
      batches.push(numbers.slice(at, at + reader.batchSize));
    }
    const drain = async (): Promise<void> => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        try {
          const found = await reader.read(batch);
          for (const [number, text] of found) texts.set(number, text);
          if (batch.some((n) => !found.has(n))) {
            problems.add(`${host} did not return them (deleted, or the token cannot see them).`);
          }
        } catch (error) {
          note(error);
          if (isFinal(error)) batches.length = 0;
        }
      }
    };
    await Promise.all(Array.from({ length: MAX_PARALLEL }, drain));
  };

  try {
    await Promise.race([readAll(), expiry(deadline)]);
  } catch (error) {
    note(error);
  }
  // Copies: a request that outlives the deadline must not change the result.
  return { texts: new Map(texts), problems: [...problems] };
}
