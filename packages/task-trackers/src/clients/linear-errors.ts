/** Reading of failed Linear API responses, used by `LinearClient`. */

/** Linear returns this when `issue(id:)` cannot resolve a UUID or identifier. */
export function isLinearNotFoundError(error: unknown): boolean {
  return error instanceof Error && /entity not found/i.test(error.message);
}

/**
 * Explain an error response without a body. Linear describes its own errors in
 * JSON, so an empty 403 most likely comes from something in between. Older Bun
 * versions (seen on 1.4.0; 1.4.5 throws) return a proxy's refusal to open the
 * tunnel as if Linear had answered.
 */
export function describeEmptyLinearError(status: number, baseUrl: string): string {
  if (status !== 403) return "empty response body";
  return (
    "empty response body, so a proxy or firewall probably blocked the request before it " +
    `reached Linear. Allow ${new URL(baseUrl).host} in your network settings and check HTTPS_PROXY`
  );
}
