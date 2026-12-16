/**
 * Hands out stored sessions with enough lifetime left to survive the requests
 * made with them. supabase-js refreshes only once a token has expired, so a
 * token checked a moment before expiry would reach the server expired.
 */

import { resolve } from "node:path";

import { readStoredSession, withSessionLock, writeStoredSession } from "./session-store";
import type { StoredSession } from "./session-store";
import { createSupabaseClient } from "./supabase-client";
import type { SupabaseAuthConfig } from "./types";
import { AuthUnavailableError, isAuthServerUnavailable } from "./unavailable";

/** Refresh an access token that expires within this long. */
const REFRESH_MARGIN_SECONDS = 5 * 60;

/** Options for loading the stored session. */
export interface SessionOptions {
  /**
   * An access token a server just refused. The session is refreshed even if
   * that token looks unexpired, and it is never returned again.
   */
  rejectedAccessToken?: string;
  /** Current time in ms (tests). */
  now?: () => number;
}

/** In-progress refreshes in this process, by session file path. */
const inFlight = new Map<string, Promise<StoredSession | null>>();

/** The `exp` claim of a JWT (epoch seconds), or `null` when it cannot be read. */
function jwtExpiry(token: string): number | null {
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    const exp = (payload as { exp?: unknown } | null)?.exp;
    return typeof exp === "number" ? exp : null;
  } catch {
    return null;
  }
}

/** Seconds until the access token expires; 0 when the expiry is unknown. */
function secondsLeft(session: StoredSession, options: SessionOptions): number {
  const expiresAt =
    typeof session.expiresAt === "number" ? session.expiresAt : jwtExpiry(session.accessToken);
  return expiresAt === null ? 0 : expiresAt - (options.now?.() ?? Date.now()) / 1000;
}

/** Whether a session can be handed out without refreshing it. */
function isFresh(session: StoredSession, options: SessionOptions): boolean {
  return (
    session.accessToken !== options.rejectedAccessToken &&
    secondsLeft(session, options) > REFRESH_MARGIN_SECONDS
  );
}

/**
 * Refresh under the session lock. The file is read again once the lock is held:
 * another process may have refreshed already, and its refresh token must not be
 * spent or overwritten.
 */
function refreshLocked(
  config: SupabaseAuthConfig,
  options: SessionOptions,
): Promise<StoredSession | null> {
  return withSessionLock(config, async () => {
    const stored = await readStoredSession(config);
    if (!stored || isFresh(stored, options)) return stored;

    const { data, error } = await createSupabaseClient(config).auth.refreshSession({
      refresh_token: stored.refreshToken,
    });
    if (isAuthServerUnavailable(error)) throw new AuthUnavailableError(error);
    if (error || !data.session) return null;

    const { session } = data;
    const refreshed: StoredSession = {
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      expiresAt: session.expires_at ?? null,
      user: session.user
        ? {
            id: session.user.id,
            email: session.user.email ?? null,
            createdAt: session.user.created_at ?? null,
          }
        : stored.user,
    };
    await writeStoredSession(config, refreshed);
    return refreshed;
  });
}

/** {@link refreshLocked}, shared by concurrent callers in this process. */
async function refreshOnce(
  config: SupabaseAuthConfig,
  options: SessionOptions,
): Promise<StoredSession | null> {
  const key = resolve(config.sessionFilePath);
  let pending = inFlight.get(key);
  while (pending) {
    const shared = await pending;
    // A refresh that started before the rejection may hand back that token.
    if (!shared || shared.accessToken !== options.rejectedAccessToken) return shared;
    pending = inFlight.get(key);
  }
  const refresh = refreshLocked(config, options).finally(() => inFlight.delete(key));
  inFlight.set(key, refresh);
  return refresh;
}

/**
 * Load the stored session, refreshing it first when it is about to expire.
 *
 * When the refresh fails (auth server unreachable, lock unavailable), a token
 * that has not expired yet is still returned, unless it was rejected.
 *
 * @returns A usable session, or `null` when there is none or the auth server
 *   refused to refresh it.
 * @throws When refreshing throws and no unexpired token is left to fall back on:
 *   {@link AuthUnavailableError} when the auth server cannot be reached.
 */
export async function loadFreshSession(
  config: SupabaseAuthConfig,
  options: SessionOptions = {},
): Promise<StoredSession | null> {
  const stored = await readStoredSession(config);
  if (!stored || isFresh(stored, options)) return stored;

  /** The file's token, if it still works. Read again: it may have changed. */
  const unexpired = async () => {
    const latest = await readStoredSession(config);
    return latest &&
      latest.accessToken !== options.rejectedAccessToken &&
      secondsLeft(latest, options) > 0
      ? latest
      : null;
  };
  try {
    return (await refreshOnce(config, options)) ?? (await unexpired());
  } catch (error) {
    const fallback = await unexpired();
    if (fallback) return fallback;
    throw error;
  }
}
