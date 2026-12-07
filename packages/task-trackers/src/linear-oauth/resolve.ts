/**
 * Which Linear credential an environment uses. An OAuth connection wins over
 * `LINEAR_API_KEY`.
 */

import { resolveWorkspaceDir } from "@devintern/workspace";

import { loadLinearOAuthCredential } from "./store.ts";
import type { LinearCredentialScope, LinearOAuthCredential } from "./store.ts";
import { getLinearAccessToken } from "./token.ts";

type EnvLike = Record<string, string | undefined>;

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
    clientAuth: { getAccessToken: () => getLinearAccessToken(scope) },
  };
}

/**
 * Resolve the Linear credential for an environment. The workspace and team
 * come from `DEVINTERN_WORKSPACE_DIR` / `DEVINTERN_WORKSPACE_TEAM`.
 *
 * For a team: its own OAuth connection, else `LINEAR_API_KEY`, else the
 * workspace-wide connection. The workspace-wide one never replaces a key,
 * which may belong to a different Linear organization.
 *
 * A connection that needs re-authorization still wins, so DevIntern never
 * silently switches to another identity.
 */
export function resolveLinearAuth(env: EnvLike): LinearAuth | null {
  const workspaceDir = env.DEVINTERN_WORKSPACE_DIR?.trim() || resolveWorkspaceDir();
  const team = env.DEVINTERN_WORKSPACE_TEAM?.trim();
  const apiKey = env.LINEAR_API_KEY?.trim();
  const keyAuth: LinearAuth | null = apiKey ? { kind: "api-key", clientAuth: { apiKey } } : null;
  if (team) {
    return (
      storedConnection({ workspaceDir, team }) ?? keyAuth ?? storedConnection({ workspaceDir })
    );
  }
  return storedConnection({ workspaceDir }) ?? keyAuth;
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
