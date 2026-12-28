/**
 * `GET /api/agent-prs/diff` and `GET /api/agent-prs/discussion` — the diff, and
 * the description and comments, of one PR/MR in the agent PR registry. They are
 * separate requests so a failure reading comments never hides the diff.
 *
 * The caller names a registry row (`provider`, `repo`, `number`, and
 * optionally `instance` to tell two hosts apart). Nothing from the request is
 * ever used as a URL: host requests are built from the stored row, with the
 * credentials configured for that repository. Tokens stay in this process, and
 * errors carry only a status and our own wording.
 */

import { GitHubReauthRequiredError } from "@devintern/task-trackers";

import type { ChangeDiscussion } from "../code-host/change-discussion";
import {
  ChangeDiffHostError,
  DIFF_READ_TIMEOUT_MS,
  applyDiffLimits,
} from "../code-host/change-diff";
import type { ChangeDiff } from "../code-host/change-diff";
import { fetchBitbucketPrDiff } from "../code-host/bitbucket/pr-diff";
import { fetchBitbucketPrDiscussion } from "../code-host/bitbucket/pr-discussion";
import { GitHubAppAuth } from "../code-host/github/app-auth";
import { resolveGitHubAuthForApi } from "../code-host/github/auth";
import { fetchGitHubPrDiff } from "../code-host/github/pr-diff";
import { fetchGitHubPrDiscussion } from "../code-host/github/pr-discussion";
import { fetchGitLabMrDiff } from "../code-host/gitlab/mr-diff";
import { fetchGitLabMrDiscussion } from "../code-host/gitlab/mr-discussion";
import { parseGitLabHostAliases, parseGitRemoteUrl } from "../code-host/provider";
import type { CodeHostProvider } from "../code-host/provider";
import { resolveGitLabCodeHostConfig } from "../code-host/shared";
import type { AgentPr } from "../state/worker-state";
import { loadWorkspaceConfig } from "../workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { buildFleetEventEnv, parseEnvFile, repoGitHubSlug } from "../workspace/env";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import type { DashboardData } from "./dashboard-data";
import { badRequest } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

/** Body of a successful `GET /api/agent-prs/diff`. */
export type AgentPrDiffResponse =
  | ({ available: true; prUrl: string } & ChangeDiff)
  /** The diff cannot be read with this configuration; open the PR on the host. */
  | { available: false; prUrl: string; reason: string };

/** Body of a successful `GET /api/agent-prs/discussion`. */
export type AgentPrDiscussionResponse =
  | ({ available: true; prUrl: string } & ChangeDiscussion)
  | { available: false; prUrl: string; reason: string };

/**
 * Idle timeout the server must allow this route: past the read deadline, so a
 * slow host still gets an answer instead of Bun closing the connection.
 */
export const DIFF_ROUTE_IDLE_TIMEOUT_SECONDS = DIFF_READ_TIMEOUT_MS / 1000 + 15;

const HOST_NAMES: Record<CodeHostProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
};

type Env = Record<string, string | undefined>;

/** The registry row a request names. */
export interface AgentPrIdentity {
  provider: string;
  repo: string;
  number: number;
  instance: string | null;
}

export function parseAgentPrIdentity(params: URLSearchParams): AgentPrIdentity | null {
  const provider = params.get("provider");
  const repo = params.get("repo");
  const number = Number(params.get("number"));
  if (!provider || !repo || !Number.isSafeInteger(number) || number < 1) return null;
  return { provider, repo, number, instance: params.get("instance") };
}

function remoteMatches(repo: RepoConfig, pr: AgentPr, env: Env): boolean {
  const project = pr.projectPath.toLowerCase();
  if (pr.provider === "github") return repoGitHubSlug(repo)?.toLowerCase() === project;
  const remote = parseGitRemoteUrl(repo.remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
  return remote?.provider === pr.provider && remote.projectPath.toLowerCase() === project;
}

/**
 * The environment the worker uses for follow-ups on this PR's repository.
 * A PR whose repository is no longer registered gets the workspace `.env`.
 */
function repoCredentialEnv(workspaceDir: string, pr: AgentPr): Env {
  let config: WorkspaceConfig | null = null;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch {
    // No usable workspace.toml: only the workspace-level credentials apply.
  }
  for (const repo of config?.repos ?? []) {
    const env = buildFleetEventEnv(config!, repo, workspaceDir);
    if (remoteMatches(repo, pr, env)) return env;
  }
  return {
    ...process.env,
    ...parseEnvFile(workspaceEnvPath(workspaceDir)),
    // Where a stored GitHub connection is looked up.
    DEVINTERN_WORKSPACE_DIR: workspaceDir,
  };
}

/** Why a PR's diff cannot be read, in words for the dashboard. */
interface Unavailable {
  reason: string;
}

/** `GITHUB_TOKEN`, else the stored OAuth connection, else the GitHub App. */
async function githubToken(env: Env, repo: string): Promise<string | Unavailable> {
  const auth = resolveGitHubAuthForApi(env);
  if (auth?.kind === "token") return auth.token;
  if (auth) {
    try {
      return await auth.getToken();
    } catch (error) {
      if (error instanceof GitHubReauthRequiredError) return { reason: error.message };
      throw new ChangeDiffHostError("Could not get a GitHub token for this repository.");
    }
  }
  const app = GitHubAppAuth.fromEnvironment(env);
  const [owner, name] = repo.split("/");
  if (!app || !owner || !name) {
    return { reason: "No GitHub token or GitHub App is configured for this repository." };
  }
  try {
    return await app.getTokenForRepository(owner, name);
  } catch {
    throw new ChangeDiffHostError("GitHub App authentication failed for this repository.");
  }
}

/** The host reads one route needs; each gets that host's credentials. */
interface HostReaders<T> {
  github: (...args: Parameters<typeof fetchGitHubPrDiff>) => Promise<T>;
  gitlab: (...args: Parameters<typeof fetchGitLabMrDiff>) => Promise<T>;
  bitbucket: (...args: Parameters<typeof fetchBitbucketPrDiff>) => Promise<T>;
}

const DIFF_READERS: HostReaders<ChangeDiff> = {
  github: fetchGitHubPrDiff,
  gitlab: fetchGitLabMrDiff,
  bitbucket: fetchBitbucketPrDiff,
};

const DISCUSSION_READERS: HostReaders<ChangeDiscussion> = {
  github: fetchGitHubPrDiscussion,
  gitlab: fetchGitLabMrDiscussion,
  bitbucket: fetchBitbucketPrDiscussion,
};

async function readFromHost<T>(
  readers: HostReaders<T>,
  pr: AgentPr,
  env: Env,
  deadline: AbortSignal,
): Promise<T | Unavailable> {
  if (pr.provider === "github") {
    const token = await githubToken(env, pr.projectPath);
    if (typeof token !== "string") return token;
    return readers.github(token, pr.projectPath, pr.changeNumber, deadline);
  }
  if (pr.provider === "gitlab") {
    // Also refuses when the stored instance is not the configured one, so the
    // token is never sent anywhere else.
    const config = resolveGitLabCodeHostConfig(pr.instanceUrl, env);
    if (!config.ok) return { reason: config.message };
    const project = pr.projectId ?? pr.projectPath;
    return readers.gitlab(config, project, pr.changeNumber, deadline);
  }
  if (!env.BITBUCKET_TOKEN) {
    return { reason: "No BITBUCKET_TOKEN is configured for this repository." };
  }
  return readers.bitbucket(env.BITBUCKET_TOKEN, pr.projectPath, pr.changeNumber, deadline);
}

/**
 * {@link readFromHost} under one overall deadline. The race also bounds steps
 * that take no abort signal, such as GitHub App token requests.
 */
function readInTime<T>(
  readers: HostReaders<T>,
  pr: AgentPr,
  env: Env,
  deadline: AbortSignal,
): Promise<T | Unavailable> {
  const expired = new Promise<never>((_, reject) => {
    // A turn later, so readers that keep partial results can settle first.
    deadline.addEventListener("abort", () => setTimeout(() => reject(deadline.reason), 50), {
      once: true,
    });
  });
  return Promise.race([readFromHost(readers, pr, env, deadline), expired]);
}

/** Message for a failure that may quote host data, which is never passed on. */
function failureMessage(provider: CodeHostProvider, error: unknown): string {
  if (error instanceof ChangeDiffHostError) return error.message;
  console.warn(
    `⚠️  [dashboard] reading a ${provider} diff failed: ${error instanceof Error ? error.name : "unknown error"}`,
  );
  return "The code host sent a response the dashboard could not read.";
}

/** Look up the PR named by `params` and read it with `readers`. */
async function handleAgentPrRead<T extends object>(
  readers: HostReaders<T>,
  data: DashboardData,
  params: URLSearchParams,
  shape: (result: T) => object,
): Promise<ApiResponse> {
  const query = parseAgentPrIdentity(params);
  if (!query) return badRequest("provider, repo, and a positive number are required");
  const pr = data.findAgentPr(query);
  if (!pr) return { status: 404, body: { error: "no such agent PR" } };

  const deadline = AbortSignal.timeout(DIFF_READ_TIMEOUT_MS);
  try {
    const env = repoCredentialEnv(data.workspaceDir, pr);
    const result = await readInTime(readers, pr, env, deadline);
    const body =
      "reason" in result
        ? { available: false, prUrl: pr.webUrl, reason: result.reason }
        : { available: true, prUrl: pr.webUrl, ...shape(result) };
    return { status: 200, body };
  } catch (error) {
    // An expired deadline surfaces as whatever step it interrupted (connect,
    // response body, parse), so it is reported from the signal, not the error.
    const message = deadline.aborted
      ? `${HOST_NAMES[pr.provider]} did not answer in time.`
      : failureMessage(pr.provider, error);
    return { status: 502, body: { error: message, prUrl: pr.webUrl } };
  }
}

/**
 * @param data - Dashboard data source (registry and workspace home)
 * @param params - `provider`, `repo`, `number`, optional `instance`
 */
export function handleAgentPrDiff(
  data: DashboardData,
  params: URLSearchParams,
): Promise<ApiResponse> {
  return handleAgentPrRead(DIFF_READERS, data, params, (diff) => ({
    ...diff,
    files: applyDiffLimits(diff.files),
  }));
}

/** Same parameters as {@link handleAgentPrDiff}. */
export function handleAgentPrDiscussion(
  data: DashboardData,
  params: URLSearchParams,
): Promise<ApiResponse> {
  return handleAgentPrRead(DISCUSSION_READERS, data, params, (discussion) => discussion);
}
