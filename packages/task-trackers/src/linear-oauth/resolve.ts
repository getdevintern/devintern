/**
 * Which Linear credential a DevIntern Code environment uses. An OAuth
 * connection wins over `LINEAR_API_KEY`.
 *
 * Only `@getdevintern/code` calls this. The shared tracker config
 * (`parseTrackerConfigFromEnv`, used by devpm and pm-desktop) reads
 * `LINEAR_API_KEY` alone, so the worker's connection never replaces their key.
 */

import { readWorkspaceFile, resolveWorkspaceDir } from "@devintern/workspace";
import type { WorkspaceTeam } from "@devintern/workspace";

import { loadLinearOAuthCredential } from "./store.ts";
import type { LinearCredentialScope, LinearOAuthCredential } from "./store.ts";
import { getLinearAccessToken } from "./token.ts";
import type { LinearTokenRefresh } from "./token.ts";

type EnvLike = Record<string, string | undefined>;

/** How to obtain fresh OAuth tokens; the CLI passes a relay-backed refresh. */
export interface LinearAuthOptions {
  refreshTokens?: LinearTokenRefresh;
}

/** How {@link LinearClient} authenticates. */
export type LinearClientAuth = { apiKey: string } | { getAccessToken: () => Promise<string> };

export type LinearAuth =
  | {
      kind: "oauth";
      scope: LinearCredentialScope;
      credential: LinearOAuthCredential;
      clientAuth: LinearClientAuth;
    }
  | { kind: "api-key"; clientAuth: LinearClientAuth };

function storedConnection(
  scope: LinearCredentialScope,
  options: LinearAuthOptions,
): Extract<LinearAuth, { kind: "oauth" }> | null {
  let credential: LinearOAuthCredential | null;
  try {
    credential = loadLinearOAuthCredential(scope);
  } catch {
    return null;
  }
  if (!credential) return null;
  return {
    kind: "oauth",
    scope,
    credential,
    clientAuth: {
      getAccessToken: () =>
        getLinearAccessToken({
          ...scope,
          ...(options.refreshTokens ? { refreshTokens: options.refreshTokens } : {}),
        }),
    },
  };
}

/** The workspace's Linear `[[teams]]` entries. */
function linearTeams(workspaceDir: string): WorkspaceTeam[] {
  return readWorkspaceFile(workspaceDir)?.teams.filter((team) => team.tracker === "linear") ?? [];
}

/**
 * The Linear team a run without a team belongs to (a manual checkout run, or a
 * repo run): the one fixed to its repo, else the only one.
 */
function impliedLinearTeam(teams: WorkspaceTeam[], repo: string | undefined): string | undefined {
  const fixed = teams.filter((team) => repo && team.repo === repo);
  const candidates = fixed.length > 0 ? fixed : teams;
  return candidates.length === 1 ? candidates[0]?.name : undefined;
}

/**
 * Resolve the Linear credential for an environment. The workspace and team
 * come from `DEVINTERN_WORKSPACE_DIR` / `DEVINTERN_WORKSPACE_TEAM`. A run
 * that only borrows a team's credentials names it in
 * `DEVINTERN_LINEAR_CREDENTIAL_TEAM`, which does not attribute the run to it.
 *
 * For a team: its own OAuth connection, else `LINEAR_API_KEY`, else the
 * workspace-wide connection. The workspace-wide one never replaces a key,
 * which may belong to a different Linear organization.
 *
 * Without a team: the connection of the {@link impliedLinearTeam}, else the
 * workspace-wide one, else `LINEAR_API_KEY`. When the workspace has Linear
 * teams, the key comes before the workspace-wide connection, as for a team.
 *
 * A connection that needs re-authorization still wins, so DevIntern never
 * silently switches to another identity.
 */
export function resolveLinearAuth(
  env: EnvLike,
  options: LinearAuthOptions = {},
): LinearAuth | null {
  const workspaceDir = env.DEVINTERN_WORKSPACE_DIR?.trim() || resolveWorkspaceDir();
  const team = env.DEVINTERN_WORKSPACE_TEAM?.trim() || env.DEVINTERN_LINEAR_CREDENTIAL_TEAM?.trim();
  const apiKey = env.LINEAR_API_KEY?.trim();
  const keyAuth: LinearAuth | null = apiKey ? { kind: "api-key", clientAuth: { apiKey } } : null;
  const stored = (scope: LinearCredentialScope) => storedConnection(scope, options);
  if (team) {
    return stored({ workspaceDir, team }) ?? keyAuth ?? stored({ workspaceDir });
  }
  const teams = linearTeams(workspaceDir);
  const implied = impliedLinearTeam(teams, env.DEVINTERN_WORKSPACE_REPO?.trim());
  const own = implied ? stored({ workspaceDir, team: implied }) : null;
  if (own) return own;
  if (teams.length > 0 && keyAuth) return keyAuth;
  return stored({ workspaceDir }) ?? keyAuth;
}

/**
 * Drop required variables that a stored OAuth connection makes unnecessary
 * (`LINEAR_API_KEY` for a connected Linear).
 */
export function withoutOAuthSatisfiedKeys(
  trackerId: string,
  keys: readonly string[],
  env: EnvLike,
): string[] {
  if (trackerId !== "linear" || !keys.includes("LINEAR_API_KEY")) return [...keys];
  return resolveLinearAuth(env)?.kind === "oauth"
    ? keys.filter((key) => key !== "LINEAR_API_KEY")
    : [...keys];
}
