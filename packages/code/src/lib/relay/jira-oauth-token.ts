/**
 * Jira OAuth token exchange and refresh through the relay. Atlassian 3LO needs
 * the app's client secret for the code exchange and for every refresh, so the
 * secret stays on the relay: it runs both and returns the token set without
 * storing it. The worker owns the tokens.
 */

import { JiraTokenError } from "@devintern/task-trackers";
import type { JiraOAuthCredential, JiraTokenRefresh, JiraTokenSet } from "@devintern/task-trackers";

import {
  authUnreachable,
  isUnsupportedAction,
  refreshRelayUrl,
  scopesOf,
  sessionAccessToken,
  withTimeout,
} from "./oauth-relay-common";
import { connectRequest } from "./state";
import type { RelayConnectDeps } from "./state";

/** A code exchange's relay identifier; the code itself stays with the relay. */
export interface PendingJiraTokenExchange {
  state: string;
  /** The relay that started the authorization and holds its code. */
  relayUrl: string;
  /** The pasted callback code, when `--complete` received it. */
  code?: string;
}

/** A token request the relay may refuse for good or only temporarily. */
async function tokenError(response: Response, action: "exchange" | "refresh"): Promise<never> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const code = typeof body?.error === "string" ? body.error : undefined;
  if (isUnsupportedAction(response.status, code)) {
    // Not a revoked grant: updating the relay (or an API token) is what fixes it.
    throw new JiraTokenError(
      503,
      "relay_too_old",
      "This relay cannot exchange or refresh Jira tokens yet. Update the relay, or use " +
        "JIRA_API_TOKEN instead.",
    );
  }
  const detail = code ? ` (${code})` : "";
  throw new JiraTokenError(response.status, code, `Jira token ${action} failed${detail}`);
}

/** Expiry as epoch milliseconds from an ISO string, a number, or `expiresIn` seconds. */
function expiryOf(data: Record<string, unknown>, now: () => number): number | null {
  const { expiresAt, expiresIn } = data;
  if (typeof expiresAt === "string" && Number.isFinite(Date.parse(expiresAt))) {
    return Date.parse(expiresAt);
  }
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) return expiresAt;
  return typeof expiresIn === "number" ? now() + expiresIn * 1000 : null;
}

/** Read the token fields both relay actions return. */
function tokenSetFrom(body: unknown, now: () => number): JiraTokenSet {
  const data = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const { accessToken, refreshToken } = data;
  const expiresAt = expiryOf(data, now);
  if (typeof accessToken !== "string" || typeof refreshToken !== "string" || expiresAt === null) {
    throw new JiraTokenError(
      502,
      "invalid_response",
      "The relay returned an incomplete Jira token response.",
    );
  }
  return { accessToken, refreshToken, expiresAt, scopes: scopesOf(data.scopes ?? data.scope) };
}

async function readTokenResponse(
  response: Response,
  now: () => number,
  action: "exchange" | "refresh",
): Promise<JiraTokenSet> {
  if (!response.ok) await tokenError(response, action);
  return tokenSetFrom(await response.json().catch(() => null), now);
}

/**
 * Trade the pending authorization's held code for tokens at the relay.
 *
 * The relay holds the code (from its callback page) and the client secret; the
 * CLI sends its state, plus the pasted code when `--complete` carried one.
 */
export async function exchangeJiraOAuthToken(
  pending: PendingJiraTokenExchange,
  deps: RelayConnectDeps & { accessToken: string; now?: () => number },
): Promise<JiraTokenSet> {
  const response = await connectRequest(
    deps.accessToken,
    {
      action: "jira-oauth-token",
      state: pending.state,
      ...(pending.code ? { code: pending.code } : {}),
    },
    { ...deps, relayUrl: pending.relayUrl, fetchImpl: withTimeout(deps.fetchImpl) },
  );
  return readTokenResponse(response, deps.now ?? Date.now, "exchange");
}

/** What a refresh needs beyond the stored credential. */
export interface RelayJiraRefreshOptions {
  /** Explicit DevIntern session token; defaults to the workspace's stored session. */
  accessToken?: string;
  /** Explicit relay URL; defaults to this workspace's pairing, then `WORKER_RELAY_URL`. */
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function refreshUnavailable(outageReason?: string): JiraTokenError {
  if (outageReason !== undefined) {
    return new JiraTokenError(...authUnreachable("Jira", outageReason));
  }
  return new JiraTokenError(
    503,
    "relay_unavailable",
    "Jira OAuth tokens are refreshed through the DevIntern relay. Run `devintern worker login` " +
      "and `devintern worker connect jira`, or use JIRA_API_TOKEN instead.",
  );
}

/**
 * A refresh implementation backed by the relay, for the worker and its task
 * subprocesses. Only `invalid_grant` marks the connection as needing a reconnect.
 */
export function createRelayJiraRefresh(options: RelayJiraRefreshOptions = {}): JiraTokenRefresh {
  return async (credential: JiraOAuthCredential, scope) => {
    const relayUrl = refreshRelayUrl(scope.workspaceDir, options.relayUrl);
    if (!relayUrl) throw refreshUnavailable();
    const accessToken =
      options.accessToken ?? (await sessionAccessToken(scope.workspaceDir, refreshUnavailable));
    const response = await connectRequest(
      accessToken,
      {
        action: "jira-oauth-refresh",
        refreshToken: credential.refreshToken,
        cloudId: credential.cloudId,
      },
      { relayUrl, fetchImpl: withTimeout(options.fetchImpl) },
    );
    return readTokenResponse(response, options.now ?? Date.now, "refresh");
  };
}
