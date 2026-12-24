/**
 * Sentry integration token exchange and refresh through the relay. Sentry needs
 * the integration's client secret for both, so the secret stays on the relay:
 * it runs them and returns the token set without storing it.
 *
 * An install started from the terminal is exchanged by its `state`. One started
 * in Sentry ends on a relay page with a one-time claim code, which has to be
 * claimed (binding it to the signed-in account) before it can be exchanged.
 */

import { SentryTokenError } from "../observability/sentry-oauth-store";
import type {
  SentryInstallation,
  SentryTokenRefresh,
  SentryTokenSet,
} from "../observability/sentry-oauth-store";
import {
  authUnreachable,
  isUnsupportedAction,
  refreshRelayUrl,
  scopesOf,
  sessionAccessToken,
  withTimeout,
} from "./oauth-relay-common";
import type { SentryRelayDeps } from "./sentry-oauth";
import {
  SENTRY_INTEGRATION_NOT_ALLOWED,
  SENTRY_INTEGRATION_UNAVAILABLE_CODE,
} from "./sentry-integration-availability";
import { connectRequest, workerFields } from "./state";
import type { RelayRegistration } from "./state";

/** A relay `code` or `error` that is safe to show: a short code or phrase, never a response body. */
const SAFE_ERROR = /^[\w .:'-]{1,80}$/;

const OWNED_BY_OTHER_ACCOUNT = "sentry_installation_owned_by_other_account";

/** Relay refusals a person can act on, in words. */
const REFUSALS: Record<string, string> = {
  unknown_claim:
    "No Sentry install matches that claim code. Check it, or install again for a new one",
  claim_expired: "That claim code expired (codes last 15 minutes). Install again for a new one",
  too_many_claim_attempts: "Too many wrong claim codes. Wait a while, then try again",
  authorization_denied: "Sentry did not authorize the installation",
  unknown_state: "The relay no longer holds this authorization. Install the integration again",
  installation_not_registered:
    "This Sentry installation is no longer registered to your DevIntern account. " +
    "Run `devintern worker connect sentry` again",
  sentry_installation_not_saved:
    "Sentry authorized the installation, but DevIntern could not save the connection. " +
    "Uninstall the integration in Sentry, then run `devintern worker connect sentry` again",
  [SENTRY_INTEGRATION_UNAVAILABLE_CODE]: SENTRY_INTEGRATION_NOT_ALLOWED,
  [OWNED_BY_OTHER_ACCOUNT]:
    "This Sentry installation is already connected to another DevIntern account. " +
    "Run again with --takeover to move it to this account",
};

/** A refusal in words, with the relay's `Retry-After` (in seconds) when it limits claim attempts. */
function refusalMessage(code: string, headers: Headers): string | undefined {
  const seconds = Number(headers.get("retry-after"));
  if (code === "too_many_claim_attempts" && Number.isFinite(seconds) && seconds > 0) {
    const minutes = Math.ceil(seconds / 60);
    return `Too many wrong claim codes. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  return REFUSALS[code];
}

type TokenAction = "claim" | "exchange" | "refresh";

async function tokenError(response: Response, action: TokenAction): Promise<never> {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
    code?: unknown;
  } | null;
  // `code` wins: next to it, `error` may be a whole sentence that is not safe to show.
  const code = [body?.code, body?.error].find(
    (value): value is string => typeof value === "string" && SAFE_ERROR.test(value),
  );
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
    (code && refusalMessage(code, response.headers)) ||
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

async function readBody(response: Response, action: TokenAction): Promise<Record<string, unknown>> {
  if (!response.ok) await tokenError(response, action);
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) throw incompleteResponse();
  return body;
}

async function relayAction(
  body: Record<string, unknown>,
  action: TokenAction,
  deps: SentryRelayDeps,
): Promise<Record<string, unknown>> {
  const response = await connectRequest(deps.accessToken, body, {
    ...deps,
    fetchImpl: withTimeout(deps.fetchImpl),
  });
  return readBody(response, action);
}

/** Bind a directory install's one-time code to the signed-in account. */
export async function claimSentryInstall(claimCode: string, deps: SentryRelayDeps): Promise<void> {
  await relayAction({ action: "sentry-oauth-claim", claimCode }, "claim", deps);
}

/** What a code exchange returns. */
export interface SentryExchangeResult {
  installation: SentryInstallation;
  /** Set when the relay bound the installation during the exchange; older relays do not. */
  registrations?: RelayRegistration[];
}

function exchangeRegistrations(value: unknown): RelayRegistration[] | undefined {
  const registration = value as { status?: unknown; registrations?: unknown } | null | undefined;
  return registration?.status === "registered" && Array.isArray(registration.registrations)
    ? (registration.registrations as RelayRegistration[])
    : undefined;
}

/** Trade an approved install, named by its `state` or claimed code, for its tokens. */
export async function exchangeSentryAuthorization(
  grant: { state: string } | { claimCode: string },
  deps: SentryRelayDeps,
): Promise<SentryExchangeResult> {
  const body = await relayAction(
    { action: "sentry-oauth-token", ...grant, ...workerFields(deps) },
    "exchange",
    deps,
  );
  const { installationId, orgSlug } = body;
  if (typeof installationId !== "string" || typeof orgSlug !== "string") throw incompleteResponse();
  const registrations = exchangeRegistrations(body.registration);
  return {
    installation: { installationId, orgSlug, ...tokenSetFrom(body) },
    ...(registrations ? { registrations } : {}),
  };
}

/** What a refresh needs beyond the stored installation. */
export interface RelaySentryRefreshOptions {
  /** Explicit DevIntern session token; defaults to the workspace's stored session. */
  accessToken?: string;
  /** Explicit relay URL; defaults to this workspace's pairing, then `WORKER_RELAY_URL`. */
  relayUrl?: string;
  fetchImpl?: typeof fetch;
}

function refreshUnavailable(outageReason?: string): SentryTokenError {
  if (outageReason !== undefined) {
    return new SentryTokenError(...authUnreachable("Sentry", outageReason));
  }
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
