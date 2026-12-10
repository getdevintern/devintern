/**
 * Resolving a Jira credential for API use in the CLI. An OAuth connection
 * refreshes through an injected {@link JiraTokenRefresh} (the relay holds the
 * client secret); until one is supplied, a refresh that falls due reports that
 * the relay is needed. `@devintern/task-trackers` stays policy-free so devpm
 * keeps its own API-token only configuration.
 *
 * No `refreshTokens` is passed yet, deliberately: nothing in the CLI writes a
 * Jira OAuth credential (`worker connect jira` does not exist), so no run can
 * reach the refresh path today. The relay-backed refresh must land together
 * with the first writer of `jira.json`, before an OAuth credential can outrank
 * `JIRA_API_TOKEN` in a real workspace.
 */

import { resolveJiraAuth } from "@devintern/task-trackers";
import type { JiraAuth, JiraAuthOptions } from "@devintern/task-trackers";

/** Resolve the Jira credential a run should act with. */
export function resolveJiraAuthForApi(
  env: Record<string, string | undefined>,
  options: JiraAuthOptions = {},
): JiraAuth | null {
  return resolveJiraAuth(env, options);
}
