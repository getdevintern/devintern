/**
 * The access token accessor for a stored GitHub connection, refreshing it
 * before it expires. GitHub needs the App's client secret for every refresh,
 * so the CLI never refreshes directly: the caller injects a relay-backed
 * refresh. Refresh tokens rotate, so the refresh runs under the credential
 * lock and is persisted before the new token is used. A GitHub App with
 * expiring user tokens turned off issues neither an expiry nor a refresh token.
 */

import { backfillGitHubIdentity, backfillGitHubIdentityIfDue } from "./identity.ts";
import {
  githubIdentityOf,
  loadGitHubOAuthCredential,
  withGitHubCredentialLock,
  writeGitHubOAuthCredential,
} from "./store.ts";
import type { GitHubCredentialScope, GitHubIdentity, GitHubOAuthCredential } from "./store.ts";

/** Refresh once less than this much lifetime is left. */
const REFRESH_MARGIN_MS = 15 * 60 * 1000;

/** Shown when a caller did not supply a relay-backed refresh. */
export const GITHUB_REFRESH_UNAVAILABLE =
  "GitHub user tokens are refreshed through the DevIntern relay, so refreshing needs a " +
  "signed-in DevIntern session and a relay connection. Run `devintern worker login` and " +
  "`devintern worker connect github`, or use GITHUB_TOKEN instead.";

/** Error codes that prove the grant is gone: the relay's, and GitHub's own. */
const DEAD_GRANT_CODES = new Set(["reauth_required", "bad_refresh_token"]);

/** A token response from a refresh. */
export interface GitHubTokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshTokenExpiresAt?: number;
}

/**
 * Obtain a fresh token set for a stored credential.
 *
 * `@getdevintern/code` supplies a relay-backed implementation; the relay holds
 * the client secret and stores no tokens.
 */
export type GitHubTokenRefresh = (
  credential: GitHubOAuthCredential,
  scope: GitHubCredentialScope,
) => Promise<GitHubTokenSet>;

/** A token request was refused. `code` is the OAuth `error` field. */
export class GitHubTokenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message = `GitHub token request failed (HTTP ${status}${code ? `, ${code}` : ""})`,
  ) {
    super(message);
    this.name = "GitHubTokenError";
  }
}

/** The stored authorization no longer works; only connecting again helps. */
export class GitHubReauthRequiredError extends Error {
  /** Only the user can fix this by connecting again; it is not a DevIntern defect. */
  readonly reportToErrorTracking = false;

  constructor(readonly team?: string) {
    super(
      "GitHub authorization expired or was revoked. Run " +
        `\`devintern worker connect github${team ? ` --team ${team}` : ""}\` to authorize again.`,
    );
    this.name = "GitHubReauthRequiredError";
  }
}

export interface GitHubAccessTokenOptions extends GitHubCredentialScope {
  now?: () => number;
  /** How to refresh; `@getdevintern/code` passes the relay-backed implementation. */
  refreshTokens?: GitHubTokenRefresh;
  /** Refresh when less than this much lifetime is left (default 15 minutes). */
  minValidityMs?: number;
  /** Used for the `GET /user` identity backfill. */
  fetchImpl?: typeof fetch;
}

function requireUsableCredential(options: GitHubAccessTokenOptions): GitHubOAuthCredential {
  const credential = loadGitHubOAuthCredential(options);
  if (!credential || credential.needsReauth) throw new GitHubReauthRequiredError(options.team);
  return credential;
}

/** Rotate the pair and persist it. Call only while holding the credential lock. */
async function refreshLocked(
  credential: GitHubOAuthCredential,
  options: GitHubAccessTokenOptions,
): Promise<string> {
  const now = options.now ?? Date.now;
  let tokens: GitHubTokenSet;
  try {
    if (!options.refreshTokens) {
      throw new GitHubTokenError(503, "relay_unavailable", GITHUB_REFRESH_UNAVAILABLE);
    }
    tokens = await options.refreshTokens(credential, options);
  } catch (error) {
    // A bare 400/403 may come from the relay or license layer, which a
    // reconnect cannot fix and which must not permanently lock the connection.
    if (error instanceof GitHubTokenError && error.code && DEAD_GRANT_CODES.has(error.code)) {
      writeGitHubOAuthCredential({ ...credential, needsReauth: true }, options);
      throw new GitHubReauthRequiredError(options.team);
    }
    // A transient failure inside the margin: the current token still works.
    if (credential.expiresAt !== undefined && credential.expiresAt > now()) {
      return credential.accessToken;
    }
    throw error;
  }
  // Persist before use: the old refresh token is spent once GitHub answers.
  // The old expiry and refresh token go even when the response has no new ones.
  const { refreshToken: _, expiresAt: __, refreshTokenExpiresAt: ___, ...identity } = credential;
  writeGitHubOAuthCredential({ ...identity, ...tokens }, options);
  return tokens.accessToken;
}

async function validAccessToken(options: GitHubAccessTokenOptions): Promise<string> {
  const now = options.now ?? Date.now;
  const margin = options.minValidityMs ?? REFRESH_MARGIN_MS;
  const fresh = ({ expiresAt, refreshToken }: GitHubOAuthCredential) =>
    expiresAt === undefined || !refreshToken || expiresAt - now() >= margin;
  const current = requireUsableCredential(options);
  if (fresh(current)) return current.accessToken;
  return withGitHubCredentialLock(options, async () => {
    // Re-read: another process may have refreshed while we waited.
    const latest = requireUsableCredential(options);
    return fresh(latest) ? latest.accessToken : refreshLocked(latest, options);
  });
}

/**
 * A valid access token for a stored connection, refreshing it when less than
 * `minValidityMs` is left. Concurrent callers share one refresh. A token
 * without an expiry or a refresh token is returned as it is.
 *
 * A connection saved without `login`/`userId` is backfilled on the way; a
 * failed backfill never fails this call.
 *
 * @throws {GitHubReauthRequiredError} When there is no usable authorization
 */
export async function getGitHubAccessToken(options: GitHubAccessTokenOptions): Promise<string> {
  const token = await validAccessToken(options);
  await backfillGitHubIdentityIfDue(options);
  return token;
}

/**
 * The GitHub user of a stored connection, looking it up now when it is not
 * stored yet. Null means it is not available yet (or there is no connection).
 * Never throws.
 */
export async function getGitHubIdentity(
  options: GitHubAccessTokenOptions,
): Promise<GitHubIdentity | null> {
  const credential = loadGitHubOAuthCredential(options);
  if (!credential) return null;
  const stored = githubIdentityOf(credential);
  if (stored) return stored;
  try {
    await validAccessToken(options);
  } catch {
    return null;
  }
  return backfillGitHubIdentity(options);
}

/**
 * Record that GitHub answered 401 to `accessToken`. Without a refresh token
 * nothing can replace it, so the connection needs authorizing again. Ignored
 * when the stored token has changed since the request. Never throws.
 */
export async function reportGitHubTokenRejected(
  scope: GitHubCredentialScope,
  accessToken: string,
): Promise<void> {
  try {
    await withGitHubCredentialLock(scope, async () => {
      const credential = loadGitHubOAuthCredential(scope);
      if (credential?.accessToken !== accessToken || credential.refreshToken) return;
      writeGitHubOAuthCredential({ ...credential, needsReauth: true }, scope);
    });
  } catch {
    // The caller is already reporting the 401; the next one tries again.
  }
}
