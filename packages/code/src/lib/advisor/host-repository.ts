/** Which code host a workspace repository is on, judged with the settings its runs get. */

import { parseGitLabHostAliases, parseGitRemoteUrl } from "../code-host/provider";
import type { CodeHostRepository } from "../code-host/provider";
import { resolveCredentialTeam } from "../workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config-types";
import { buildRepoRunEnv } from "../workspace/env";

export type Env = Record<string, string | undefined>;

/** The environment of an automation run in the repository. Throws when an env file is unreadable. */
export function repoHostEnv(config: WorkspaceConfig, repo: RepoConfig, workspaceDir: string): Env {
  const credentials = resolveCredentialTeam(config, repo.name);
  return buildRepoRunEnv(repo, credentials.ok ? credentials.team : undefined, workspaceDir);
}

/** The repository a remote names, or null for a host the worker does not know. */
export function hostRepository(remote: string, env: Env): CodeHostRepository | null {
  return parseGitRemoteUrl(remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
}
