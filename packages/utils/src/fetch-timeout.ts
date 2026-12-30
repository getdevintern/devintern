/** Statuses whose responses cannot be rebuilt with a body, not even an empty one. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** Origin of a request, for error messages: a path or query can hold private values. */
function requestOrigin(input: Parameters<typeof fetch>[0]): string {
  try {
    return new URL(input instanceof Request ? input.url : input).origin;
  } catch {
    return "the server";
  }
}

/**
 * `fetch` that fails when the whole exchange, response body included, takes
 * longer than `timeoutMs`. The body is read before returning, so a server that
 * stalls halfway through it fails here and not in the caller's `json()`; use it
 * for small API responses, not for streams or downloads.
 *
 * Uses only web-standard APIs, so it also runs under Node.js and Electron.
 *
 * @param input - The URL to fetch.
 * @param init - Fetch options; a `signal` here still aborts the request.
 * @param timeoutMs - Time limit in ms, started afresh by each call.
 * @param fetchImpl - Replaces the global `fetch` (tests/proxies).
 * @returns The response, with its body already received.
 * @throws {Error} "... timed out after ..." on a timeout, on every runtime.
 *   `isRetryableNetworkError` counts it as transient.
 */
export async function fetchWithTimeout(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    const response = await fetchImpl(input, { ...init, signal });
    const body = await response.arrayBuffer();
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    // The runtimes word this differently, and Node.js never says "timed out".
    if (signal.aborted && signal.reason === timeout.reason) {
      throw new Error(
        `Request to ${requestOrigin(input)} timed out after ${timeoutMs / 1000} seconds`,
        { cause: error },
      );
    }
    throw error;
  }
}
