/**
 * Whether the relay offers the Sentry integration, and under which slug. A
 * relay without it is normal (not deployed, not configured, or older), so every
 * surface asks here first and falls back to an auth token.
 */

import { resolveRelayUrl } from "./state";

export const SENTRY_INTEGRATION_UNAVAILABLE =
  "The Sentry integration isn't available on this relay yet";

const PROBE_TIMEOUT_MS = 3000;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

/** `unknown`: the relay did not give an answer (timeout, network error, 5xx). */
export type SentryIntegrationSupport =
  | { support: "yes"; slug: string }
  | { support: "no" | "unknown" };

/** Ask `GET /v1/capabilities` for `sentryIntegration` and `sentryAppSlug`. */
export async function sentryIntegrationSupport(
  relayUrl: string = resolveRelayUrl(),
  fetchImpl: typeof fetch = fetch,
): Promise<SentryIntegrationSupport> {
  try {
    const response = await fetchImpl(`${relayUrl.replace(/\/+$/, "")}/v1/capabilities`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.status === 404) return { support: "no" };
    if (!response.ok) return { support: "unknown" };
    const body = (await response.json()) as Record<string, unknown> | null;
    const slug = body?.sentryAppSlug;
    return body?.sentryIntegration === true && typeof slug === "string" && SLUG_PATTERN.test(slug)
      ? { support: "yes", slug }
      : { support: "no" };
  } catch {
    return { support: "unknown" };
  }
}

/** Where a person installs the integration (sentry.io only). */
export function sentryInstallUrl(slug: string): string {
  return `https://sentry.io/sentry-apps/${encodeURIComponent(slug)}/external-install/`;
}
