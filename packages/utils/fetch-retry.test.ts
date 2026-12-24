import { afterEach, describe, expect, test } from "bun:test";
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
