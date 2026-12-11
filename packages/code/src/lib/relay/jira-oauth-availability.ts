/**
 * Whether the relay can sign in to Jira Cloud. A relay without `jiraOAuth` is
 * normal (not deployed, not configured, or older), so `connect jira` asks here
 * before offering OAuth and falls back to the API-token flow.
 */

import { createCapabilityProbe } from "./capability-probe";
import type { CapabilityOptions, CapabilitySupport } from "./capability-probe";
import { resolveRelayUrl } from "./state";

export const JIRA_OAUTH_UNAVAILABLE = "Jira sign-in isn't available on this relay yet";
/** `--json` error code for a connect that needs OAuth the relay does not have. */
export const JIRA_OAUTH_UNAVAILABLE_CODE = "jira_oauth_unavailable";
/** `--json` error code when the relay could not be asked; retrying may work. */
export const JIRA_OAUTH_UNKNOWN_CODE = "jira_oauth_unknown";

export type JiraOAuthSupport = CapabilitySupport;

const capability = createCapabilityProbe("jiraOAuth");

/** Ask the relay once per process whether it offers Jira OAuth. */
export function jiraOAuthSupport(
  relayUrl: string = resolveRelayUrl(),
  options: CapabilityOptions = {},
): Promise<JiraOAuthSupport> {
  return capability.support(relayUrl, options);
}

/** Whether to offer sign-in: `unknown` reads as no, for callers that change nothing on Jira. */
export async function jiraOAuthAvailability(
  relayUrl?: string,
  options?: CapabilityOptions,
): Promise<boolean> {
  return (await jiraOAuthSupport(relayUrl, options)) === "yes";
}

/** The relay refused to start an authorization: stop offering OAuth. */
export function markJiraOAuthUnavailable(relayUrl: string, support: "no" | "unknown"): void {
  capability.mark(relayUrl, support);
}

/** Forget cached answers (tests). */
export function resetJiraOAuthAvailability(): void {
  capability.reset();
}
