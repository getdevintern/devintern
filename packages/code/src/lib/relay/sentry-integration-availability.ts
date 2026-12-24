/**
 * Whether the relay offers the Sentry integration. A relay without it is normal
 * (not deployed, not configured, or older), so every surface asks here first and
 * falls back to an auth token.
 */

import { resolveRelayUrl } from "./state";

export const SENTRY_INTEGRATION_UNAVAILABLE =
  "The Sentry integration isn't available on this relay yet";

/** The relay's 403 `code` for an account that may not use the integration yet. */
export const SENTRY_INTEGRATION_UNAVAILABLE_CODE = "sentry_integration_unavailable";

/** Said when the relay refuses this account: the integration is limited to some accounts for now. */
export const SENTRY_INTEGRATION_NOT_ALLOWED =
  "The Sentry integration isn't available for your DevIntern account yet. " +
  "Use an auth token instead: `devintern worker connect sentry --token`";

const PROBE_TIMEOUT_MS = 3000;

/** `unknown`: the relay did not give an answer (timeout, network error, 5xx). */
export type SentryIntegrationSupport = "yes" | "no" | "unknown";

/** The sign-in token for the probe, or nothing when nobody is signed in (never an error). */
async function optionalToken(
  getAccessToken: (() => Promise<string>) | undefined,
): Promise<string | undefined> {
  if (!getAccessToken) return undefined;
  try {
    return (await getAccessToken()) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ask `GET /v1/capabilities` for `sentryIntegration`. The relay may offer it only to some
 * accounts, so a signed-in token is sent when there is one; otherwise the probe is anonymous.
 * Nothing is cached, so an authed and an anonymous answer never mix.
 */
export async function sentryIntegrationSupport(
  relayUrl: string = resolveRelayUrl(),
  fetchImpl: typeof fetch = fetch,
  getAccessToken?: () => Promise<string>,
): Promise<SentryIntegrationSupport> {
  const token = await optionalToken(getAccessToken);
  try {
    const response = await fetchImpl(`${relayUrl.replace(/\/+$/, "")}/v1/capabilities`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    });
    if (response.status === 404) return "no";
    if (!response.ok) return "unknown";
    const body = (await response.json()) as Record<string, unknown> | null;
    return body?.sentryIntegration === true ? "yes" : "no";
  } catch {
    return "unknown";
  }
}
