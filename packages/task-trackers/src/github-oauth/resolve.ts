/**
 * The one answer to "which GitHub token does this environment use?".
 * Precedence: an explicitly configured `GITHUB_TOKEN` (any env layer), then
 * the stored OAuth connection (team first, then workspace-wide), then nothing.
 *
 * Only `@getdevintern/code` calls this. The shared tracker config
 * (`parseTrackerConfigFromEnv`, used by devpm and pm-desktop) reads
 * `GITHUB_TOKEN` alone, so the worker's connection never replaces theirs.
 */

import { createHash } from "node:crypto";

import { readWorkspaceFile, resolveWorkspaceDir } from "@devintern/workspace";

import { loadGitHubOAuthCredential } from "./store.ts";
import type { GitHubCredentialScope, GitHubOAuthCredential } from "./store.ts";
import { getGitHubAccessToken, reportGitHubTokenRejected } from "./token.ts";
import type { GitHubTokenRefresh } from "./token.ts";

type EnvLike = Record<string, string | undefined>;

/**
 * `off` makes an environment ignore stored connections, for modes that keep
 * the PAT / GitHub App behavior (`devintern webhook serve`).
 */
export const GITHUB_OAUTH_ENV = "DEVINTERN_GITHUB_OAUTH";

/**
 * Digest of a `GITHUB_TOKEN` that DevIntern itself put into a subprocess
 * environment. Such a value is not user configuration: a nested `devintern`
 * resolves the stored connection again, so it can still refresh.
 */
const INJECTED_TOKEN_ENV = "DEVINTERN_GITHUB_INJECTED_TOKEN";

/** Team whose stored connection a run borrowing that team's credentials uses. */
export const GITHUB_CREDENTIAL_TEAM_ENV = "DEVINTERN_GITHUB_CREDENTIAL_TEAM";

/** How to obtain fresh OAuth tokens; the CLI passes a relay-backed refresh. */
export interface GitHubAuthOptions {
  refreshTokens?: GitHubTokenRefresh;
}

export type GitHubAuth =
  | { kind: "token"; token: string }
  | {
      kind: "oauth";
      scope: GitHubCredentialScope;
      credential: GitHubOAuthCredential;
      /** A valid access token, refreshed when less than `minValidityMs` is left. */
      getToken: (options?: { minValidityMs?: number }) => Promise<string>;
      /** Call when GitHub answers 401 to a token from `getToken`. */
      reportRejected: (token: string) => Promise<void>;
    };

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** `env.GITHUB_TOKEN` when the user configured it (not one DevIntern injected). */
export function explicitGitHubToken(env: EnvLike): string | undefined {
  const token = env.GITHUB_TOKEN;
  if (!token?.trim()) return undefined;
  return env[INJECTED_TOKEN_ENV] === digest(token) ? undefined : token;
}

/** The variables that hand a resolved OAuth token to a subprocess, in memory only. */
export function injectedGitHubTokenEnv(token: string): Record<string, string> {
  return { GITHUB_TOKEN: token, [INJECTED_TOKEN_ENV]: digest(token) };
}

/**
 * The repo's fixed team, else the only GitHub-tracker team: whose connection a
 * run without a team (a manual checkout run, or a repo run) uses.
 */
function impliedTeam(workspaceDir: string, repo: string | undefined): string | undefined {
  const teams = readWorkspaceFile(workspaceDir)?.teams ?? [];
  const fixed = teams.filter((team) => repo && team.repo === repo);
  const candidates = fixed.length > 0 ? fixed : teams.filter((team) => team.tracker === "github");
  return candidates.length === 1 ? candidates[0]?.name : undefined;
}

function storedConnection(
  scope: GitHubCredentialScope,
  options: GitHubAuthOptions,
): Extract<GitHubAuth, { kind: "oauth" }> | null {
  const credential = loadGitHubOAuthCredential(scope);
  if (!credential) return null;
  return {
    kind: "oauth",
    scope,
    credential,
    getToken: (request = {}) =>
      getGitHubAccessToken({
        ...scope,
        ...request,
        ...(options.refreshTokens ? { refreshTokens: options.refreshTokens } : {}),
      }),
    reportRejected: (token) => reportGitHubTokenRejected(scope, token),
  };
}

function resolveStoredConnection(
  env: EnvLike,
  options: GitHubAuthOptions,
): Extract<GitHubAuth, { kind: "oauth" }> | null {
  if (env[GITHUB_OAUTH_ENV] === "off") return null;
  const workspaceDir = env.DEVINTERN_WORKSPACE_DIR?.trim() || resolveWorkspaceDir();
  const team =
    env.DEVINTERN_WORKSPACE_TEAM?.trim() ||
    env[GITHUB_CREDENTIAL_TEAM_ENV]?.trim() ||
    impliedTeam(workspaceDir, env.DEVINTERN_WORKSPACE_REPO?.trim());
  const own = team ? storedConnection({ workspaceDir, team }, options) : null;
  return own ?? storedConnection({ workspaceDir }, options);
}

/**
 * Resolve the GitHub credential for an environment. The workspace, team and
 * repo come from `DEVINTERN_WORKSPACE_DIR`, `DEVINTERN_WORKSPACE_TEAM` (or
 * `DEVINTERN_GITHUB_CREDENTIAL_TEAM`) and `DEVINTERN_WORKSPACE_REPO`.
 *
 * A connection that needs re-authorization is still returned, so DevIntern
 * never silently switches to another identity.
 */
export function resolveGitHubAuth(
  env: EnvLike,
  options: GitHubAuthOptions = {},
): GitHubAuth | null {
  const explicit = explicitGitHubToken(env);
  if (explicit) return { kind: "token", token: explicit };
  let stored: GitHubAuth | null = null;
  try {
    stored = resolveStoredConnection(env, options);
  } catch {
    // An unusable team name or unreadable workspace means no connection.
  }
  if (stored) return stored;
  // An injected token without a reachable store is still the best there is.
  return env.GITHUB_TOKEN?.trim() ? { kind: "token", token: env.GITHUB_TOKEN } : null;
}
