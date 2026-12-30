import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { fetchWithRetry } from "./src/fetch-retry.ts";

const originalFetch = globalThis.fetch;
const originalMaxRetries = process.env.DEVINTERN_FETCH_MAX_RETRIES;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalMaxRetries === undefined) {
    delete process.env.DEVINTERN_FETCH_MAX_RETRIES;
  } else {
    process.env.DEVINTERN_FETCH_MAX_RETRIES = originalMaxRetries;
  }
});

describe("fetchWithRetry", () => {
  test("marks an exhausted network failure as not reportable", async () => {
    globalThis.fetch = async () => {
      throw new TypeError("Unable to connect. Is the computer able to access the url?");
    };

    const error = await fetchWithRetry(
      "https://example.com/down",
      {},
      { maxRetries: 1, baseDelay: 1, jitter: false },
    ).catch((e) => e);

    expect(error).toBeInstanceOf(TypeError);
    expect(error.reportToErrorTracking).toBe(false);
  });

  test("returns successful response on first attempt", async () => {
    globalThis.fetch = async () => new Response("ok", { status: 200 });

    const response = await fetchWithRetry("https://example.com/test");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  test.each(["status", "network"])(
    "shouldRetry stops a repeat after the backoff: %s",
    async (kind) => {
      let attempts = 0;
      const result = await fetchWithRetry(
        "https://example.com/stop",
        {},
        {
          baseDelay: 1,
          jitter: false,
          shouldRetry: () => attempts < 2,
          fetchImpl: (async () => {
            attempts++;
            if (kind === "network") throw new TypeError("fetch failed");
            return new Response("busy", { status: 503 });
          }) as unknown as typeof fetch,
        },
      ).catch((error: Error) => error);

      expect(attempts).toBe(2);
      if (kind === "network") expect((result as Error).message).toBe("fetch failed");
      else expect((result as Response).status).toBe(503);
    },
  );

  test("retries retryable HTTP status codes", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts < 2) {
        return new Response("busy", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    };

    const response = await fetchWithRetry(
      "https://example.com/retry",
      {},
      { maxRetries: 2, baseDelay: 1, jitter: false },
    );

    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });

  test("does not retry non-retryable HTTP status codes", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      return new Response("bad request", { status: 400 });
    };

    const response = await fetchWithRetry("https://example.com/bad");
    expect(response.status).toBe(400);
    expect(attempts).toBe(1);
  });

  test("retries retryable network errors", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts < 2) {
        throw new Error("socket hang up");
      }
      return new Response("ok", { status: 200 });
    };

    const response = await fetchWithRetry(
      "https://example.com/network",
      {},
      { maxRetries: 2, baseDelay: 1, jitter: false },
    );

    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });

  test("retries curl-style DNS/connect failures", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error("Failed to connect to github.com: Was there a typo in the url or port?");
      }
      return new Response("ok", { status: 200 });
    };

    const response = await fetchWithRetry(
      "https://example.com/dns",
      {},
      { maxRetries: 2, baseDelay: 1, jitter: false },
    );

    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });

  test("retries generic fetch failures and timeouts", async () => {
    for (const message of ["fetch failed", "request timed out after 5000ms"]) {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts === 1) {
          throw new Error(message);
        }
        return new Response("ok", { status: 200 });
      };

      const response = await fetchWithRetry(
        "https://example.com/generic",
        {},
        { maxRetries: 2, baseDelay: 1, jitter: false },
      );

      expect(response.status).toBe(200);
      expect(attempts).toBe(2);
    }
  });

  test("retries Bun's 'Unable to connect' TypeError from unreachable hosts", async () => {
    // Exact error from DEVINTERN-6: Bun's fetch rejects with this TypeError
    // when a TCP connection fails (closed port, firewall, VPN), so it must
    // be classified as transient.
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts === 1) {
        throw new TypeError("Unable to connect. Is the computer able to access the url?");
      }
      return new Response("ok", { status: 200 });
    };

    const response = await fetchWithRetry(
      "http://127.0.0.1:1/unreachable",
      {},
      { maxRetries: 2, baseDelay: 1, jitter: false },
    );

    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });

  test("rethrows Bun's 'Unable to connect' TypeError after retries are exhausted", async () => {
    // This is the failure path that reaches the CLI's top-level error
    // handlers (and, without SENTRY_DISABLED, production Sentry).
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw new TypeError("Unable to connect. Is the computer able to access the url?");
    };

    await expect(
      fetchWithRetry(
        "http://127.0.0.1:1/unreachable",
        {},
        { maxRetries: 1, baseDelay: 1, jitter: false },
      ),
    ).rejects.toThrow(TypeError);
    expect(attempts).toBe(2);
  });

  test("throws immediately on non-retryable network errors", async () => {
    globalThis.fetch = async () => {
      throw new Error("invalid url format");
    };

    await expect(fetchWithRetry("https://example.com/fail")).rejects.toThrow("invalid url format");
  });

  test("DEVINTERN_FETCH_MAX_RETRIES=0 skips backoff retries", async () => {
    process.env.DEVINTERN_FETCH_MAX_RETRIES = "0";
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw new Error("ECONNREFUSED");
    };

    await expect(fetchWithRetry("http://127.0.0.1:1")).rejects.toThrow("ECONNREFUSED");
    expect(attempts).toBe(1);
  });

  test("does not log retry messages when verbose is false", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts < 2) {
        return new Response("busy", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    };

    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => logs.push(args.join(" "));
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await fetchWithRetry(
        "https://example.com/retry",
        {},
        { maxRetries: 2, baseDelay: 1, jitter: false, verbose: false },
      );
      expect(logs).toEqual([]);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });

  test("logs retry messages when verbose is true", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts < 2) {
        return new Response("busy", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    };

    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => logs.push(args.join(" "));
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await fetchWithRetry(
        "https://example.com/retry",
        {},
        { maxRetries: 2, baseDelay: 1, jitter: false, verbose: true },
      );
      expect(logs.some((l) => l.includes("HTTP 503"))).toBe(true);
      expect(logs.some((l) => l.includes("succeeded on attempt"))).toBe(true);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });
});

describe("fetchWithRetry Retry-After", () => {
  const MAX_TIMER_MS = 2 ** 31 - 1;

  /** Answer 429 with `header` once, then 200; timers are recorded and fire at once. */
  async function run(
    header: string | undefined,
    options: NonNullable<Parameters<typeof fetchWithRetry>[2]> = {},
  ) {
    let requests = 0;
    const waits: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      ms?: number,
    ) => {
      waits.push(ms);
      return realSetTimeout(callback, 0);
    }) as typeof setTimeout);
    try {
      const response = await fetchWithRetry(
        "https://example.com/limited",
        {},
        {
          baseDelay: 7,
          jitter: false,
          fetchImpl: (async () => {
            requests++;
            if (requests > 1) return new Response("ok");
            return new Response("slow down", {
              status: 429,
              headers: header === undefined ? {} : { "Retry-After": header },
            });
          }) as unknown as typeof fetch,
          ...options,
        },
      );
      return { status: response.status, body: await response.text(), requests, waits };
    } finally {
      timer.mockRestore();
    }
  }

  test("really waits for a header within the limit", async () => {
    let requests = 0;
    const startedAt = performance.now();
    const response = await fetchWithRetry(
      "https://example.com/limited",
      {},
      {
        baseDelay: 1,
        jitter: false,
        maxRetryAfterMs: 100,
        fetchImpl: (async () =>
          ++requests > 1
            ? new Response("ok")
            : new Response("", {
                status: 429,
                headers: { "Retry-After": "0.05" },
              })) as unknown as typeof fetch,
      },
    );
    expect(response.status).toBe(200);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(45);
  });

  test.each([
    ["0", 0],
    ["2", 2_000],
    ["60", 60_000],
  ])("honors %s seconds, up to the default limit", async (header, wait) => {
    // maxDelay limits only the computed backoff.
    expect(await run(header, { maxDelay: 10 })).toMatchObject({
      status: 200,
      requests: 2,
      waits: [wait],
    });
  });

  test("honors an HTTP date within the limit", async () => {
    const result = await run(new Date(Date.now() + 30_000).toUTCString());
    expect(result).toMatchObject({ status: 200, requests: 2 });
    expect(result.waits).toHaveLength(1);
    // The header has whole seconds, so up to one is lost.
    expect(result.waits[0]).toBeGreaterThan(25_000);
    expect(result.waits[0]).toBeLessThanOrEqual(30_000);
  });

  test.each([
    ["one second over the limit", "61"],
    ["an hour", "3600"],
    ["more than a timer can hold", "99999999"],
    ["more than a number can hold", "9".repeat(400)],
    ["a distant HTTP date", "Fri, 31 Dec 9999 23:59:59 GMT"],
  ])("returns the response after one request for %s", async (_name, header) => {
    expect(await run(header)).toEqual({
      status: 429,
      body: "slow down",
      requests: 1,
      waits: [],
    });
  });

  test.each([
    ["missing", undefined],
    ["unparsable", "soon"],
    ["number with trailing text", "5 minutes please"],
    ["negative", "-5"],
    ["negative that looks like a future year", "-2090"],
    ["past HTTP date", "Wed, 21 Oct 2015 07:28:00 GMT"],
  ])("falls back to the backoff: %s", async (_name, header) => {
    expect(await run(header)).toMatchObject({ status: 200, requests: 2, waits: [7] });
  });

  test("maxRetryAfterMs changes the limit in both directions", async () => {
    expect(await run("2", { maxRetryAfterMs: 1_000 })).toMatchObject({ status: 429, waits: [] });
    expect(await run("120", { maxRetryAfterMs: 120_000 })).toMatchObject({
      status: 200,
      waits: [120_000],
    });
  });

  test("no option starts a timer above the 32-bit limit", async () => {
    expect(await run("99999999", { maxRetryAfterMs: Infinity })).toMatchObject({
      status: 429,
      requests: 1,
      waits: [],
    });
    expect(await run(undefined, { baseDelay: MAX_TIMER_MS * 2, maxDelay: Infinity })).toMatchObject(
      { status: 200, waits: [MAX_TIMER_MS] },
    );
  });
});
