/**
 * The stored Jira OAuth credential and the access token accessor that
 * refreshes it before it expires. Atlassian needs the client secret for every
 * refresh, so the CLI never refreshes directly: the caller injects a
 * relay-backed refresh. Refresh tokens rotate, so the refresh runs under the
 * credential lock and is persisted before the new token is used.
 */

import {
  loadJiraOAuthCredential,
  withJiraCredentialLock,
  writeJiraOAuthCredential,
} from "./store.ts";
import type { JiraCredentialScope, JiraOAuthCredential } from "./store.ts";

/** Refresh once less than this much lifetime is left. */
const REFRESH_MARGIN_MS = 10 * 60 * 1000;

/** Shown when a caller did not supply a relay-backed refresh. */
export const JIRA_REFRESH_UNAVAILABLE =
  "Jira OAuth tokens are refreshed through the DevIntern relay, so refreshing needs a " +
  "signed-in DevIntern session and a relay connection. Run `devintern worker login` and " +
  "`devintern worker connect jira`, or use JIRA_API_TOKEN instead.";

/** A token response, from whichever party exchanged or refreshed it. */
export interface JiraTokenSet {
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
export type JiraTokenRefresh = (
  credential: JiraOAuthCredential,
  scope: JiraCredentialScope,
) => Promise<JiraTokenSet>;

/** A token request was refused. `code` is the OAuth `error` field. */
export class JiraTokenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message = `Jira token request failed (HTTP ${status}${code ? `, ${code}` : ""})`,
  ) {
    super(message);
    this.name = "JiraTokenError";
  }
}

/** The stored authorization no longer works; only connecting again helps. */
export class JiraReauthRequiredError extends Error {
  constructor(readonly team?: string) {
    super(
      "Jira authorization expired or was revoked. Run " +
        `\`devintern worker connect jira${team ? ` --team ${team}` : ""}\` to authorize again.`,
    );
    this.name = "JiraReauthRequiredError";
  }
}

export interface JiraAccessTokenOptions extends JiraCredentialScope {
  now?: () => number;
  /** How to refresh; `@getdevintern/code` passes the relay-backed implementation. */
  refreshTokens?: JiraTokenRefresh;
}

function requireUsableCredential(options: JiraAccessTokenOptions): JiraOAuthCredential {
  const credential = loadJiraOAuthCredential(options);
  if (!credential || credential.needsReauth) throw new JiraReauthRequiredError(options.team);
  return credential;
}

/** The credential was refused for good: mark it, and ask for a reconnect. */
function markNeedsReauth(credential: JiraOAuthCredential, options: JiraAccessTokenOptions): never {
  writeJiraOAuthCredential({ ...credential, needsReauth: true }, options);
  throw new JiraReauthRequiredError(options.team);
}

/** Rotate the pair and persist it. Call only while holding the credential lock. */
async function refreshLocked(
  credential: JiraOAuthCredential,
  options: JiraAccessTokenOptions,
): Promise<string> {
  const now = options.now ?? Date.now;
  let tokens: JiraTokenSet;
  try {
    if (!options.refreshTokens) {
      throw new JiraTokenError(503, "relay_unavailable", JIRA_REFRESH_UNAVAILABLE);
    }
    tokens = await options.refreshTokens(credential, options);
  } catch (error) {
    // Only an explicit invalid_grant proves the grant is dead. A bare 400/403 may come from the
    // relay or license layer (expired DevIntern session, entitlement), which a reconnect to Jira
    // cannot fix and which must not permanently lock the connection.
    if (error instanceof JiraTokenError && error.code === "invalid_grant") {
      markNeedsReauth(credential, options);
    }
    // A transient failure inside the margin: the current token still works.
    if (credential.expiresAt > now()) return credential.accessToken;
    throw error;
  }
  // Persist before use: the old refresh token is spent once Atlassian answers.
  writeJiraOAuthCredential(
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
 * ten minutes are left. Concurrent callers share one refresh.
 *
 * @throws {JiraReauthRequiredError} When there is no usable authorization
 */
export async function getJiraAccessToken(options: JiraAccessTokenOptions): Promise<string> {
  const now = options.now ?? Date.now;
  const fresh = (credential: JiraOAuthCredential) =>
    credential.expiresAt - now() >= REFRESH_MARGIN_MS;
  const current = requireUsableCredential(options);
  if (fresh(current)) return current.accessToken;
  return withJiraCredentialLock(options, async () => {
    // Re-read: another process may have refreshed while we waited.
    const latest = requireUsableCredential(options);
    return fresh(latest) ? latest.accessToken : refreshLocked(latest, options);
  });
}
