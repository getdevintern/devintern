/**
 * Pieces of the relay-backed OAuth flows (Linear, Jira) that do not depend on
 * the provider: request timeouts, the older-relay check, which relay and
 * DevIntern session a refresh uses, and reading a pasted callback address.
 */

import { createDefaultSupabaseAuthConfig, getAuthStatus } from "@devintern/auth";
import type { AuthStatus } from "@devintern/auth";

import { authSessionPath, loadRelayState } from "./state";

const TOKEN_REQUEST_TIMEOUT_MS = 20_000;

/** The refresh could not ask the sign-in server; nothing is wrong with the sign-in. */
const AUTH_UNREACHABLE_CODE = "auth_unreachable";

const NETWORK_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
]);

/**
 * Narrower than the retry classifier on purpose: a session lock that timed out
 * must not read as an outage.
 */
function isNetworkFailure(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  const { code } = error as NodeJS.ErrnoException;
  return (
    (code !== undefined && NETWORK_ERROR_CODES.has(code)) ||
    /fetch failed|unable to connect|getaddrinfo/i.test(error.message)
  );
}

/** The status, code and message of the refresh error for an unreachable sign-in server. */
export function authUnreachable(provider: string, reason: string) {
  return [
    503,
    AUTH_UNREACHABLE_CODE,
    `Could not refresh the ${provider} token: the DevIntern sign-in server is unreachable ` +
      `(${reason}). This is temporary and is retried on the next request.`,
  ] as const;
}

export function isAuthUnreachable(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === AUTH_UNREACHABLE_CODE;
}

/**
 * An older relay rejects the token actions with `unsupported action` instead
 * of running them. That is not a spent authorization: updating the relay (or
 * using an API key) is what fixes it, so it must read as transient.
 */
export function isUnsupportedAction(status: number, code: string | undefined): boolean {
  return (
    (status === 400 || status === 404) &&
    typeof code === "string" &&
    code.includes("unsupported action")
  );
}

/** Wrap `fetch` so a token request that hangs gives up. */
export function withTimeout(fetchImpl?: typeof fetch): typeof fetch {
  const base = fetchImpl ?? fetch;
  return ((input, init) =>
    base(
      input,
      init?.signal ? init : { ...init, signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS) },
    )) as typeof fetch;
}

/** Scopes as the relay reports them: a list, or a space/comma separated string. */
export function scopesOf(scope: unknown): string[] {
  if (Array.isArray(scope)) {
    return scope.filter((entry): entry is string => typeof entry === "string");
  }
  return typeof scope === "string" ? scope.split(/[\s,]+/).filter(Boolean) : [];
}

/** The relay a refresh can reach: a pairing, or an explicitly configured relay. */
export function refreshRelayUrl(workspaceDir: string, explicit?: string): string | undefined {
  const url =
    explicit ?? loadRelayState(workspaceDir)?.relayUrl ?? process.env.WORKER_RELAY_URL?.trim();
  return url ? url.replace(/\/+$/, "") : undefined;
}

/**
 * The workspace's DevIntern session.
 *
 * @param unavailable - The transient failure to throw when there is no token.
 *   `outageReason` is set when the sign-in server could not be reached.
 */
export async function sessionAccessToken(
  workspaceDir: string,
  unavailable: (outageReason?: string) => Error,
): Promise<string> {
  let auth: AuthStatus;
  try {
    auth = await getAuthStatus(createDefaultSupabaseAuthConfig(authSessionPath(workspaceDir)));
  } catch (error) {
    throw unavailable(isNetworkFailure(error) ? error.message : undefined);
  }
  if (auth.status === "signed-in") return auth.user.accessToken;
  throw unavailable(auth.status === "unavailable" ? auth.reason : undefined);
}

/**
 * Read `code`/`state` (or `error`/`state`) from a pasted callback address.
 *
 * @returns Null when the text carries no `state` with a `code` or `error`
 */
export function parseOAuthCallback(
  address: string,
): { state: string; code: string } | { state: string; error: string } | null {
  const trimmed = address.trim().replace(/^['"]|['"]$/g, "");
  const query = trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?") + 1) : trimmed;
  const params = new URLSearchParams(query.split("#")[0]);
  const state = params.get("state");
  if (!state) return null;
  const error = params.get("error");
  if (error) return { state, error };
  const code = params.get("code");
  return code ? { state, code } : null;
}
