/** What the doctors say about the Jira credential a source uses. */

import { JiraTokenError, resolveJiraAuth } from "@devintern/task-trackers";
import type { JiraAuth, JiraOAuthCredential } from "@devintern/task-trackers";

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

/** Webhooks that expire in under this are called out; the worker refreshes them from 10 days. */
const WEBHOOK_WARN_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * What the doctor says about the connection's dynamic webhook: its expiry,
 * and a warning when the last registration or refresh failed or it is about
 * to lapse. Without a webhook the worker polls, which is not a problem.
 */
export function describeJiraWebhook(
  credential: JiraOAuthCredential,
  now = Date.now(),
): { detail: string; warning?: string } {
  const { webhook, webhookError } = credential;
  if (!webhook) {
    return webhookError
      ? {
          detail: "no webhook (polling)",
          warning: `Jira webhook not registered: ${webhookError.message}`,
        }
      : { detail: "no webhook (polling)" };
  }
  const expiry = new Date(webhook.expiresAt).toISOString();
  if (webhook.expiresAt <= now) {
    return {
      detail: `webhook expired ${expiry}`,
      warning: `Jira webhook expired ${expiry}; polling only${webhookError ? ` (${webhookError.message})` : ""}`,
    };
  }
  if (webhookError) {
    return {
      detail: `webhook expires ${expiry}`,
      warning: `Jira webhook refresh failed, polling continues: ${webhookError.message}`,
    };
  }
  return webhook.expiresAt - now < WEBHOOK_WARN_MS
    ? {
        detail: `webhook expires ${expiry}`,
        warning: `Jira webhook expires ${expiry} and was not refreshed; is the worker running?`,
      }
    : { detail: `webhook expires ${expiry}` };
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

/**
 * The `jira_authorize` step for a workspace that has no Jira credential yet.
 *
 * @param flags - ` --team …` / ` --workspace …` for the command
 */
export function jiraConnectStep(flags = "") {
  return {
    ...jiraReauthorizeStep(flags),
    message:
      "Connect Jira (needs the DevIntern sign-in; comments and transitions appear as the approving " +
      "account, so use a bot account). The command prints a url to approve and the command to " +
      "finish. Or set JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN instead",
  };
}

/**
 * The row for Jira with neither an OAuth connection nor an API token: nothing
 * is broken, a person still has to connect it.
 */
export function jiraNotConnected(source: PolledSource, workspaceDir: string): ReadinessCheck {
  const team = source.team ? ` --team ${source.team.name}` : "";
  const flags = `${team}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
  return {
    ...ROW,
    status: "action",
    detail: `${source.name}: Jira is not connected yet`,
    hint:
      `Run \`devintern worker connect jira${flags}\` (approve with an Atlassian account, ideally a bot), ` +
      `or set JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN in ${source.credentialLocation}`,
    nextStep: jiraConnectStep(flags),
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
  const webhook = describeJiraWebhook(auth.credential);
  return {
    ok: true,
    check: {
      ...ROW,
      status: webhook.warning ? "warn" : "ok",
      detail: `${label}, ${webhook.detail}`,
      ...(webhook.warning
        ? {
            hint: `${webhook.warning}. Run \`devintern worker connect jira${team}\` to register it again`,
          }
        : {}),
    },
  };
}

/** Cheap authenticated call through a stored connection; it may refresh the token. */
export async function probeJiraOAuth(auth: Extract<JiraAuth, { kind: "oauth" }>): Promise<void> {
  const { JiraClient } = await import("@devintern/task-trackers");
  await new JiraClient(auth.clientAuth).verifyCredentials();
}
