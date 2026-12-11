/**
 * Resolving a Jira credential for API use in the CLI. An OAuth connection
 * refreshes through the relay (which holds the client secret and stores no
 * tokens), so the worker and its task subprocesses never call Atlassian's token
 * endpoint themselves. `@devintern/task-trackers` stays policy-free so devpm
 * keeps its own API-token only configuration.
 */

import { resolveJiraAuth } from "@devintern/task-trackers";
import type { JiraAuth } from "@devintern/task-trackers";

import { createRelayJiraRefresh } from "../../relay/jira-oauth-token";
import type { RelayJiraRefreshOptions } from "../../relay/jira-oauth-token";

/**
 * Resolve the Jira credential a run should act with, refreshing through the
 * relay when an OAuth connection's token falls due.
 */
export function resolveJiraAuthForApi(
  env: Record<string, string | undefined>,
  options: RelayJiraRefreshOptions = {},
): JiraAuth | null {
  return resolveJiraAuth(env, { refreshTokens: createRelayJiraRefresh(options) });
}

/**
 * The Jira site URL for browse links: the stored connection's site, else
 * `JIRA_BASE_URL`. Never refreshes or calls the network.
 */
export function resolveJiraSiteUrl(env: Record<string, string | undefined>): string | undefined {
  const auth = resolveJiraAuth(env);
  return auth?.kind === "oauth" ? auth.credential.siteUrl : env.JIRA_BASE_URL;
}
