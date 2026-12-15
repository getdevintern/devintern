/** The two Sentry API calls connecting the integration makes, beyond reading issues. */

import { DEFAULT_SENTRY_BASE_URL } from "../observability/sentry-client";
import type { SentryInstallation } from "../observability/sentry-oauth-store";

const REQUEST_TIMEOUT_MS = 20_000;
/** 100 projects per page. */
const MAX_PROJECT_PAGES = 20;

/** The `cursor` of the next page from a Sentry `Link` header, if there is one. */
function nextCursor(link: string | null): string | undefined {
  const next = link
    ?.split(",")
    .find((part) => part.includes('rel="next"') && part.includes('results="true"'));
  return next?.match(/cursor="([^"]+)"/)?.[1];
}

/** Every project slug of an organization, sorted. */
export async function listSentryProjects(
  organization: string,
  accessToken: string,
  options: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<string[]> {
  const base = (options.baseUrl?.trim() || DEFAULT_SENTRY_BASE_URL).replace(/\/+$/, "");
  const slugs: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const response = await (options.fetchImpl ?? fetch)(
      `${base}/api/0/organizations/${encodeURIComponent(organization)}/projects/${query}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`Sentry refused the project list (HTTP ${response.status})`);
    }
    const body = (await response.json()) as unknown;
    if (!Array.isArray(body)) throw new Error("Sentry returned an invalid project list");
    for (const entry of body as { slug?: unknown }[]) {
      if (typeof entry.slug === "string") slugs.push(entry.slug);
    }
    cursor = nextCursor(response.headers.get("link"));
    if (!cursor) break;
  }
  return slugs.sort();
}

/**
 * Mark the installation as installed, which integrations with "Verify Install"
 * enabled wait for. Best effort: without that setting Sentry has nothing to do.
 */
export async function verifySentryInstallation(
  installation: SentryInstallation,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    await fetchImpl(
      `${DEFAULT_SENTRY_BASE_URL}/api/0/sentry-app-installations/${encodeURIComponent(installation.installationId)}/`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${installation.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "installed" }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
  } catch {
    // The tokens work either way.
  }
}
