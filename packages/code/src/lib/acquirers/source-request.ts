/**
 * HTTP reads of an error-monitoring provider: failures classified as
 * {@link SourceFetchError}, with a bounded retry of transient ones.
 */

import { SourceFetchError } from "./source-fetch";

/** Extra attempts after the first for transient network/5xx failures. */
const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
/**
 * Hard cap on a single HTTP request. A peer that accepts the connection but
 * never sends a response would otherwise leave the request, and with it the
 * whole poll tick, pending forever.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Hard cap on the wall-clock time of one fetch, requests plus retry sleeps.
 * The sleep budget alone cannot bound a read because a single attempt can
 * consume an arbitrary amount of time before the response headers arrive.
 */
const MAX_TOTAL_FETCH_DURATION_MS = 15_000;
/**
 * Total time one fetch may spend sleeping between retries. The budget covers
 * the whole retry loop, not each sleep, so an upstream outage carrying a long
 * Retry-After cannot stall polling or delay worker startup. A server hint that
 * does not fit the remaining budget ends retries instead of being shortened,
 * because sending the next request before the hint expires would prolong
 * throttling.
 */
const MAX_TOTAL_RETRY_WAIT_MS = 4_000;
const BASE_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 2_000;

/** Transport settings every provider client accepts. */
export interface SourceRequestTuning {
  fetchImpl?: typeof fetch;
  /** Extra attempts after the first for transient failures (default 2). */
  maxRetries?: number;
  /** Hard per-request timeout in milliseconds (default 10s). */
  requestTimeoutMs?: number;
  /** Hard wall-clock cap for one fetch including retries (default 15s). */
  maxTotalDurationMs?: number;
  /** Sleep override so tests can avoid real backoff waits. */
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface SourceRequesterOptions extends SourceRequestTuning {
  /** Provider name used in failure messages, such as `Sentry`. */
  vendor: string;
  /** Asked before every attempt, because integration tokens expire. */
  authToken: () => Promise<string>;
  /** Failure message for a 401 or 403. */
  describeAuthFailure: (status: 401 | 403) => string;
  /** Wait a throttled or failing response asks for (default: `Retry-After`). */
  retryAfterMs?: (response: Response) => number | undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when a fetch rejection was caused by our own abort timeout. */
export function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** Exponential backoff with jitter, or the exact server hint when present. */
function retryDelayMs(attempt: number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  const ceiling = Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
  return ceiling + Math.random() * ceiling * 0.5;
}

/** Interpret a `Retry-After` header as milliseconds, when the server sent one. */
export function parseRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

export class SourceRequester {
  readonly fetchImpl: typeof fetch;
  readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxTotalDurationMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly retryAfterMs: (response: Response) => number | undefined;

  constructor(private readonly options: SourceRequesterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxTotalDurationMs = Math.max(
      1,
      options.maxTotalDurationMs ?? MAX_TOTAL_FETCH_DURATION_MS,
    );
    this.sleepImpl = options.sleepImpl ?? sleep;
    this.retryAfterMs = options.retryAfterMs ?? parseRetryAfterMs;
  }

  /** {@link request}, with the body read as JSON. The caller parses its shape. */
  async requestJson(url: string, init?: { method: string; body: string }): Promise<unknown> {
    const response = await this.request(url, init);
    try {
      return await response.json();
    } catch (error) {
      throw new SourceFetchError(
        "unreadable",
        `${this.options.vendor} returned an unreadable response for ${url}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Send a read, retrying transient network/5xx failures a bounded number of
   * times inside a single overall wait budget. Auth and rate-limit responses
   * are classified immediately so the acquirer can keep its durable backoff
   * behavior.
   *
   * Every attempt carries an abort timeout and the loop also has a wall-clock
   * deadline, so a peer that accepts the connection and never responds cannot
   * leave the tick (and the acquirer's `busy` flag) pending forever.
   */
  async request(url: string, init?: { method: string; body: string }): Promise<Response> {
    const { vendor } = this.options;
    const deadline = Date.now() + this.maxTotalDurationMs;
    let spentWaitMs = 0;
    /**
     * Reserve the next sleep from the leftover budget. `undefined` means the
     * budget is gone and retrying would only delay the failure. A server hint
     * (`mustHonor`) that is longer than the remaining budget also returns
     * `undefined`: sleeping only part of it would retry too early.
     */
    const takeWaitBudget = (candidate: number, mustHonor = false): number | undefined => {
      const remaining = Math.min(MAX_TOTAL_RETRY_WAIT_MS - spentWaitMs, deadline - Date.now());
      if (remaining <= 0) return undefined;
      if (mustHonor && candidate > remaining) return undefined;
      const wait = Math.min(candidate, remaining);
      spentWaitMs += wait;
      return wait;
    };

    for (let attempt = 0; ; attempt++) {
      // Outside the request's try: a credential failure is already classified.
      const token = await this.options.authToken();
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new SourceFetchError(
          "unreadable",
          `${vendor} request timed out after ${this.maxTotalDurationMs}ms for ${url}`,
        );
      }
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          ...init,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(Math.min(this.requestTimeoutMs, remainingMs)),
        });
      } catch (error) {
        const wait = attempt >= this.maxRetries ? undefined : takeWaitBudget(retryDelayMs(attempt));
        if (wait === undefined) {
          throw new SourceFetchError("unreadable", this.describeRequestFailure(error, url));
        }
        await this.sleepImpl(wait);
        continue;
      }

      if (response.ok) return response;
      const retryAfterMs = this.retryableWait(response, url);
      const wait =
        attempt >= this.maxRetries
          ? undefined
          : takeWaitBudget(retryDelayMs(attempt, retryAfterMs), retryAfterMs !== undefined);
      if (wait === undefined) throw this.apiError(response, url);
      await this.sleepImpl(wait);
    }
  }

  /**
   * The wait a 5xx response asks for, if any.
   *
   * @throws {SourceFetchError} for any other failed response, which is final
   */
  private retryableWait(response: Response, url: string): number | undefined {
    const { status } = response;
    if (status === 401 || status === 403) {
      throw new SourceFetchError("auth-failed", this.options.describeAuthFailure(status), {
        httpStatus: status,
      });
    }
    if (status === 429) {
      throw new SourceFetchError(
        "rate-limited",
        `${this.options.vendor} rate-limited the request (HTTP 429) for ${url}`,
        { retryAfterMs: this.retryAfterMs(response), httpStatus: status },
      );
    }
    if (status < 500 || status > 599) throw this.apiError(response, url);
    return this.retryAfterMs(response);
  }

  private apiError(response: Response, url: string): SourceFetchError {
    return new SourceFetchError(
      "unreadable",
      `${this.options.vendor} API error (HTTP ${response.status}) for ${url}`,
      { httpStatus: response.status },
    );
  }

  /** Render a failed attempt, naming a timeout instead of a bare abort. */
  private describeRequestFailure(error: unknown, url: string): string {
    const { vendor } = this.options;
    if (isTimeoutError(error)) {
      return `${vendor} request timed out after ${this.requestTimeoutMs}ms for ${url}`;
    }
    return `${vendor} request failed for ${url}: ${(error as Error).message}`;
  }
}
