/**
 * Linear OAuth token exchange and refresh through the relay. Linear requires
 * the OAuth app's client secret for the app actor DevIntern uses, so the secret
 * stays on the relay: it runs the code exchange and the refresh and returns the
 * tokens without storing them. The CLI still generates and holds the PKCE
 * verifier.
 */

import { LinearTokenError } from "@devintern/task-trackers";
import type {
  LinearOAuthCredential,
  LinearTokenRefresh,
  LinearTokenSet,
} from "@devintern/task-trackers";

import {
  isUnsupportedAction,
  refreshRelayUrl,
  scopesOf,
  sessionAccessToken,
  withTimeout,
} from "./oauth-relay-common";
import { connectRequest } from "./state";
import type { RelayConnectDeps } from "./state";

/** A code exchange's relay identifier; the code itself stays with the relay. */
export interface PendingLinearTokenExchange {
  state: string;
  codeVerifier: string;
  /** The relay that started the authorization and holds its code. */
  relayUrl: string;
  /** The pasted callback code, when the callback did not reach the relay. */
  code?: string;
}

/** A token request the relay may refuse for good or only temporarily. */
async function tokenError(response: Response, action: "exchange" | "refresh"): Promise<never> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const code = typeof body?.error === "string" ? body.error : undefined;
  if (isUnsupportedAction(response.status, code)) {
    throw new LinearTokenError(
      503,
      "relay_too_old",
      "This relay cannot exchange or refresh Linear tokens yet. Update the relay, or use " +
        "LINEAR_API_KEY instead.",
    );
  }
  const detail = code ? ` (${code})` : "";
  throw new LinearTokenError(response.status, code, `Linear token ${action} failed${detail}`);
}

/** Read the token fields both relay actions return. */
function tokenSetFrom(body: unknown, now: () => number): LinearTokenSet {
  const data = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const { accessToken, refreshToken, expiresIn, scope } = data;
  if (
    typeof accessToken !== "string" ||
    typeof refreshToken !== "string" ||
    typeof expiresIn !== "number"
  ) {
    throw new LinearTokenError(
      502,
      "invalid_response",
      "The relay returned an incomplete Linear token response.",
    );
  }
  return {
    accessToken,
    refreshToken,
    expiresAt: now() + expiresIn * 1000,
    scopes: scopesOf(scope),
  };
}

async function readTokenResponse(
  response: Response,
  now: () => number,
  action: "exchange" | "refresh",
): Promise<LinearTokenSet> {
  if (!response.ok) await tokenError(response, action);
  return tokenSetFrom(await response.json().catch(() => null), now);
}

/**
 * Trade the pending authorization's code for tokens at the relay.
 *
 * The relay holds both the code (from the callback or `linear-oauth-poll`) and
 * the client secret; the CLI sends its state and verifier, plus the pasted code
 * when `--complete` received it and the callback never reached the relay.
 */
export async function exchangeLinearOAuthToken(
  pending: PendingLinearTokenExchange,
  deps: RelayConnectDeps & { accessToken: string; now?: () => number },
): Promise<LinearTokenSet> {
  const response = await connectRequest(
    deps.accessToken,
    {
      action: "linear-oauth-token",
      state: pending.state,
      codeVerifier: pending.codeVerifier,
      ...(pending.code ? { code: pending.code } : {}),
    },
    {
      ...deps,
      relayUrl: pending.relayUrl,
      fetchImpl: withTimeout(deps.fetchImpl),
    },
  );
  return readTokenResponse(response, deps.now ?? Date.now, "exchange");
}

/** What a refresh needs beyond the stored credential. */
export interface RelayLinearRefreshOptions {
  /** Explicit DevIntern session token; defaults to the workspace's stored session. */
  accessToken?: string;
  /** Explicit relay URL; defaults to this workspace's pairing, then `WORKER_RELAY_URL`. */
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function refreshUnavailable(): LinearTokenError {
  return new LinearTokenError(
    503,
    "relay_unavailable",
    "Linear OAuth tokens are refreshed through the DevIntern relay. Run `devintern worker login` " +
      "and `devintern worker connect linear`, or use LINEAR_API_KEY instead.",
  );
}

/**
 * A refresh implementation backed by the relay, for API use in the worker,
 * task runs, and the agent-session API.
 */
export function createRelayLinearRefresh(
  options: RelayLinearRefreshOptions = {},
): LinearTokenRefresh {
  return async (credential: LinearOAuthCredential, scope) => {
    const relayUrl = refreshRelayUrl(scope.workspaceDir, options.relayUrl);
    if (!relayUrl) throw refreshUnavailable();
    const accessToken =
      options.accessToken ?? (await sessionAccessToken(scope.workspaceDir, refreshUnavailable));
    const response = await connectRequest(
      accessToken,
      {
        action: "linear-oauth-refresh",
        refreshToken: credential.refreshToken,
        organizationId: credential.organizationId,
      },
      { relayUrl, fetchImpl: withTimeout(options.fetchImpl) },
    );
    return readTokenResponse(response, options.now ?? Date.now, "refresh");
  };
}
