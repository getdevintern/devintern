/**
 * GitHub credentials for a `gh` call the worker makes itself about one repo's
 * pull request (a plan's conformance review).
 *
 * `gh` prefers `GH_TOKEN`/`GITHUB_TOKEN` over its keyring login, and the
 * worker's own environment carries the workspace-wide token, which may not see
 * the repo. The token values come from {@link buildRepoRunEnv}, so the call
 * authenticates like a run in that repo.
 */

import { isAbsolute, join } from "path";

import { loadWorkspaceConfig } from "./config";
import type { RepoConfig, TeamConfig } from "./config";
import { findRepo, resolveCredentialTeam } from "./config-lookup";
import { buildRepoRunEnv, parseEnvFile, teamOverlayEnv } from "./env";
import { workspaceConfigPath, workspaceEnvPath } from "./paths";

/** In the order `gh` prefers them. */
const TOKEN_KEYS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

type TokenKey = (typeof TOKEN_KEYS)[number];

/** The environment of a `gh` call and a token-free description of its credentials. */
export interface GitHubCliCredentials {
  env: Record<string, string | undefined>;
  /** Where the credentials come from, e.g. `GITHUB_TOKEN from repo web env_file`. */
  source: string;
  /** What to check when the call fails. */
  hint: string;
  /** Strip the token values out of text that will be logged or stored. */
  redact: (text: string) => string;
}

/** Which repo or team layer sets `key`, strongest first; undefined when neither does. */
function ownLayer(
  key: TokenKey,
  repo: RepoConfig,
  team: TeamConfig | undefined,
  workspaceDir: string,
): string | undefined {
  if (team) {
    const overlay = teamOverlayEnv(
      parseEnvFile(workspaceEnvPath(workspaceDir)),
      team,
      workspaceDir,
    );
    if (overlay[key]) return `team ${team.name} credentials`;
  }
  if (repo.env[key]) return `repo ${repo.name} [repos.env]`;
  if (!repo.envFile) return undefined;
  const path = isAbsolute(repo.envFile) ? repo.envFile : join(workspaceDir, repo.envFile);
  return parseEnvFile(path)[key] ? `repo ${repo.name} env_file` : undefined;
}

function describe(
  env: Record<string, string | undefined>,
  source: string,
  hint: string,
): GitHubCliCredentials {
  const secrets = TOKEN_KEYS.flatMap((key) => env[key] || []);
  return {
    env,
    source,
    hint,
    redact: (text) => secrets.reduce((out, secret) => out.replaceAll(secret, "***"), text),
  };
}

/** The worker's own environment, untouched. */
function workerCredentials(): GitHubCliCredentials {
  const env = { ...process.env };
  const key = TOKEN_KEYS.find((candidate) => env[candidate]);
  return key
    ? describe(env, `the worker's ${key}`, "check that this token can read the repository")
    : describe(env, "the gh CLI login", "check `gh auth status` on the worker");
}

/** The configured repo and the team its ad-hoc runs borrow credentials from. */
function configuredRepo(
  workspaceDir: string,
  repoName: string,
  teamName: string | undefined,
): { repo: RepoConfig; team: TeamConfig | undefined } | undefined {
  let config;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch {
    return undefined;
  }
  const repo = findRepo(config, repoName);
  if (!repo) return undefined;
  const resolved = resolveCredentialTeam(config, repoName, teamName);
  return { repo, team: resolved.ok ? resolved.team : undefined };
}

/**
 * Credentials for a `gh` call about a pull request of `repoName`. A `GH_TOKEN`
 * or `GITHUB_TOKEN` set by the repo or its credential team replaces the
 * worker's; without one the worker's environment is returned unchanged.
 *
 * @param workspaceDir - Workspace home
 * @param repoName - `[[repos]]` name
 * @param teamName - Team the task was enqueued with, if any
 */
export function resolveGitHubCliCredentials(
  workspaceDir: string,
  repoName: string,
  teamName?: string,
): GitHubCliCredentials {
  const target = configuredRepo(workspaceDir, repoName, teamName);
  if (!target) return workerCredentials();
  const { repo, team } = target;
  const own = TOKEN_KEYS.flatMap((key) => {
    const layer = ownLayer(key, repo, team, workspaceDir);
    return layer ? [{ key, layer }] : [];
  });
  const used = own[0];
  if (!used) return workerCredentials();
  const runEnv = buildRepoRunEnv(repo, team, workspaceDir);
  const env = { ...process.env };
  // An inherited GH_TOKEN would outrank the repo's GITHUB_TOKEN.
  delete env.GH_TOKEN;
  for (const { key } of own) env[key] = runEnv[key];
  return describe(
    env,
    `${used.key} from ${used.layer}`,
    "check that this token can read the repository",
  );
}
