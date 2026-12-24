/**
 * Which form of `connect jira` runs: OAuth through the relay, or today's
 * ingest-URL flow with an API token. OAuth is the default for Jira Cloud on a
 * relay that offers it; everything else falls back with a message.
 */

import { loadJiraOAuthCredential } from "@devintern/task-trackers";

import type { ConnectOutcome } from "./connect-worker";
import { jiraConnectCommand } from "./jira-oauth";
import {
  JIRA_OAUTH_UNAVAILABLE,
  JIRA_OAUTH_UNAVAILABLE_CODE,
  JIRA_OAUTH_UNKNOWN_CODE,
  jiraOAuthSupport,
} from "./jira-oauth-availability";

/** What a plan needs from the connect dependencies. */
export interface JiraPlanDeps {
  workingDir: string;
  team?: string;
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  workspaceFlag?: string;
  takeover?: boolean;
  jiraApiToken?: boolean;
  jiraStatus?: boolean;
  jiraComplete?: string;
  jiraDisconnect?: boolean;
  onOutcome?: (outcome: ConnectOutcome) => void;
}

/** Jira Cloud sites are `<name>.atlassian.net`; Data Center and Server are not. */
export function isJiraCloudSite(url: string): boolean {
  const host = URL.canParse(url) ? new URL(url).hostname : url.replace(/^https?:\/\//, "");
  return host.toLowerCase().endsWith(".atlassian.net");
}

function fallBackToApiToken(notice: string, deps: JiraPlanDeps): "api-token" {
  console.log(`ℹ️  ${notice}`);
  deps.onOutcome?.({ kind: "jira_api_token_fallback", target: "jira", notice });
  return "api-token";
}

/** How `connect jira` runs. */
export type JiraPlan = "oauth" | "api-token" | "disconnect" | "failed";

/**
 * Decide how this connect runs. `--status`, `--complete` and `--disconnect`
 * continue or end an OAuth connection and never fall back; `--api-token` asks
 * for the ingest-URL flow.
 *
 * @returns Undefined for other targets; `failed` after reporting why OAuth could
 *          not be offered or ruled out
 */
export async function planJiraConnect(
  target: string,
  env: Record<string, string | undefined>,
  deps: JiraPlanDeps,
): Promise<JiraPlan | undefined> {
  if (target !== "jira") return undefined;
  if (deps.jiraDisconnect) return "disconnect";
  if (deps.jiraApiToken) return "api-token";
  if (deps.jiraStatus || deps.jiraComplete !== undefined) return "oauth";
  const site = env.JIRA_BASE_URL?.trim();
  if (site && !isJiraCloudSite(site)) {
    return fallBackToApiToken(
      `${site} is not a Jira Cloud site (*.atlassian.net); Jira Data Center and Server are not supported. Continuing with the API-token flow.`,
      deps,
    );
  }
  const support = await jiraOAuthSupport(deps.relayUrl, { fetchImpl: deps.fetchImpl });
  if (support === "yes") return "oauth";
  const saved = loadJiraOAuthCredential({ workspaceDir: deps.workingDir, team: deps.team });
  const command = `${jiraConnectCommand(deps)} --api-token${deps.takeover ? " --takeover" : ""}`;
  if (support === "no" && !saved) {
    return fallBackToApiToken(`${JIRA_OAUTH_UNAVAILABLE}; using the API-token flow instead.`, deps);
  }
  // An ingest-URL webhook next to a saved OAuth connection would deliver events twice, and an
  // unanswered probe does not prove the relay lacks OAuth.
  const problem =
    support === "unknown"
      ? "Could not check whether this relay offers Jira sign-in"
      : JIRA_OAUTH_UNAVAILABLE;
  const kept = saved
    ? " A Jira OAuth connection is already saved, so no API-token webhook was set up."
    : "";
  const error = `${problem}.${kept} Try again later, or run \`${command}\`.`;
  console.error(`❌ ${error}`);
  deps.onOutcome?.({
    kind: "failed",
    target: "jira",
    error,
    code: support === "unknown" ? JIRA_OAUTH_UNKNOWN_CODE : JIRA_OAUTH_UNAVAILABLE_CODE,
  });
  return "failed";
}

/** The relay refused to start an authorization after the probe said yes: fall back. */
export function jiraApiTokenNotice(deps: JiraPlanDeps): void {
  fallBackToApiToken(`${JIRA_OAUTH_UNAVAILABLE}; using the API-token flow instead.`, deps);
}
