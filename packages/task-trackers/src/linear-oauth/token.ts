/**
 * Linear's OAuth token endpoint (PKCE, no client secret) and the access token
 * accessor that refreshes a stored credential before it expires.
 */

import {
  loadLinearOAuthCredential,
  withLinearCredentialLock,
  writeLinearOAuthCredential,
} from "./store.ts";
import type { LinearCredentialScope, LinearOAuthCredential } from "./store.ts";

export const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";

/** Refresh once less than this much lifetime is left. */
const REFRESH_MARGIN_MS = 60 * 60 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 20_000;

/** A token response from Linear. */
export interface LinearTokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
}

/** Linear refused a token request. `code` is the OAuth `error` field. */
export class LinearTokenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(`Linear token request failed (HTTP ${status}${code ? `, ${code}` : ""})`);
    this.name = "LinearTokenError";
  }
}

/** The stored authorization no longer works; only connecting again helps. */
export class LinearReauthRequiredError extends Error {
  constructor(readonly team?: string) {
    super(
      "Linear authorization expired or was revoked. Run " +
        `\`devintern worker connect linear${team ? ` --team ${team}` : ""}\` to authorize again.`,
    );
    this.name = "LinearReauthRequiredError";
  }
}

/** POST a grant to Linear's token endpoint. Tokens never appear in errors. */
export async function requestLinearToken(
  params: Record<string, string>,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<LinearTokenSet> {
  const response = await (options.fetchImpl ?? fetch)(LINEAR_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    throw new LinearTokenError(
      response.status,
      typeof body?.error === "string" ? body.error : undefined,
    );
  }
  const { access_token, refresh_token, expires_in, scope } = body ?? {};
  if (
    typeof access_token !== "string" ||
    typeof refresh_token !== "string" ||
    typeof expires_in !== "number"
  ) {
    throw new Error("Linear returned an incomplete token response");
  }
  return {
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresAt: (options.now ?? Date.now)() + expires_in * 1000,
    scopes: Array.isArray(scope)
      ? scope.filter((entry): entry is string => typeof entry === "string")
      : typeof scope === "string"
        ? scope.split(/[\s,]+/).filter(Boolean)
        : [],
  };
}

export interface LinearAccessTokenOptions extends LinearCredentialScope {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function requireUsableCredential(options: LinearAccessTokenOptions): LinearOAuthCredential {
  const credential = loadLinearOAuthCredential(options);
  if (!credential || credential.needsReauth) throw new LinearReauthRequiredError(options.team);
  return credential;
}

/** Rotate the pair and persist it. Call only while holding the credential lock. */
async function refreshLocked(
  credential: LinearOAuthCredential,
  options: LinearAccessTokenOptions,
): Promise<string> {
  const now = options.now ?? Date.now;
  let tokens: LinearTokenSet;
  try {
    tokens = await requestLinearToken(
      {
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
        client_id: credential.clientId,
      },
      { fetchImpl: options.fetchImpl, now },
    );
  } catch (error) {
    if (error instanceof LinearTokenError && error.code === "invalid_grant") {
      writeLinearOAuthCredential({ ...credential, needsReauth: true }, options);
      throw new LinearReauthRequiredError(options.team);
    }
    // A transient failure inside the margin: the current token still works.
    if (credential.expiresAt > now()) return credential.accessToken;
    throw error;
  }
  // Persist before use: the old refresh token is spent once Linear answers.
  writeLinearOAuthCredential(
    {
      ...credential,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes.length > 0 ? tokens.scopes : credential.scopes,
    },
    options,
  );
  return tokens.accessToken;
}

/**
 * A valid access token for a stored connection, refreshing it when less than
 * an hour is left. Concurrent callers share one refresh.
 *
 * @throws {LinearReauthRequiredError} When there is no usable authorization
 */
export async function getLinearAccessToken(options: LinearAccessTokenOptions): Promise<string> {
  const now = options.now ?? Date.now;
  const fresh = (credential: LinearOAuthCredential) =>
    credential.expiresAt - now() >= REFRESH_MARGIN_MS;
  const current = requireUsableCredential(options);
  if (fresh(current)) return current.accessToken;
  return withLinearCredentialLock(options, async () => {
    // Re-read: another process may have refreshed while we waited.
    const latest = requireUsableCredential(options);
    return fresh(latest) ? latest.accessToken : refreshLocked(latest, options);
  });
}
