/**
 * The environments a GitHub repository's worker runs get, for deciding whether
 * they already have a GitHub credential (`worker doctor`, `connect github`).
 */

import { resolveCredentialTeam } from "./config";
import type { RepoConfig, TeamConfig, WorkspaceConfig } from "./config";
import { buildRepoRunEnv, buildTeamTaskEnv, gitHubSlugFromRemote } from "./env";
import { teamRepoNames } from "./router";

type Env = Record<string, string | undefined>;

function isGitHubRepo(repo: RepoConfig): boolean {
  return Boolean(repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote));
}

function automationsIn(config: WorkspaceConfig, repo: RepoConfig): WorkspaceConfig["automations"] {
  return config.automations.filter(
    (automation) =>
      automation.enabled &&
      (automation.repo ? automation.repo === repo.name : config.repos.length === 1),
  );
}

/** Whether an automation opens pull requests in `repo` without a team's task env. */
export function hasPullRequestAutomation(config: WorkspaceConfig, repo: RepoConfig): boolean {
  return automationsIn(config, repo).some((automation) => automation.openPr);
}

/**
 * The task env of every team that can route to `repo`, plus the env of runs
 * without an acquiring team when no team does or `withoutTeam` says so.
 */
function repoRunEnvs(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  processEnv: Env,
  withoutTeam: boolean,
): Env[] {
  const teams = config.teams.filter((team) => teamRepoNames(config, team).has(repo.name));
  const envs: Env[] = teams.map((team) =>
    buildTeamTaskEnv(repo, team, workspaceDir, { processEnv }),
  );
  if (envs.length === 0 || withoutTeam) {
    const credentials = resolveCredentialTeam(config, repo.name);
    envs.push(
      buildRepoRunEnv(repo, credentials.ok ? credentials.team : undefined, workspaceDir, {
        processEnv,
      }),
    );
  }
  return envs;
}

/**
 * One env per way the worker's configured work clones and fetches `repo`, on
 * any code host: every team that can route to it, and every enabled automation
 * (which needs the repository even when it opens no pull request).
 */
export function repoCloneEnvs(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  processEnv: Env,
): Env[] {
  const automated = automationsIn(config, repo).length > 0;
  return repoRunEnvs(config, repo, workspaceDir, processEnv, automated);
}

function pullRequestRunEnvs(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  processEnv: Env,
): Env[] {
  const automated = hasPullRequestAutomation(config, repo);
  return repoRunEnvs(config, repo, workspaceDir, processEnv, automated);
}

/** The run environments for one GitHub repository (see {@link gitHubRepoRunEnvs}). */
export function gitHubRepoRunEnvsFor(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  processEnv: Env,
): Env[] {
  return isGitHubRepo(repo) ? pullRequestRunEnvs(config, repo, workspaceDir, processEnv) : [];
}

/**
 * One env per way the worker runs work in a GitHub repository: the task env of
 * every team that can route to it (`buildTeamTaskEnv`), and the env without an
 * acquiring team (`buildRepoRunEnv`) when no team routes to it or an
 * automation opens pull requests there.
 *
 * @param team - Only the runs of this team
 * @param processEnv - The environment below the workspace layers
 */
export function gitHubRepoRunEnvs(
  config: WorkspaceConfig,
  workspaceDir: string,
  processEnv: Env,
  team?: TeamConfig,
): Env[] {
  return config.repos.filter(isGitHubRepo).flatMap((repo) => {
    if (!team) return pullRequestRunEnvs(config, repo, workspaceDir, processEnv);
    if (!teamRepoNames(config, team).has(repo.name)) return [];
    return [buildTeamTaskEnv(repo, team, workspaceDir, { processEnv })];
  });
}
