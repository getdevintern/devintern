/**
 * The stored Linear OAuth credential and the access token accessor that
 * refreshes it before it expires. Linear needs the OAuth app's client secret
 * for the app actor DevIntern uses, so the CLI never refreshes directly: the
 * caller injects a relay-backed refresh.
 */

import {
  loadLinearOAuthCredential,
  withLinearCredentialLock,
  writeLinearOAuthCredential,
} from "./store.ts";
import type { LinearCredentialScope, LinearOAuthCredential } from "./store.ts";

/** Refresh once less than this much lifetime is left. */
const REFRESH_MARGIN_MS = 60 * 60 * 1000;

/** Shown when a caller did not supply a relay-backed refresh. */
export const LINEAR_REFRESH_UNAVAILABLE =
  "Linear OAuth tokens are refreshed through the DevIntern relay, so refreshing needs a " +
  "signed-in DevIntern session and a relay connection. Run `devintern worker login` and " +
  "`devintern worker connect linear`, or use LINEAR_API_KEY instead.";

/** A token response, from whichever party exchanged or refreshed it. */
export interface LinearTokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
}

/**
 * Obtain a fresh token set for a stored credential.
 *
 * `@getdevintern/code` supplies a relay-backed implementation; the relay holds
 * the client secret and stores no tokens.
 */
export type LinearTokenRefresh = (
  credential: LinearOAuthCredential,
  scope: LinearCredentialScope,
) => Promise<LinearTokenSet>;

/** A token request was refused. `code` is the OAuth `error` field. */
export class LinearTokenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message = `Linear token request failed (HTTP ${status}${code ? `, ${code}` : ""})`,
  ) {
    super(message);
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

export interface LinearAccessTokenOptions extends LinearCredentialScope {
  now?: () => number;
  /** How to refresh; `@getdevintern/code` passes the relay-backed implementation. */
  refreshTokens?: LinearTokenRefresh;
}

function requireUsableCredential(options: LinearAccessTokenOptions): LinearOAuthCredential {
  const credential = loadLinearOAuthCredential(options);
  if (!credential || credential.needsReauth) throw new LinearReauthRequiredError(options.team);
  return credential;
}

/** The credential was refused for good: mark it, and ask for a reconnect. */
function markNeedsReauth(credential: LinearOAuthCredential, options: LinearAccessTokenOptions) {
  writeLinearOAuthCredential({ ...credential, needsReauth: true }, options);
  throw new LinearReauthRequiredError(options.team);
}

/** Rotate the pair and persist it. Call only while holding the credential lock. */
async function refreshLocked(
  credential: LinearOAuthCredential,
  options: LinearAccessTokenOptions,
): Promise<string> {
  const now = options.now ?? Date.now;
  let tokens: LinearTokenSet;
  try {
    if (!options.refreshTokens) {
      throw new LinearTokenError(503, "relay_unavailable", LINEAR_REFRESH_UNAVAILABLE);
    }
    tokens = await options.refreshTokens(credential, options);
  } catch (error) {
    if (
      error instanceof LinearTokenError &&
      (error.status === 400 || error.status === 403 || error.code === "invalid_grant")
    ) {
      markNeedsReauth(credential, options);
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
