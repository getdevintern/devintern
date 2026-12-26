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
  authUnreachable,
  isUnsupportedAction,
  refreshRelayUrl,
  scopesOf,
  sessionAccessToken,
  withTimeout,
} from "./oauth-relay-common";
import { connectRequest, workerFields } from "./state";
import type { RelayConnectDeps, RelayRegistration } from "./state";

/** A code exchange's relay identifier; the code itself stays with the relay. */
export interface PendingLinearTokenExchange {
  state: string;
  codeVerifier: string;
  /** The relay that started the authorization and holds its code. */
  relayUrl: string;
  /** The pasted callback code, when the callback did not reach the relay. */
  code?: string;
  /** Team the relay binds the organization to when it registers during the exchange. */
  team?: string;
}

/**
 * What the relay did about registering the organization during the exchange.
 * Absent from the response of an older relay.
 */
export type LinearExchangeRegistration =
  | { status: "registered"; registrations: RelayRegistration[] }
  | { status: "refused"; error: string }
  | { status: "failed" };

/** What a code exchange returns. */
export interface LinearExchangeResult {
  tokens: LinearTokenSet;
  registration?: LinearExchangeRegistration;
}

/** Anything unrecognized reads as `failed`, so the caller registers separately. */
function registrationFrom(body: unknown): LinearExchangeRegistration | undefined {
  const value = (body as { registration?: unknown } | null)?.registration;
  if (value === undefined || value === null) return undefined;
  const { status, code, error, registrations } = value as Record<string, unknown>;
  if (status === "registered" && Array.isArray(registrations)) {
    return { status, registrations: registrations as RelayRegistration[] };
  }
  if (status === "refused" && code === "linear_org_owned_by_other_account") {
    return {
      status,
      error:
        typeof error === "string"
          ? error
          : "This Linear organization is connected to another DevIntern account. " +
            "Run again with --takeover to move it to this account",
    };
  }
  return { status: "failed" };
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

async function readRefreshResponse(response: Response, now: () => number): Promise<LinearTokenSet> {
  if (!response.ok) await tokenError(response, "refresh");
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
): Promise<LinearExchangeResult> {
  const response = await connectRequest(
    deps.accessToken,
    {
      action: "linear-oauth-token",
      state: pending.state,
      codeVerifier: pending.codeVerifier,
      ...(pending.code ? { code: pending.code } : {}),
      ...(pending.team ? { team: pending.team } : {}),
      ...workerFields(deps),
    },
    {
      ...deps,
      relayUrl: pending.relayUrl,
      fetchImpl: withTimeout(deps.fetchImpl),
    },
  );
  if (!response.ok) await tokenError(response, "exchange");
  const body: unknown = await response.json().catch(() => null);
  const registration = registrationFrom(body);
  return {
    tokens: tokenSetFrom(body, deps.now ?? Date.now),
    ...(registration ? { registration } : {}),
  };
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

function refreshUnavailable(outageReason?: string): LinearTokenError {
  if (outageReason !== undefined) {
    return new LinearTokenError(...authUnreachable("Linear", outageReason));
  }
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
    return readRefreshResponse(response, options.now ?? Date.now);
  };
}
