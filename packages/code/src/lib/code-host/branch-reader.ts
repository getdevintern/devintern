import { GitHubAppAuth } from "./github/app-auth";
import { resolveGitHubAuthForApi } from "./github/auth";
import { GitHubPRClient } from "./github/pr-client";
import { GitLabMRClient } from "./gitlab/mr-client";
import { parseGitLabHostAliases, parseGitRemoteUrl } from "./provider";
import type { ChangeRequestIdentity, CodeHostRepository } from "./provider";
import { resolveGitLabCodeHostConfig } from "./shared";

/** Read-only view of a branch on a repository's code host. Both reads throw when they fail. */
export interface BranchReader {
  /** Commit the branch points at, or `null` when it does not exist. */
  branchHead(branch: string): Promise<string | null>;
  /** The branch's open pull or merge request, or `null` when there is none. */
  openChangeRequest(branch: string): Promise<ChangeRequestIdentity | null>;
}

type Env = Record<string, string | undefined>;

async function githubToken(repository: CodeHostRepository, env: Env): Promise<string | null> {
  const auth = resolveGitHubAuthForApi(env);
  if (auth?.kind === "token") return auth.token;
  if (auth) return auth.getToken();
  const app = GitHubAppAuth.fromEnvironment(env);
  const [owner, repo] = repository.projectPath.split("/");
  if (!app || !owner || !repo) return null;
  return app.getTokenForRepository(owner, repo);
}

/**
 * Open a {@link BranchReader} for a Git remote, with the credentials in `env`.
 *
 * @param remote - The repository's Git remote URL
 * @param env - Environment a run of this repository gets
 * @returns `null` when the code host is unsupported or has no credential
 * @throws When a stored or App credential cannot produce a token
 */
export async function openBranchReader(remote: string, env: Env): Promise<BranchReader | null> {
  const repository = parseGitRemoteUrl(remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
  if (!repository) return null;
  let client: GitHubPRClient | GitLabMRClient;
  if (repository.provider === "github") {
    const token = await githubToken(repository, env);
    if (!token) return null;
    client = new GitHubPRClient(token);
  } else if (repository.provider === "gitlab") {
    const config = resolveGitLabCodeHostConfig(repository.instanceUrl, env);
    if (!config.ok) return null;
    client = new GitLabMRClient(config.token, config.instanceUrl, {
      caFile: config.caFile,
      proxy: config.proxy,
    });
  } else {
    return null;
  }
  const path = repository.projectPath;
  return {
    branchHead: (branch) => client.getBranchHead(path, branch),
    openChangeRequest: (branch) => client.getOpenChangeRequest(path, branch),
  };
}
