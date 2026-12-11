/**
 * Which Jira credential a DevIntern Code environment uses. Precedence: team
 * OAuth connection, team `JIRA_<TEAM>_*` token, workspace OAuth connection,
 * `JIRA_*` token.
 *
 * Only `@getdevintern/code` calls this. The shared tracker config
 * (`parseTrackerConfigFromEnv`, used by devpm and pm-desktop) reads the Jira
 * API token alone, so the worker's connection never replaces their credentials.
 */

import { readWorkspaceFile, resolveWorkspaceDir } from "@devintern/workspace";
import type { WorkspaceTeam } from "@devintern/workspace";

import { loadJiraOAuthCredential } from "./store.ts";
import type { JiraCredentialScope, JiraOAuthCredential } from "./store.ts";
import { getJiraAccessToken } from "./token.ts";
import type { JiraTokenRefresh } from "./token.ts";

type EnvLike = Record<string, string | undefined>;

/** How to obtain fresh OAuth tokens; the CLI passes a relay-backed refresh. */
export interface JiraAuthOptions {
  refreshTokens?: JiraTokenRefresh;
}

/** How {@link JiraClient} authenticates: an API token, or an OAuth bearer token. */
export type JiraClientAuth =
  | { baseUrl: string; email: string; apiToken: string }
  | { getAccessToken: () => Promise<string>; cloudId: string; siteUrl: string };

export type JiraAuth =
  | {
      kind: "oauth";
      scope: JiraCredentialScope;
      credential: JiraOAuthCredential;
      clientAuth: Extract<JiraClientAuth, { getAccessToken: unknown }>;
    }
  | { kind: "api-token"; clientAuth: Extract<JiraClientAuth, { apiToken: unknown }> };

function storedConnection(
  scope: JiraCredentialScope,
  options: JiraAuthOptions,
): Extract<JiraAuth, { kind: "oauth" }> | null {
  let credential: JiraOAuthCredential | null;
  try {
    credential = loadJiraOAuthCredential(scope);
  } catch {
    return null;
  }
  if (!credential) return null;
  return {
    kind: "oauth",
    scope,
    credential,
    clientAuth: {
      cloudId: credential.cloudId,
      siteUrl: credential.siteUrl,
      getAccessToken: () =>
        getJiraAccessToken({
          ...scope,
          ...(options.refreshTokens ? { refreshTokens: options.refreshTokens } : {}),
        }),
    },
  };
}

/** The workspace's Jira `[[teams]]` entries. */
function jiraTeams(workspaceDir: string): WorkspaceTeam[] {
  return readWorkspaceFile(workspaceDir)?.teams.filter((team) => team.tracker === "jira") ?? [];
}

/**
 * The Jira team a run without a team belongs to (a manual checkout run, or a
 * repo run): the one fixed to its repo, else the only one.
 */
function impliedJiraTeam(teams: WorkspaceTeam[], repo: string | undefined): string | undefined {
  const fixed = teams.filter((team) => repo && team.repo === repo);
  const candidates = fixed.length > 0 ? fixed : teams;
  return candidates.length === 1 ? candidates[0]?.name : undefined;
}

function tokenAuth(env: EnvLike): JiraAuth | null {
  const baseUrl = env.JIRA_BASE_URL?.trim();
  const email = env.JIRA_EMAIL?.trim();
  const apiToken = env.JIRA_API_TOKEN?.trim();
  if (!baseUrl || !email || !apiToken) return null;
  return { kind: "api-token", clientAuth: { baseUrl, email, apiToken } };
}

/**
 * Resolve the Jira credential for an environment. The workspace and team come
 * from `DEVINTERN_WORKSPACE_DIR` / `DEVINTERN_WORKSPACE_TEAM`. A run that only
 * borrows a team's credentials names it in `DEVINTERN_JIRA_CREDENTIAL_TEAM`,
 * which does not attribute the run to it.
 *
 * For a team: its own OAuth connection, else the token (`JIRA_<TEAM>_*`
 * projected onto `JIRA_*`), else the workspace-wide connection. The
 * workspace-wide one never replaces a token, which may belong to a different
 * Jira site.
 *
 * Without a team: the connection of the {@link impliedJiraTeam}, else the
 * workspace-wide one, else the token. When the workspace has Jira teams, the
 * token comes before the workspace-wide connection, as for a team.
 *
 * A connection that needs re-authorization still wins, so DevIntern never
 * silently switches to another identity.
 */
export function resolveJiraAuth(env: EnvLike, options: JiraAuthOptions = {}): JiraAuth | null {
  const workspaceDir = env.DEVINTERN_WORKSPACE_DIR?.trim() || resolveWorkspaceDir();
  const team = env.DEVINTERN_WORKSPACE_TEAM?.trim() || env.DEVINTERN_JIRA_CREDENTIAL_TEAM?.trim();
  const token = tokenAuth(env);
  const stored = (scope: JiraCredentialScope) => storedConnection(scope, options);
  if (team) {
    return stored({ workspaceDir, team }) ?? token ?? stored({ workspaceDir });
  }
  const teams = jiraTeams(workspaceDir);
  const implied = impliedJiraTeam(teams, env.DEVINTERN_WORKSPACE_REPO?.trim());
  const own = implied ? stored({ workspaceDir, team: implied }) : null;
  if (own) return own;
  if (teams.length > 0 && token) return token;
  return stored({ workspaceDir }) ?? token;
}
