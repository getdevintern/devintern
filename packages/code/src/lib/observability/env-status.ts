/**
 * Which environment keys a workspace sets, and whether the credentials its
 * trackers, code hosts, and error monitors need are present. Names and
 * booleans only: no value (or part of one) ever leaves this module.
 *
 * Only workspace files are inspected (the shared `.env`, `env_file`s, and
 * inline `env` tables), composed the way the worker composes them. Variables
 * set only in the worker service's own environment are not visible here.
 */

import { resolveSentryAuth } from "./sentry-auth";
import { isAbsolute, join } from "path";

import { withoutOAuthSatisfiedKeys } from "@devintern/task-trackers";
import { TRACKER_CAPABILITIES } from "../trackers/capabilities";
import { loadWorkspaceConfig } from "../workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import {
  buildRepoCredentialEnv,
  buildTeamEnv,
  gitHubSlugFromRemote,
  parseEnvFile,
  teamTrackerEnv,
} from "../workspace/env";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { isAutomationsOnly } from "../workspace/worker-mode";
import { describeEnvFile } from "./dashboard-workspace";
import { hasGitHubCredential } from "../code-host/github/auth";

/** One place keys are set. */
export interface EnvScopeStatus {
  scope:
    | "shared_env"
    | "repo_env_file"
    | "repo_inline"
    | "team_env_file"
    | "team_inline"
    | "error_monitor_env_file"
    | "error_monitor_inline";
  /** Repo, team, or monitor the scope belongs to. */
  owner?: string;
  /** File path, for file scopes. */
  path?: string;
  /** Whether the file exists, for file scopes. */
  exists?: boolean;
  /** Key names, sorted. */
  keys: string[];
}

/** Credentials one configured integration needs. */
export interface CredentialStatus {
  kind: "tracker" | "code_host" | "error_monitor";
  /** What needs them, e.g. `jira (team platform)` or `github repo backend`. */
  subject: string;
  /** `all`: every key is needed; `any`: one of them is enough. */
  requires: "all" | "any";
  keys: { name: string; set: boolean }[];
  satisfied: boolean;
  /** Error monitors: which credential is used, when there is one. */
  credentialKind?: "api-token" | "oauth";
  /** Sentry integration: it has to be installed again. */
  needsReauth?: boolean;
}

export interface EnvStatus {
  scopes: EnvScopeStatus[];
  credentials: CredentialStatus[];
  /** Why the integrations could not be checked (invalid workspace.toml). */
  configError?: string;
  note: string;
}

const NOTE =
  "Checks workspace files only (shared .env, env_file, inline env tables); " +
  "variables exported only in the worker service environment are not seen. Values are never returned.";

function sorted(keys: Iterable<string>): string[] {
  return [...keys].sort();
}

function fileScope(
  scope: EnvScopeStatus["scope"],
  owner: string,
  path: string | undefined,
  workspaceDir: string,
): EnvScopeStatus[] {
  if (!path) return [];
  const file = describeEnvFile(path, workspaceDir);
  return [{ scope, owner, path: file.resolvedPath, exists: file.exists, keys: file.keys }];
}

function inlineScope(
  scope: EnvScopeStatus["scope"],
  owner: string,
  env: Record<string, string>,
): EnvScopeStatus[] {
  const keys = Object.keys(env);
  return keys.length > 0 ? [{ scope, owner, keys: sorted(keys) }] : [];
}

function collectScopes(config: WorkspaceConfig | null, workspaceDir: string): EnvScopeStatus[] {
  const shared = describeEnvFile(workspaceEnvPath(workspaceDir), workspaceDir);
  const scopes: EnvScopeStatus[] = [
    { scope: "shared_env", path: shared.resolvedPath, exists: shared.exists, keys: shared.keys },
  ];
  if (!config) return scopes;
  for (const repo of config.repos) {
    scopes.push(...fileScope("repo_env_file", repo.name, repo.envFile, workspaceDir));
    scopes.push(...inlineScope("repo_inline", repo.name, repo.env));
  }
  for (const team of config.teams) {
    scopes.push(...fileScope("team_env_file", team.name, team.envFile, workspaceDir));
    scopes.push(...inlineScope("team_inline", team.name, team.env));
  }
  for (const monitor of config.errorMonitors) {
    scopes.push(...fileScope("error_monitor_env_file", monitor.id, monitor.envFile, workspaceDir));
    scopes.push(...inlineScope("error_monitor_inline", monitor.id, monitor.env));
  }
  return scopes;
}

function credential(
  kind: CredentialStatus["kind"],
  subject: string,
  names: readonly string[],
  env: Record<string, string | undefined>,
  requires: CredentialStatus["requires"] = "all",
): CredentialStatus {
  const keys = names.map((name) => ({ name, set: Boolean(env[name]?.trim()) }));
  const satisfied = requires === "all" ? keys.every((key) => key.set) : keys.some((key) => key.set);
  return { kind, subject, requires, keys, satisfied };
}

/** A tracker's row; a stored Linear OAuth connection stands in for `LINEAR_API_KEY`. */
function trackerCredential(
  tracker: string,
  subject: string,
  env: Record<string, string | undefined>,
): CredentialStatus {
  const status = credential(
    "tracker",
    subject,
    TRACKER_CAPABILITIES[tracker]?.requiredEnv ?? [],
    env,
  );
  const unset = status.keys.filter((key) => !key.set).map((key) => key.name);
  return { ...status, satisfied: withoutOAuthSatisfiedKeys(tracker, unset, env).length === 0 };
}

function trackerCredentials(config: WorkspaceConfig, workspaceDir: string): CredentialStatus[] {
  if (config.teams.length > 0) {
    return config.teams.map((team) =>
      trackerCredential(
        team.tracker,
        `${team.tracker} (team ${team.name})`,
        teamTrackerEnv(team, workspaceDir),
      ),
    );
  }
  if (isAutomationsOnly(config)) return [];
  const tracker = config.defaults.tracker;
  return [
    trackerCredential(tracker, tracker, {
      ...parseEnvFile(workspaceEnvPath(workspaceDir)),
      DEVINTERN_WORKSPACE_DIR: workspaceDir,
    }),
  ];
}

/** The code host a repo pushes to, from its remote, and the keys that authenticate it. */
function codeHostKeys(repo: RepoConfig): { host: string; keys: string[] } | null {
  if (gitHubSlugFromRemote(repo.remote))
    return { host: "github", keys: ["GITHUB_TOKEN", "GITHUB_APP_ID"] };
  const remote = repo.remote.toLowerCase();
  if (remote.includes("gitlab"))
    return { host: "gitlab", keys: ["GITLAB_CODE_HOST_TOKEN", "GITLAB_TOKEN"] };
  if (remote.includes("bitbucket")) return { host: "bitbucket", keys: ["BITBUCKET_TOKEN"] };
  return null;
}

function codeHostCredentials(config: WorkspaceConfig, workspaceDir: string): CredentialStatus[] {
  return config.repos.flatMap((repo) => {
    const host = codeHostKeys(repo);
    if (!host) return [];
    const env = buildRepoCredentialEnv(repo, workspaceDir);
    const status = credential("code_host", `${host.host} repo ${repo.name}`, host.keys, env, "any");
    const connected =
      host.host === "github" &&
      hasGitHubCredential({
        ...env,
        DEVINTERN_WORKSPACE_DIR: workspaceDir,
        DEVINTERN_WORKSPACE_REPO: repo.name,
      });
    return [{ ...status, satisfied: status.satisfied || connected }];
  });
}

function errorMonitorCredentials(
  config: WorkspaceConfig,
  workspaceDir: string,
): CredentialStatus[] {
  return config.errorMonitors.flatMap((monitor) => {
    const repo = config.repos.find((candidate) => candidate.name === monitor.repo);
    const team = config.teams.find((candidate) => candidate.name === monitor.team);
    const fileEnv = monitor.envFile
      ? parseEnvFile(
          isAbsolute(monitor.envFile) ? monitor.envFile : join(workspaceDir, monitor.envFile),
        )
      : {};
    const env = {
      ...(repo
        ? buildRepoCredentialEnv(repo, workspaceDir)
        : parseEnvFile(workspaceEnvPath(workspaceDir))),
      ...(team ? buildTeamEnv(team, workspaceDir) : {}),
      ...fileEnv,
      ...monitor.env,
    };
    const status = credential(
      "error_monitor",
      `${monitor.provider} monitor ${monitor.id}`,
      [monitor.provider === "datadog" ? "DATADOG_ACCESS_TOKEN" : "SENTRY_AUTH_TOKEN"],
      env,
    );
    if (monitor.provider !== "sentry") return [status];
    // The Sentry integration stands in for the token.
    const auth = resolveSentryAuth(monitor, env, workspaceDir);
    if (auth?.kind !== "oauth") {
      return [{ ...status, ...(auth ? { credentialKind: auth.kind } : {}) }];
    }
    const needsReauth = auth.installation.needsReauth === true;
    return [{ ...status, satisfied: !needsReauth, credentialKind: auth.kind, needsReauth }];
  });
}

/**
 * Build the env status of a workspace.
 *
 * @param workspaceDir - Workspace home
 */
export function buildEnvStatus(workspaceDir: string): EnvStatus {
  let config: WorkspaceConfig | null = null;
  let configError: string | undefined;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch (error) {
    // Load errors can quote values; report only that the file is invalid.
    configError =
      error instanceof Error && error.message.startsWith("Cannot read")
        ? "workspace.toml is missing or unreadable."
        : "workspace.toml is invalid; run validate_workspace_config on it for details.";
  }
  const credentials = config
    ? [
        ...trackerCredentials(config, workspaceDir),
        ...codeHostCredentials(config, workspaceDir),
        ...errorMonitorCredentials(config, workspaceDir),
      ]
    : [];
  return {
    scopes: collectScopes(config, workspaceDir),
    credentials,
    ...(configError ? { configError } : {}),
    note: NOTE,
  };
}
