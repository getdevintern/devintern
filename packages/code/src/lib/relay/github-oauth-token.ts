/**
 * GitHub user token exchange and refresh through the relay. GitHub needs the
 * App's client secret for both, so the secret stays on the relay: it runs them
 * and returns the token set without storing it. The worker owns the tokens.
 */

import { GitHubTokenError, parseGitHubIdentityFields } from "@devintern/task-trackers";
import type {
  GitHubOAuthCredential,
  GitHubTokenRefresh,
  GitHubTokenSet,
} from "@devintern/task-trackers";

import {
  authUnreachable,
  isUnsupportedAction,
  refreshRelayUrl,
  sessionAccessToken,
  withTimeout,
} from "./oauth-relay-common";
import { connectRequest } from "./state";
import type { RelayConnectDeps } from "./state";

/** A code exchange's relay identifier; the code itself stays with the relay. */
export interface PendingGitHubTokenExchange {
  state: string;
  /** The relay that started the authorization and holds its code. */
  relayUrl: string;
}

/**
 * The `github-oauth-token` response. The relay omits `login` and `userId` when
 * GitHub's `GET /user` fails right after the code exchange.
 */
export interface GitHubOAuthTokenResponse extends GitHubTokenSet {
  login?: string;
  userId?: number;
}

/** What a refresh needs beyond the stored credential. */
export interface RelayGitHubRefreshOptions {
  /** Explicit DevIntern session token; defaults to the workspace's stored session. */
  accessToken?: string;
  /** Explicit relay URL; defaults to this workspace's pairing, then `WORKER_RELAY_URL`. */
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function refreshUnavailable(outageReason?: string): GitHubTokenError {
  if (outageReason !== undefined) {
    return new GitHubTokenError(...authUnreachable("GitHub", outageReason));
  }
  return new GitHubTokenError(
    503,
    "relay_unavailable",
    "GitHub user tokens are refreshed through the DevIntern relay. Run `devintern worker login` " +
      "and `devintern worker connect github`, or use GITHUB_TOKEN instead.",
  );
}

/** A token request the relay may refuse for good or only temporarily. */
async function tokenError(response: Response, action: "exchange" | "refresh"): Promise<never> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const code = typeof body?.error === "string" ? body.error : undefined;
  if (isUnsupportedAction(response.status, code)) {
    // Not a revoked grant: updating the relay (or a PAT) is what fixes it.
    throw new GitHubTokenError(
      503,
      "relay_too_old",
      "This relay cannot exchange or refresh GitHub user tokens yet. Update the relay, or use " +
        "GITHUB_TOKEN instead.",
    );
  }
  const detail = code ? ` (${code})` : "";
  throw new GitHubTokenError(response.status, code, `GitHub token ${action} failed${detail}`);
}

/** Expiry as epoch milliseconds from an ISO string, a number, or seconds from now. */
function expiryOf(at: unknown, inSeconds: unknown, now: () => number): number | undefined {
  if (typeof at === "string" && Number.isFinite(Date.parse(at))) return Date.parse(at);
  if (typeof at === "number" && Number.isFinite(at)) return at;
  return typeof inSeconds === "number" ? now() + inSeconds * 1000 : undefined;
}

function tokenSetFrom(body: unknown, now: () => number): GitHubTokenSet {
  const data = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const { accessToken, refreshToken } = data;
  if (typeof accessToken !== "string") {
    throw new GitHubTokenError(
      502,
      "invalid_response",
      "The relay returned an incomplete GitHub token response.",
    );
  }
  // Older relays name it `accessTokenExpiresAt`. A non-expiring token has
  // neither an expiry nor a refresh token.
  const expiresAt = expiryOf(data.expiresAt ?? data.accessTokenExpiresAt, data.expiresIn, now);
  const refreshTokenExpiresAt = expiryOf(
    data.refreshTokenExpiresAt,
    data.refreshTokenExpiresIn,
    now,
  );
  return {
    accessToken,
    ...(typeof refreshToken === "string" ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
  };
}

/**
 * Trade the pending authorization's held code for tokens at the relay. A
 * response without the user's identity is still a successful exchange.
 */
export async function exchangeGitHubOAuthToken(
  pending: PendingGitHubTokenExchange,
  deps: RelayConnectDeps & { accessToken: string; now?: () => number },
): Promise<GitHubOAuthTokenResponse> {
  const response = await connectRequest(
    deps.accessToken,
    { action: "github-oauth-token", state: pending.state },
    { ...deps, relayUrl: pending.relayUrl, fetchImpl: withTimeout(deps.fetchImpl) },
  );
  if (!response.ok) await tokenError(response, "exchange");
  const body: unknown = await response.json().catch(() => null);
  const tokens = tokenSetFrom(body, deps.now ?? Date.now);
  return { ...tokens, ...parseGitHubIdentityFields(body as { login?: unknown; userId?: unknown }) };
}

/**
 * A refresh implementation backed by the relay. Only `reauth_required` (or
 * GitHub's `bad_refresh_token`) marks the connection as needing a reconnect.
 */
export function createRelayGitHubRefresh(
  options: RelayGitHubRefreshOptions = {},
): GitHubTokenRefresh {
  return async (credential: GitHubOAuthCredential, scope) => {
    const relayUrl = refreshRelayUrl(scope.workspaceDir, options.relayUrl);
    if (!relayUrl) throw refreshUnavailable();
    const accessToken =
      options.accessToken ?? (await sessionAccessToken(scope.workspaceDir, refreshUnavailable));
    const response = await connectRequest(
      accessToken,
      { action: "github-oauth-refresh", refreshToken: credential.refreshToken },
      { relayUrl, fetchImpl: withTimeout(options.fetchImpl) },
    );
    if (!response.ok) await tokenError(response, "refresh");
    return tokenSetFrom(await response.json().catch(() => null), options.now ?? Date.now);
  };
}
