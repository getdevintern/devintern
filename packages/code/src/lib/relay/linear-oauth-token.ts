/**
 * Linear OAuth token exchange and refresh through the relay. Linear requires
 * the OAuth app's client secret for the app actor DevIntern uses, so the secret
 * stays on the relay: it runs the code exchange and the refresh and returns the
 * tokens without storing them. The CLI still generates and holds the PKCE
 * verifier.
 */

import { createDefaultSupabaseAuthConfig, requireAuthenticatedUser } from "@devintern/auth";
import { LinearTokenError } from "@devintern/task-trackers";
import type {
  LinearOAuthCredential,
  LinearTokenRefresh,
  LinearTokenSet,
} from "@devintern/task-trackers";

import { authSessionPath, connectRequest, loadRelayState } from "./state";
import type { RelayConnectDeps } from "./state";

const TOKEN_REQUEST_TIMEOUT_MS = 20_000;

/** A code exchange's relay identifier; the code itself stays with the relay. */
export interface PendingLinearTokenExchange {
  state: string;
  codeVerifier: string;
  /** The relay that started the authorization and holds its code. */
  relayUrl: string;
  /** The pasted callback code, when the callback did not reach the relay. */
  code?: string;
}

/**
 * An older relay rejects the token actions with `unsupported action` instead
 * of running them. That is not a spent authorization: updating the relay (or
 * using an API key) is what fixes it, so it must read as transient.
 */
function isUnsupportedAction(status: number, code: string | undefined): boolean {
  return (
    (status === 400 || status === 404) &&
    typeof code === "string" &&
    code.includes("unsupported action")
  );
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

function withTimeout(fetchImpl?: typeof fetch): typeof fetch {
  const base = fetchImpl ?? fetch;
  return ((input, init) =>
    base(
      input,
      init?.signal ? init : { ...init, signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS) },
    )) as typeof fetch;
}

function scopesOf(scope: unknown): string[] {
  if (Array.isArray(scope)) {
    return scope.filter((entry): entry is string => typeof entry === "string");
  }
  return typeof scope === "string" ? scope.split(/[\s,]+/).filter(Boolean) : [];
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

/** The relay a Linear refresh can reach: a pairing, or an explicitly configured relay. */
function refreshRelayUrl(workspaceDir: string, explicit?: string): string | undefined {
  const url =
    explicit ?? loadRelayState(workspaceDir)?.relayUrl ?? process.env.WORKER_RELAY_URL?.trim();
  return url ? url.replace(/\/+$/, "") : undefined;
}

/** The workspace's DevIntern session, or the transient "use the relay" failure. */
async function sessionAccessToken(workspaceDir: string): Promise<string> {
  try {
    const user = await requireAuthenticatedUser(
      createDefaultSupabaseAuthConfig(authSessionPath(workspaceDir)),
      "devintern worker login",
    );
    return user.accessToken;
  } catch {
    throw refreshUnavailable();
  }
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
    const accessToken = options.accessToken ?? (await sessionAccessToken(scope.workspaceDir));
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
