/**
 * Who is signed in, and when nobody can be named, why: there is no usable
 * session, or the auth server could not be asked about the stored one.
 */

import { loadFreshSession } from "./session-refresh";
import type { SessionOptions } from "./session-refresh";
import { createSupabaseClient } from "./supabase-client";
import type { AuthenticatedUser, SupabaseAuthConfig } from "./types";
import { AuthUnavailableError, isAuthServerUnavailable } from "./unavailable";

export type AuthStatus =
  | { status: "signed-in"; user: AuthenticatedUser }
  /** No stored session, or the auth server refused it. */
  | { status: "signed-out" }
  /** A session is stored, but the auth server gave no verdict on it. */
  | { status: "unavailable"; reason: string };

/**
 * Load the stored session and check it with the auth server. An access token
 * about to expire is refreshed first.
 *
 * @param config - Supabase auth configuration.
 * @param options - A token to replace because a server refused it.
 * @throws On unexpected failures, such as an unavailable session lock.
 */
export async function getAuthStatus(
  config: SupabaseAuthConfig,
  options: SessionOptions = {},
): Promise<AuthStatus> {
  try {
    const session = await loadFreshSession(config, options);
    if (!session) return { status: "signed-out" };

    const { data, error } = await createSupabaseClient(config).auth.getUser(session.accessToken);
    if (isAuthServerUnavailable(error)) throw new AuthUnavailableError(error);
    if (error || !data.user) return { status: "signed-out" };

    return {
      status: "signed-in",
      user: {
        id: data.user.id,
        email: data.user.email ?? null,
        createdAt: data.user.created_at ?? null,
        accessToken: session.accessToken,
      },
    };
  } catch (error) {
    if (error instanceof AuthUnavailableError) {
      return { status: "unavailable", reason: error.message };
    }
    throw error;
  }
}

/**
 * Load the stored session and return the current user. An access token about to
 * expire is refreshed first, so the returned one stays valid for a few minutes.
 *
 * @param config - Supabase auth configuration.
 * @param options - A token to replace because a server refused it.
 * @returns Authenticated user, or `null` when no valid session is on disk or
 *   the auth server cannot be reached ({@link getAuthStatus} tells them apart).
 */
export async function getAuthenticatedUser(
  config: SupabaseAuthConfig,
  options: SessionOptions = {},
): Promise<AuthenticatedUser | null> {
  const auth = await getAuthStatus(config, options);
  return auth.status === "signed-in" ? auth.user : null;
}
