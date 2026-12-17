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

/**
 * One env per way the worker runs work in `repo`: the task env of every team
 * that can route to it, and the repo run env of the runs without an acquiring
 * team (ad-hoc tasks and scheduled automations, which borrow the repo's fixed
 * team when it has exactly one). Both kinds of run can happen in any repo, so
 * the repo run env is always included; callers dedupe credentials when needed.
 */
export function repoRunEnvs(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  processEnv: Env,
): Env[] {
  const teams = config.teams.filter((team) => teamRepoNames(config, team).has(repo.name));
  const envs: Env[] = teams.map((team) =>
    buildTeamTaskEnv(repo, team, workspaceDir, { processEnv }),
  );
  const credentials = resolveCredentialTeam(config, repo.name);
  envs.push(
    buildRepoRunEnv(repo, credentials.ok ? credentials.team : undefined, workspaceDir, {
      processEnv,
    }),
  );
  return envs;
}

/**
 * One env per way the worker runs work in a GitHub repository: the task env of
 * every team that can route to it (`buildTeamTaskEnv`), and the repo run env
 * without an acquiring team (`buildRepoRunEnv`) for ad-hoc tasks and
 * automations.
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
    if (!team) return repoRunEnvs(config, repo, workspaceDir, processEnv);
    if (!teamRepoNames(config, team).has(repo.name)) return [];
    return [buildTeamTaskEnv(repo, team, workspaceDir, { processEnv })];
  });
}
