/**
 * `GET /api/agent-prs/diff` — the diff of one PR/MR in the agent PR registry.
 *
 * The caller names a registry row (`provider`, `repo`, `number`, and
 * optionally `instance` to tell two hosts apart). Nothing from the request is
 * ever used as a URL: host requests are built from the stored row, with the
 * credentials configured for that repository. Tokens stay in this process, and
 * errors carry only a status and our own wording.
 */

import { GitHubReauthRequiredError } from "@devintern/task-trackers";

import {
  ChangeDiffHostError,
  DIFF_READ_TIMEOUT_MS,
  applyDiffLimits,
} from "../code-host/change-diff";
import type { ChangeDiff } from "../code-host/change-diff";
import { fetchBitbucketPrDiff } from "../code-host/bitbucket/pr-diff";
import { GitHubAppAuth } from "../code-host/github/app-auth";
import { resolveGitHubAuthForApi } from "../code-host/github/auth";
import { fetchGitHubPrDiff } from "../code-host/github/pr-diff";
import { fetchGitLabMrDiff } from "../code-host/gitlab/mr-diff";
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

interface DiffQuery {
  provider: string;
  repo: string;
  number: number;
  instance: string | null;
}

function parseQuery(params: URLSearchParams): DiffQuery | null {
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

async function readDiff(
  pr: AgentPr,
  env: Env,
  deadline: AbortSignal,
): Promise<ChangeDiff | Unavailable> {
  if (pr.provider === "github") {
    const token = await githubToken(env, pr.projectPath);
    if (typeof token !== "string") return token;
    return fetchGitHubPrDiff(token, pr.projectPath, pr.changeNumber, deadline);
  }
  if (pr.provider === "gitlab") {
    // Also refuses when the stored instance is not the configured one, so the
    // token is never sent anywhere else.
    const config = resolveGitLabCodeHostConfig(pr.instanceUrl, env);
    if (!config.ok) return { reason: config.message };
    const project = pr.projectId ?? pr.projectPath;
    return fetchGitLabMrDiff(config, project, pr.changeNumber, deadline);
  }
  if (!env.BITBUCKET_TOKEN) {
    return { reason: "No BITBUCKET_TOKEN is configured for this repository." };
  }
  return fetchBitbucketPrDiff(env.BITBUCKET_TOKEN, pr.projectPath, pr.changeNumber, deadline);
}

/**
 * {@link readDiff} under one overall deadline. The race also bounds steps that
 * take no abort signal, such as GitHub App token requests.
 */
function readDiffInTime(
  pr: AgentPr,
  env: Env,
  deadline: AbortSignal,
): Promise<ChangeDiff | Unavailable> {
  const expired = new Promise<never>((_, reject) => {
    deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
  });
  return Promise.race([readDiff(pr, env, deadline), expired]);
}

/** Message for a failure that may quote host data, which is never passed on. */
function failureMessage(provider: CodeHostProvider, error: unknown): string {
  if (error instanceof ChangeDiffHostError) return error.message;
  console.warn(
    `⚠️  [dashboard] reading a ${provider} diff failed: ${error instanceof Error ? error.name : "unknown error"}`,
  );
  return "The code host sent a response the dashboard could not read.";
}

/**
 * @param data - Dashboard data source (registry and workspace home)
 * @param params - `provider`, `repo`, `number`, optional `instance`
 */
export async function handleAgentPrDiff(
  data: DashboardData,
  params: URLSearchParams,
): Promise<ApiResponse> {
  const query = parseQuery(params);
  if (!query) return badRequest("provider, repo, and a positive number are required");
  const pr = data.findAgentPr(query);
  if (!pr) return { status: 404, body: { error: "no such agent PR" } };

  const deadline = AbortSignal.timeout(DIFF_READ_TIMEOUT_MS);
  try {
    const result = await readDiffInTime(pr, repoCredentialEnv(data.workspaceDir, pr), deadline);
    const body: AgentPrDiffResponse =
      "reason" in result
        ? { available: false, prUrl: pr.webUrl, reason: result.reason }
        : {
            available: true,
            prUrl: pr.webUrl,
            ...result,
            files: applyDiffLimits(result.files),
          };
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
