/** Tells an auth server that cannot be asked apart from one that said no. */

import { isAuthApiError, isAuthRetryableFetchError } from "@supabase/supabase-js";

/** The auth server could not be reached, or answered with a server error. */
export class AuthUnavailableError extends Error {
  constructor(cause: { message: string; status?: number }) {
    super(cause.status ? `HTTP ${cause.status}: ${cause.message}` : cause.message, { cause });
    this.name = "AuthUnavailableError";
  }
}

/**
 * Whether an auth error says nothing about the session: a network failure,
 * timeout, or 5xx. Anything else counts as the server's answer.
 */
export function isAuthServerUnavailable<T>(error: T): error is T & Error {
  if (isAuthRetryableFetchError(error)) return true;
  return isAuthApiError(error) && error.status >= 500;
}
