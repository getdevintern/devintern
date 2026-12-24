const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * GET a URL, sending credential headers only to URLs `isTrusted` accepts.
 *
 * Attachment URLs are user-controlled and redirect to signed CDN URLs, so
 * redirects are followed by hand and every hop is checked again. `fetch` alone
 * is not enough: Bun drops `Authorization` on a cross-host redirect but forwards
 * custom headers such as GitLab's `PRIVATE-TOKEN`.
 *
 * @throws When a URL is not HTTP(S) or there are too many redirects.
 */
export async function fetchWithPinnedAuth(
  url: string,
  authHeaders: Record<string, string>,
  isTrusted: (url: URL) => boolean,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Bun's fetch also reads `file:` URLs, which a redirect must never reach.
    if (current.protocol !== "https:" && current.protocol !== "http:") {
      throw new Error(`Refusing to fetch non-HTTP URL (${current.protocol})`);
    }
    const response = await fetchImpl(current.href, {
      headers: isTrusted(current) ? authHeaders : {},
      redirect: "manual",
    });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response;
    current = new URL(location, current);
  }
  throw new Error("Too many redirects");
}
