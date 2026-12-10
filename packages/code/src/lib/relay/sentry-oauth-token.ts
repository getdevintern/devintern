/**
 * Sentry integration token exchange and refresh through the relay. Sentry needs
 * the integration's client secret for both, so the secret stays on the relay:
 * it runs them and returns the token set without storing it.
 *
 * Installing the integration ends on a relay page that shows a one-time claim
 * code; `sentry-oauth-token` trades that code (from a signed-in caller) for the
 * tokens of the installation it belongs to.
 */

import { SentryTokenError } from "../observability/sentry-oauth-store";
import type {
  SentryInstallation,
  SentryTokenRefresh,
  SentryTokenSet,
} from "../observability/sentry-oauth-store";
import {
  isUnsupportedAction,
  refreshRelayUrl,
  scopesOf,
  sessionAccessToken,
  withTimeout,
} from "./oauth-relay-common";
import { connectRequest, workerFields } from "./state";
import type { RelayConnectDeps } from "./state";

/** A relay `error` that is safe to show: a short code or phrase, never a response body. */
const SAFE_ERROR = /^[\w .:'-]{1,80}$/;

async function tokenError(response: Response, action: "exchange" | "refresh"): Promise<never> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const raw = typeof body?.error === "string" ? body.error : undefined;
  const code = raw && SAFE_ERROR.test(raw) ? raw : undefined;
  if (isUnsupportedAction(response.status, code)) {
    throw new SentryTokenError(
      503,
      "relay_too_old",
      "This relay cannot exchange or refresh Sentry tokens yet. Update the relay, or use " +
        "SENTRY_AUTH_TOKEN instead.",
    );
  }
  const detail = code ? ` (${code})` : "";
  throw new SentryTokenError(
    response.status,
    code,
    `Sentry token ${action} failed (HTTP ${response.status})${detail}`,
  );
}

function incompleteResponse(): SentryTokenError {
  return new SentryTokenError(
    502,
    "invalid_response",
    "The relay returned an incomplete Sentry token response.",
  );
}

/** Read the token fields both relay actions return. */
function tokenSetFrom(data: Record<string, unknown>): SentryTokenSet {
  const { accessToken, refreshToken } = data;
  const expiresAt =
    typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : data.expiresAt;
  if (
    typeof accessToken !== "string" ||
    typeof refreshToken !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    throw incompleteResponse();
  }
  return { accessToken, refreshToken, expiresAt, scopes: scopesOf(data.scopes) };
}

async function readBody(
  response: Response,
  action: "exchange" | "refresh",
): Promise<Record<string, unknown>> {
  if (!response.ok) await tokenError(response, action);
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) throw incompleteResponse();
  return body;
}

/** Trade the claim code shown after installing for that installation's tokens. */
export async function exchangeSentryClaim(
  claimCode: string,
  deps: RelayConnectDeps & { accessToken: string },
): Promise<SentryInstallation> {
  const response = await connectRequest(
    deps.accessToken,
    { action: "sentry-oauth-token", claimCode, ...workerFields(deps) },
    { ...deps, fetchImpl: withTimeout(deps.fetchImpl) },
  );
  const body = await readBody(response, "exchange");
  const { installationId, orgSlug } = body;
  if (typeof installationId !== "string" || typeof orgSlug !== "string") throw incompleteResponse();
  return { installationId, orgSlug, ...tokenSetFrom(body) };
}

/** What a refresh needs beyond the stored installation. */
export interface RelaySentryRefreshOptions {
  /** Explicit DevIntern session token; defaults to the workspace's stored session. */
  accessToken?: string;
  /** Explicit relay URL; defaults to this workspace's pairing, then `WORKER_RELAY_URL`. */
  relayUrl?: string;
  fetchImpl?: typeof fetch;
}

function refreshUnavailable(): SentryTokenError {
  return new SentryTokenError(
    503,
    "relay_unavailable",
    "Sentry integration tokens are refreshed through the DevIntern relay. Run " +
      "`devintern worker login` and `devintern worker connect sentry`, or use SENTRY_AUTH_TOKEN " +
      "instead.",
  );
}

/** A refresh implementation backed by the relay. */
export function createRelaySentryRefresh(
  options: RelaySentryRefreshOptions = {},
): SentryTokenRefresh {
  return async (installation, workspaceDir) => {
    const relayUrl = refreshRelayUrl(workspaceDir, options.relayUrl);
    if (!relayUrl) throw refreshUnavailable();
    const accessToken =
      options.accessToken ?? (await sessionAccessToken(workspaceDir, refreshUnavailable));
    const response = await connectRequest(
      accessToken,
      {
        action: "sentry-oauth-refresh",
        refreshToken: installation.refreshToken,
        installationId: installation.installationId,
      },
      { relayUrl, fetchImpl: withTimeout(options.fetchImpl) },
    );
    return tokenSetFrom(await readBody(response, "refresh"));
  };
}
