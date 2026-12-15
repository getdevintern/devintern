/**
 * Whether the relay offers the Sentry integration. A relay without it is normal
 * (not deployed, not configured, or older), so every surface asks here first and
 * falls back to an auth token.
 */

import { resolveRelayUrl } from "./state";

export const SENTRY_INTEGRATION_UNAVAILABLE =
  "The Sentry integration isn't available on this relay yet";

const PROBE_TIMEOUT_MS = 3000;

/** `unknown`: the relay did not give an answer (timeout, network error, 5xx). */
export type SentryIntegrationSupport = "yes" | "no" | "unknown";

/** Ask `GET /v1/capabilities` for `sentryIntegration`. */
export async function sentryIntegrationSupport(
  relayUrl: string = resolveRelayUrl(),
  fetchImpl: typeof fetch = fetch,
): Promise<SentryIntegrationSupport> {
  try {
    const response = await fetchImpl(`${relayUrl.replace(/\/+$/, "")}/v1/capabilities`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.status === 404) return "no";
    if (!response.ok) return "unknown";
    const body = (await response.json()) as Record<string, unknown> | null;
    return body?.sentryIntegration === true ? "yes" : "no";
  } catch {
    return "unknown";
  }
}
