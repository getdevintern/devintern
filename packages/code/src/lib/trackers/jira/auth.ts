/**
 * Resolving a Jira credential for API use in the CLI. An OAuth connection
 * refreshes through an injected {@link JiraTokenRefresh} (the relay holds the
 * client secret); until one is supplied, a refresh that falls due reports that
 * the relay is needed. `@devintern/task-trackers` stays policy-free so devpm
 * keeps its own API-token only configuration.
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
