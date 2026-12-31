import { fetchWithTimeout } from "@devintern/utils";
import { createClient } from "@supabase/supabase-js";

import type { SupabaseAuthConfig } from "./types";

/**
 * Time limit for one auth server request, including reading the response.
 * supabase-js sets none, and a token refresh holds the session file lock while
 * it waits.
 */
const AUTH_REQUEST_TIMEOUT_MS = 15_000;

/**
 * `global` options every auth client is created with: requests are limited to
 * `requestTimeoutMs`. A request that times out fails like a lost connection,
 * which supabase-js reports as a retryable error and never as a refused session.
 */
export function authRequestOptions(config: SupabaseAuthConfig): { fetch: typeof fetch } {
  const timeoutMs = config.requestTimeoutMs ?? AUTH_REQUEST_TIMEOUT_MS;
  return {
    fetch: ((input, init) => fetchWithTimeout(input, init, timeoutMs)) as typeof fetch,
  };
}

/**
 * Create a Supabase client configured for CLI PKCE auth (no persisted browser
 * session).
 */
export function createSupabaseClient(config: SupabaseAuthConfig) {
  return createClient(config.url, config.publishableKey, {
    auth: {
      flowType: "pkce",
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: authRequestOptions(config),
  });
}
