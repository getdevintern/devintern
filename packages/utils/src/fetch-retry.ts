import { fetchWithTimeout } from "./fetch-timeout.ts";

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

/** Longest wait a `Retry-After` header can ask for, unless the caller sets another limit. */
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

/** Longest delay a timer can hold (signed 32-bit); above it, `setTimeout` fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.min(ms, MAX_TIMER_MS)));
}

/**
 * Whether a transport-level error (DNS, connection reset, timeout, ...) is
 * worth retrying. Exposed so callers that already exhausted `fetchWithRetry`
 * can classify the escaped error the same way this helper did.
 *
 * @param error - Error thrown by `fetch`
 */
export function isRetryableNetworkError(error: Error): boolean {
  const message = error.message.toLowerCase();
  return (
    message.includes("econnreset") ||
    message.includes("etimedout") ||
    message.includes("econnrefused") ||
    message.includes("econnaborted") ||
    message.includes("enotfound") ||
    message.includes("eai_again") ||
    message.includes("unable to connect") ||
    message.includes("unable to resolve") ||
    message.includes("getaddrinfo") ||
    // libcurl/Bun DNS and connect failures surface as
    // "Failed to connect to ... Was there a typo in the url or port?"
    message.includes("typo in the url or port") ||
    message.includes("fetch failed") ||
    message.includes("network") ||
    message.includes("socket hang up") ||
    message.includes("epipe") ||
    message.includes("timed out")
  );
}

/**
 * Default retry count. `DEVINTERN_FETCH_MAX_RETRIES=0` disables retries so
 * tests can fail immediately instead of sleeping through backoff against a
 * fake tracker host.
 */
function defaultMaxRetries(): number {
  const raw = process.env.DEVINTERN_FETCH_MAX_RETRIES;
  if (raw === undefined || raw === "") {
    return 3;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 3;
  }
  return parsed;
}

/**
 * Wait a `Retry-After` header asks for (seconds or an HTTP date). `undefined`
 * when it names no usable wait: missing, unparsable, negative or a past date.
 */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  // Numbers never reach the date parser, which reads "-5" as a month.
  if (!Number.isNaN(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const wait = Date.parse(header) - Date.now();
  return wait >= 0 ? wait : undefined;
}

/** Exponential backoff before the next attempt, capped, with up to 50% jitter. */
function backoffMs(attempt: number, baseDelay: number, maxDelay: number, jitter: boolean): number {
  const delay = Math.min(baseDelay * 2 ** (attempt - 1), maxDelay);
  return jitter ? delay + Math.random() * delay * 0.5 : delay;
}

/**
 * Fetch with exponential backoff retry for transient failures.
 * Automatically retries on network errors and retryable HTTP status codes.
 *
 * @param url - The URL to fetch
 * @param options - Fetch options (method, headers, body, etc.)
 * @param retryOptions - Retry configuration; `fetchImpl` replaces the global
 *   `fetch` (tests/proxies). `shouldRetry` is asked right before each repeat of
 *   the request; `false` returns the last response or throws the last error.
 *   `attemptTimeoutMs` (off by default) limits each attempt on its own,
 *   including reading its response body, and a timed-out attempt is retried.
 *   `maxRetryAfterMs` (default 60 seconds) limits the wait a `Retry-After`
 *   header can ask for: a longer one returns that response without a retry
 * @returns The fetch Response object
 */
export async function fetchWithRetry(
  url: string,
  options?: RequestInit,
  retryOptions: {
    maxRetries?: number;
    baseDelay?: number;
    maxDelay?: number;
    jitter?: boolean;
    verbose?: boolean;
    fetchImpl?: typeof fetch;
    shouldRetry?: () => boolean;
    attemptTimeoutMs?: number;
    maxRetryAfterMs?: number;
  } = {},
): Promise<Response> {
  const {
    maxRetries = defaultMaxRetries(),
    baseDelay = 1000,
    maxDelay = 30000,
    jitter = true,
    verbose = false,
    fetchImpl = fetch,
    shouldRetry = () => true,
    attemptTimeoutMs,
    maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
  } = retryOptions;
  const send = () =>
    attemptTimeoutMs === undefined
      ? fetchImpl(url, options)
      : fetchWithTimeout(url, options, attemptTimeoutMs, fetchImpl);

  let lastError: Error | null = null;
  let failedAttempts = 0;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const response = await send();

      if (RETRYABLE_STATUS_CODES.has(response.status)) {
        failedAttempts++;

        if (attempt > maxRetries) {
          return response;
        }

        const requestedWait = retryAfterMs(response.headers.get("Retry-After"));
        const waitTooLong =
          requestedWait !== undefined && requestedWait > Math.min(maxRetryAfterMs, MAX_TIMER_MS);
        if (waitTooLong && verbose) {
          console.warn(
            `⚠️  HTTP ${response.status} from ${url}, not retrying: the server asked to wait ${Math.ceil(requestedWait / 1000)}s`,
          );
        }
        if (waitTooLong) return response;
        const delay = requestedWait ?? backoffMs(attempt, baseDelay, maxDelay, jitter);

        if (verbose) {
          console.warn(
            `⚠️  HTTP ${response.status} from ${url}, retrying in ${Math.round(delay)}ms (attempt ${attempt}/${maxRetries + 1})...`,
          );
        }
        await sleep(delay);
        if (!shouldRetry()) return response;
        continue;
      }

      if (verbose && failedAttempts > 0) {
        console.log(
          `✅ Request to ${url} succeeded on attempt ${attempt}/${maxRetries + 1} (after ${failedAttempts} ${failedAttempts === 1 ? "retry" : "retries"})`,
        );
      }
      return response;
    } catch (error) {
      lastError = error as Error;
      failedAttempts++;

      if (!isRetryableNetworkError(lastError)) {
        throw lastError;
      }

      if (attempt > maxRetries) {
        // The network itself is down (offline, DNS, firewall): an environment
        // problem, not a DevIntern defect, so keep it out of error tracking.
        try {
          (lastError as Error & { reportToErrorTracking?: boolean }).reportToErrorTracking = false;
        } catch {
          // Frozen error object: report as before.
        }
        throw lastError;
      }

      const delay = backoffMs(attempt, baseDelay, maxDelay, jitter);

      if (verbose) {
        console.warn(
          `⚠️  Network error (${lastError.message}), retrying in ${Math.round(delay)}ms (attempt ${attempt}/${maxRetries + 1})...`,
        );
      }
      await sleep(delay);
      if (!shouldRetry()) throw lastError;
    }
  }

  throw lastError || new Error("Unexpected retry loop exit");
}
