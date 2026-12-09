/**
 * Flags-mode Jira: without an API token, Jira Cloud on a relay with sign-in is
 * connected after setup (the readiness checks leave a `jira_authorize` step),
 * so the token variables are not required up front.
 */

import { resolveJiraAuth } from "@devintern/task-trackers";

import { isJiraCloudSite } from "../relay/jira-fallback";
import { jiraOAuthAvailability } from "../relay/jira-oauth-availability";
import { resolveRelayUrl } from "../relay/state";
import { teamTrackerEnv } from "../workspace/env";
import type { WorkspaceConfig } from "../workspace/config";

type Env = Record<string, string | undefined>;

/** Variables an OAuth connection replaces. */
export const JIRA_TOKEN_VARIABLES = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"] as const;

/**
 * Whether Jira needs its API-token variables now: a token is being given, the
 * site is not Jira Cloud (Data Center), or sign-in is not available
 * (`--no-relay`, a relay without it) and no source has a connection yet.
 */
export async function jiraTokenRequired(
  tracker: string | undefined,
  args: { noRelay?: boolean },
  credentialEnv: Env,
  existing: WorkspaceConfig | undefined,
  workspaceDir: string,
): Promise<boolean> {
  if (tracker !== "jira") return false;
  if (credentialEnv.JIRA_API_TOKEN || credentialEnv.JIRA_EMAIL) return true;
  const site = credentialEnv.JIRA_BASE_URL?.trim();
  if (site && !isJiraCloudSite(site)) return true;
  const teams = existing?.teams.filter((team) => team.tracker === "jira") ?? [];
  const sources =
    teams.length > 0
      ? teams.map((team) => teamTrackerEnv(team, workspaceDir))
      : [
          {
            ...credentialEnv,
            DEVINTERN_WORKSPACE_DIR: workspaceDir,
            DEVINTERN_WORKSPACE_TEAM: undefined,
          },
        ];
  if (sources.every((env) => resolveJiraAuth(env))) return false;
  return !(await jiraOAuthAvailability(resolveRelayUrl(credentialEnv), {
    noRelay: args.noRelay,
  }));
}
