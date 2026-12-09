/** The `--json` documents of `connect jira`: pending approval, site choice, connected. */

import type { ConnectOutcome } from "../relay/connect";
import type { ConnectTargetJson } from "./worker-connect-json";

/** Describe a Jira OAuth step that needs a person, or a finished connection. */
export function describeJiraOutcome(
  outcomes: ConnectOutcome[],
  workspaceSuffix: string,
): ConnectTargetJson | undefined {
  for (const outcome of outcomes) {
    if (outcome.kind === "jira_pending") {
      const team = outcome.team ? ` --team ${outcome.team}` : "";
      return {
        target: "jira",
        result: outcome.actionRequired ? "action_required" : "pending",
        authorization: {
          state: "pending",
          authorizeUrl: outcome.authorizeUrl,
          expiresAt: new Date(outcome.expiresAt).toISOString(),
        },
        nextSteps: [
          {
            id: "jira_authorize",
            message:
              "A person opens the url, approves DevIntern in Atlassian, then confirms on the DevIntern page. " +
              "Comments and transitions appear as the account that approves it, so use a dedicated bot " +
              "account. Then run the command to finish",
            command: `devintern worker connect jira${team} --status --json${workspaceSuffix}`,
            url: outcome.authorizeUrl,
          },
        ],
      };
    }
    if (outcome.kind === "jira_site") {
      const team = outcome.team ? ` --team ${outcome.team}` : "";
      return {
        target: "jira",
        result: "action_required",
        code: "jira_site_required",
        error: "The Atlassian account authorized several Jira sites; choose one with --site.",
        nextSteps: outcome.sites.map((site) => ({
          id: "jira_site",
          message: `Connect ${site.name} (${site.url}); the approval is saved, so no new approval is needed`,
          command: `devintern worker connect jira${team} --status --site ${site.url} --json${workspaceSuffix}`,
        })),
      };
    }
  }
  if (outcomes.some((outcome) => outcome.kind === "disconnected")) {
    return { target: "jira", result: "disconnected" };
  }
  const connected = outcomes.find((outcome) => outcome.kind === "connected");
  if (connected?.kind !== "connected" || !connected.jira) return undefined;
  const { jira } = connected;
  return {
    target: "jira",
    result: "connected",
    ...(connected.relayUrl ? { relayUrl: connected.relayUrl } : {}),
    credential: { kind: jira.credentialKind },
    ...(jira.siteUrl
      ? { site: { url: jira.siteUrl, name: jira.siteName ?? jira.siteUrl, cloudId: jira.cloudId } }
      : {}),
    ...(jira.accountId
      ? { account: { id: jira.accountId, name: jira.accountName ?? jira.accountId } }
      : {}),
    ...(jira.webhook ? { webhook: jira.webhook } : {}),
  };
}
