import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fetchWithRetry, fetchWithTimeout, isRetryableNetworkError } from "./src/index.ts";

const silent = () => new Promise<Response>(() => {});
const stalledBody = () =>
  new Response(
    new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode("{")) }),
  );

/** Answers for successive requests; the last one repeats. */
let answers: (() => Response | Promise<Response>)[];
let requests: number;
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  requests = 0;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => answers[Math.min(requests++, answers.length - 1)]!(),
  });
});

afterEach(async () => {
  await server.stop(true);
});

describe("fetchWithTimeout", () => {
  test.each([
    ["never answers", silent],
    ["stalls in the body", stalledBody],
  ])("fails as a retryable network error when the server %s", async (_name, answer) => {
    answers = [answer];
    const error = await fetchWithTimeout(`${server.url}path?key=secret`, {}, 100).catch((e) => e);

    expect(error.message).toBe(`Request to ${server.url.origin} timed out after 0.1 seconds`);
    expect(isRetryableNetworkError(error)).toBe(true);
  });

  test("returns the status, headers and body", async () => {
    answers = [() => Response.json({ ok: true }, { status: 418, headers: { "x-test": "1" } })];
    const response = await fetchWithTimeout(server.url, undefined, 5000);

    expect(response.status).toBe(418);
    expect(response.headers.get("x-test")).toBe("1");
    expect(await response.json()).toEqual({ ok: true });
  });

  test("returns a response that has no body", async () => {
    answers = [() => new Response(null, { status: 204 })];
    expect((await fetchWithTimeout(server.url, {}, 5000)).status).toBe(204);
  });

  test("the caller's own signal still aborts, and is not reported as a timeout", async () => {
    answers = [silent];
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stopped by caller")), 20);

    await expect(fetchWithTimeout(server.url, { signal: controller.signal }, 5000)).rejects.toThrow(
      "stopped by caller",
    );
  });
});

describe("fetchWithRetry attemptTimeoutMs", () => {
  const retry = { maxRetries: 2, baseDelay: 1, jitter: false };

  test.each([
    ["never answered", silent],
    ["stalled in the body", stalledBody],
  ])("a retry gets a fresh timeout after an attempt that %s", async (_name, answer) => {
    // The second answer takes long enough that a shared timeout would expire.
    const slow = async () => {
      await Bun.sleep(200);
      return new Response("ok");
    };
    answers = [answer, slow];
    const response = await fetchWithRetry(server.url.href, {}, { ...retry, attemptTimeoutMs: 300 });

    expect(await response.text()).toBe("ok");
    expect(requests).toBe(2);
  });

  test("gives up after the usual number of attempts", async () => {
    answers = [silent];
    await expect(
      fetchWithRetry(server.url.href, {}, { ...retry, attemptTimeoutMs: 50 }),
    ).rejects.toThrow("timed out");
    expect(requests).toBe(3);
  });

  test("is off by default: the caller's options and response pass through untouched", async () => {
    const options = { method: "POST" };
    const response = new Response("ok");
    let received: RequestInit | undefined;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      received = init;
      return response;
    }) as unknown as typeof fetch;

    expect(await fetchWithRetry("https://example.com", options, { fetchImpl })).toBe(response);
    expect(received).toBe(options);
  });
});
