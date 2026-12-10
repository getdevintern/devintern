/** What the doctors say about the Jira credential a source uses. */

import { JiraTokenError, resolveJiraAuth } from "@devintern/task-trackers";
import type { JiraAuth } from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import { workspaceConfigPath } from "../workspace/paths";
import type { PolledSource } from "./polled-sources";
import type { ReadinessCheck } from "./readiness";

const ROW = { id: "credentials", label: "Tracker credentials" } as const;

/** `API token`, or the OAuth site, account and access token expiry. */
export function describeJiraAuth(auth: JiraAuth): string {
  if (auth.kind === "api-token") return "API token";
  const { siteName, siteUrl, accountName, expiresAt, needsReauth } = auth.credential;
  const who = `site ${siteName} (${siteUrl}), account ${accountName}`;
  const expiry = new Date(expiresAt).toISOString();
  return needsReauth
    ? `OAuth, ${who}, needs re-authorization (access token expiry ${expiry})`
    : `OAuth, ${who}, access token expires ${expiry}`;
}

/**
 * The `jira_authorize` step for a connection that stopped working.
 *
 * @param flags - ` --team …` / ` --workspace …` for the command
 */
export function jiraReauthorizeStep(flags = "") {
  return {
    id: "jira_authorize",
    message:
      "Authorize Jira again. The command prints a url to approve (comments and transitions appear as " +
      "the approving account, so use a bot account) and the command to finish",
    command: `devintern worker connect jira --no-wait --json${flags}`,
  };
}

/** Whether a probe error means the token refresh could not reach the relay at all. */
function isRelayLoginFailure(error: unknown): boolean {
  return (
    error instanceof JiraTokenError && (error.code === "relay_unavailable" || error.status === 401)
  );
}

/** Whether the source's Jira connection is stored and flagged as revoked. */
export function jiraNeedsReauth(source: PolledSource): boolean {
  const auth = source.tracker === "jira" ? resolveJiraAuth(source.env) : null;
  return auth?.kind === "oauth" && Boolean(auth.credential.needsReauth);
}

/**
 * The "Tracker credentials" row for a source that uses a stored Jira OAuth
 * connection, after its probe ran.
 *
 * @returns Null for a source without one (the API-token checks apply)
 */
export function jiraOAuthRow(
  source: PolledSource,
  workspaceDir: string,
  probe: { error?: unknown },
): { check: ReadinessCheck; ok: boolean } | null {
  // Re-read: the probe may have refreshed the token or found it revoked.
  const auth = source.tracker === "jira" ? resolveJiraAuth(source.env) : null;
  if (auth?.kind !== "oauth") return null;
  const label = `${source.name}: ${describeJiraAuth(auth)}`;
  const team = source.team ? ` --team ${source.team.name}` : "";
  const flags = `${team}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
  if (auth.credential.needsReauth) {
    return {
      ok: false,
      check: {
        ...ROW,
        status: "fail",
        detail: label,
        hint: `Run \`devintern worker connect jira${team}\` to authorize again`,
        nextStep: jiraReauthorizeStep(flags),
      },
    };
  }
  if (probe.error !== undefined) {
    const detail = `${label}: ${probe.error instanceof Error ? probe.error.message : String(probe.error)}`;
    const command = `devintern worker doctor${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
    if (isRelayLoginFailure(probe.error)) {
      return {
        ok: false,
        check: {
          ...ROW,
          status: "fail",
          detail,
          hint:
            "Sign in with `devintern worker login` and check the relay pairing " +
            `(\`devintern worker connect\`), then run \`${command}\` again`,
          nextStep: {
            id: "jira-relay-login",
            message:
              `${source.name}: the Jira token refresh needs a DevIntern sign-in and a relay ` +
              "connection. Run `devintern worker login`, then run the check again",
            command,
          },
        },
      };
    }
    return {
      ok: false,
      check: {
        ...ROW,
        status: "fail",
        detail,
        hint: `Check that Jira is reachable, then run \`${command}\` again`,
        nextStep: {
          id: "retry-credentials",
          message: `${source.name}: the Jira credential check did not finish. Run it again later`,
          command,
        },
      },
    };
  }
  return { ok: true, check: { ...ROW, status: "ok", detail: label } };
}

/** Cheap authenticated call through a stored connection; it may refresh the token. */
export async function probeJiraOAuth(auth: Extract<JiraAuth, { kind: "oauth" }>): Promise<void> {
  const { JiraClient } = await import("@devintern/task-trackers");
  await new JiraClient(auth.clientAuth).verifyCredentials();
}
