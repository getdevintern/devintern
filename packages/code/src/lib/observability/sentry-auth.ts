/**
 * Which credential a Sentry monitor uses: an explicitly configured
 * `SENTRY_AUTH_TOKEN` (any env layer), else the integration installed in the
 * monitor's organization. The integration only exists on sentry.io, so its
 * token is never sent to a self-hosted URL.
 */

import { SourceFetchError } from "../acquirers/source-fetch";
import { createRelaySentryRefresh } from "../relay/sentry-oauth-token";
import type { RelaySentryRefreshOptions } from "../relay/sentry-oauth-token";
import {
  findSentryInstallation,
  getSentryAccessToken,
  SentryReauthRequiredError,
} from "./sentry-oauth-store";
import type { SentryInstallation } from "./sentry-oauth-store";

export type SentryAuth =
  | { kind: "api-token"; token: string }
  | { kind: "oauth"; installation: SentryInstallation };

/** Whether a base URL is Sentry's hosted service (`sentry.io` or a region of it). */
export function isSentryCloudUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  if (!URL.canParse(baseUrl)) return false;
  const url = new URL(baseUrl);
  return (
    url.protocol === "https:" &&
    (url.hostname === "sentry.io" || url.hostname.endsWith(".sentry.io"))
  );
}

/** The credential for a monitor given its layered env, or null when it has none. */
export function resolveSentryAuth(
  monitor: { organization: string; baseUrl?: string },
  env: Record<string, string | undefined>,
  workspaceDir: string,
): SentryAuth | null {
  const token = env.SENTRY_AUTH_TOKEN?.trim();
  if (token) return { kind: "api-token", token };
  if (!isSentryCloudUrl(monitor.baseUrl)) return null;
  const installation = findSentryInstallation(workspaceDir, monitor.organization);
  return installation ? { kind: "oauth", installation } : null;
}

/**
 * An access token provider for the integration that refreshes as needed.
 * Failures are reported as source read failures: a revoked grant as
 * `auth-failed`, relay or network trouble as `unreadable`.
 */
export function sentryOAuthTokenProvider(
  organization: string,
  workspaceDir: string,
  refresh: RelaySentryRefreshOptions = {},
): () => Promise<string> {
  const refreshTokens = createRelaySentryRefresh(refresh);
  return async () => {
    try {
      return await getSentryAccessToken({ workspaceDir, organization, refreshTokens });
    } catch (error) {
      throw new SourceFetchError(
        error instanceof SentryReauthRequiredError ? "auth-failed" : "unreadable",
        (error as Error).message,
      );
    }
  };
}
