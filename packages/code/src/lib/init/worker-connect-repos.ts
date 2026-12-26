/** The GitHub repositories and GitLab projects of a workspace that relay events can cover. */

import { parseGitLabHostAliases, parseGitRemoteUrl } from "../code-host/index";
import { hasGitHubRelayRegistration, loadRelayState } from "../relay/connect";
import type { WorkspaceConfig } from "../workspace/config";
import { buildRepoEnv, gitHubSlugFromRemote } from "../workspace/env";

/** GitHub slugs represented by the workspace, deduplicated in config order. */
export function workspaceRelayRepos(config: WorkspaceConfig): string[] {
  return [
    ...new Set(
      config.repos
        .map((repo) => repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote))
        .filter((repo): repo is string => Boolean(repo)),
    ),
  ];
}

/** GitHub repositories that still need verified App pairing. */
export function unverifiedWorkspaceRelayRepos(
  config: WorkspaceConfig,
  workspaceDir: string,
): string[] {
  const state = loadRelayState(workspaceDir);
  return workspaceRelayRepos(config).filter((repo) => !hasGitHubRelayRegistration(state, repo));
}

export interface WorkspaceGitLabRelayProject {
  repoName: string;
  instanceUrl: string;
  projectPath: string;
  env: Record<string, string | undefined>;
}

/** GitLab projects represented by workspace remotes, deduplicated by instance and path. */
export function workspaceGitLabRelayProjects(
  config: WorkspaceConfig,
  workspaceDir: string,
): WorkspaceGitLabRelayProject[] {
  const projects = new Map<string, WorkspaceGitLabRelayProject>();
  for (const repo of config.repos) {
    const env = buildRepoEnv(repo, workspaceDir);
    const remote = parseGitRemoteUrl(repo.remote, {
      gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
      gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
    });
    if (remote?.provider !== "gitlab") continue;
    const key = `${remote.instanceUrl.toLowerCase()}\n${remote.projectPath.toLowerCase()}`;
    if (!projects.has(key)) {
      projects.set(key, {
        repoName: repo.name,
        instanceUrl: remote.instanceUrl,
        projectPath: remote.projectPath,
        env,
      });
    }
  }
  return [...projects.values()];
}
