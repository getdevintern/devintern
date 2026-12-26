/**
 * GitHub credentials for a `gh` call the worker makes itself about one repo's
 * pull request (a plan's conformance review).
 *
 * `gh` prefers `GH_TOKEN`/`GITHUB_TOKEN` over its keyring login, and the
 * worker's own environment carries the workspace-wide token, which may not see
 * the repo. The repo and team layers rank as they do for a run in that repo.
 */

import { isAbsolute, join } from "path";

import { loadWorkspaceConfig } from "./config";
import type { RepoConfig, TeamConfig } from "./config";
import { findRepo, resolveCredentialTeam } from "./config-lookup";
import { parseEnvFile, teamOverlayEnv } from "./env";
import { workspaceConfigPath, workspaceEnvPath } from "./paths";
import { explicitGitHubToken, GITHUB_CREDENTIAL_TEAM_ENV } from "@devintern/task-trackers";
import { githubTokenEnv } from "../code-host/github/auth";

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

/** The token variables of one config layer, and the layer's name. */
interface TokenLayer {
  name: string;
  tokens: Partial<Record<TokenKey, string>>;
}

/**
 * The strongest repo or team layer that sets a token; undefined when none does.
 * Layers are ranked before key names, so a repo's `GH_TOKEN` never outranks its
 * team's `GITHUB_TOKEN`.
 */
function tokenLayer(
  repo: RepoConfig,
  team: TeamConfig | undefined,
  workspaceDir: string,
): TokenLayer | undefined {
  const layers: Array<{ name: string; values: Record<string, string> }> = [];
  if (team) {
    const workspaceEnv = parseEnvFile(workspaceEnvPath(workspaceDir));
    layers.push({
      name: `team ${team.name} credentials`,
      values: teamOverlayEnv(workspaceEnv, team, workspaceDir),
    });
  }
  layers.push({ name: `repo ${repo.name} [repos.env]`, values: repo.env });
  if (repo.envFile) {
    const path = isAbsolute(repo.envFile) ? repo.envFile : join(workspaceDir, repo.envFile);
    layers.push({ name: `repo ${repo.name} env_file`, values: parseEnvFile(path) });
  }
  for (const { name, values } of layers) {
    const set = TOKEN_KEYS.filter((key) => values[key]);
    if (set.length === 0) continue;
    return { name, tokens: Object.fromEntries(set.map((key) => [key, values[key]])) };
  }
  return undefined;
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
 * or `GITHUB_TOKEN` set by the credential team, `[repos.env]` or the repo's
 * `env_file` (the first of these that has one) replaces the worker's; without
 * one the worker's environment is returned unchanged.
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
  const layer = tokenLayer(target.repo, target.team, workspaceDir);
  if (!layer) return workerCredentials();
  const env = { ...process.env };
  // Any other token, inherited or from a weaker layer, could outrank the layer's.
  for (const key of TOKEN_KEYS) delete env[key];
  Object.assign(env, layer.tokens);
  return describe(
    env,
    `${TOKEN_KEYS.find((key) => layer.tokens[key])} from ${layer.name}`,
    "check that this token can read the repository",
  );
}

/**
 * {@link resolveGitHubCliCredentials}, with a fresh token from the stored
 * GitHub connection when neither the repo layers nor the worker's environment
 * set one. Without a connection `gh` keeps its own login.
 */
export async function resolveGitHubCliCredentialsForCall(
  workspaceDir: string,
  repoName: string,
  teamName?: string,
): Promise<GitHubCliCredentials> {
  const configured = resolveGitHubCliCredentials(workspaceDir, repoName, teamName);
  if (configured.env.GH_TOKEN || explicitGitHubToken(configured.env)) return configured;
  const team = configuredRepo(workspaceDir, repoName, teamName)?.team;
  const scoped = {
    ...configured.env,
    DEVINTERN_WORKSPACE_DIR: workspaceDir,
    DEVINTERN_WORKSPACE_REPO: repoName,
    ...(team ? { [GITHUB_CREDENTIAL_TEAM_ENV]: team.name } : {}),
  };
  const env = await githubTokenEnv(scoped, { minValidityMs: 60 * 60 * 1000 });
  if (env === scoped) return configured;
  return describe(
    env,
    "the GitHub OAuth connection",
    "check that the DevIntern AI App is installed on the repository",
  );
}
