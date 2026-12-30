/**
 * A server that accepts the connection and never answers counts as
 * unreachable: the check falls back to the cached entitlement, and nothing
 * stored is removed.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Auth =
  | { status: "signed-in"; user: { id: string; accessToken: string } }
  | { status: "unavailable"; reason: string };

const signedIn: Auth = { status: "signed-in", user: { id: "user-1", accessToken: "token" } };
const unreachable: Auth = { status: "unavailable", reason: "timed out" };
let auth: Auth;
/** The status after the server refused the token and a new one was asked for. */
let authAfterRejection: Auth;

mock.module("@devintern/auth", () => ({
  getAuthStatus: async (_config: unknown, options?: { rejectedAccessToken?: string }) =>
    options?.rejectedAccessToken ? authAfterRejection : auth,
}));

const { activateWorkerTrial, checkLicense } = await import("../src/index.ts");

const originalFetch = globalThis.fetch;
const SOLO_BENEFIT = "d15d2b30-390b-45e3-8adf-b6e32080b704";
const silent = () => new Promise<Response>(() => {});

/** Answers by path; a path without one never gets a response. */
let answers: Record<string, () => Response | Promise<Response>>;
let requests: string[];
let server: ReturnType<typeof Bun.serve>;
let dir: string;
let savedEnv: Record<string, string | undefined>;
let warnSpy: ReturnType<typeof spyOn>;

const POLAR = "/v1/customer-portal/license-keys/validate";
const WEBSITE_KEY = "/api/license/validate-key";
const ACCOUNT = "/api/license/check";
const TRIAL = "/api/license/trial";

beforeEach(() => {
  auth = signedIn;
  authAfterRejection = signedIn;
  answers = {};
  requests = [];
  dir = mkdtempSync(join(tmpdir(), "license-timeout-test-"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      requests.push(pathname);
      return (answers[pathname] ?? silent)();
    },
  });
  // Every request, Polar's included, goes to the local server.
  globalThis.fetch = ((input, init) => {
    const { pathname, search } = new URL(String(input));
    return originalFetch(new URL(pathname + search, server.url), init);
  }) as typeof fetch;
  savedEnv = {
    DEVINTERN_SKIP_LICENSE_CHECK: process.env.DEVINTERN_SKIP_LICENSE_CHECK,
    LICENSE_KEY: process.env.LICENSE_KEY,
  };
  process.env.DEVINTERN_SKIP_LICENSE_CHECK = "0";
  delete process.env.LICENSE_KEY;
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  warnSpy.mockRestore();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const options = () => ({
  productKey: "devintern/code",
  requireAutomation: true,
  allowTrial: true,
  retryBaseDelayMs: 1,
  requestTimeoutMs: 100,
  supabaseConfig: {
    url: "https://x.supabase.co",
    publishableKey: "pk",
    sessionFilePath: join(dir, "session.json"),
  },
});
const cacheExists = () => existsSync(join(dir, "license-cache.json"));

describe("LICENSE_KEY with silent servers", () => {
  const check = () => checkLicense({ ...options(), licenseKey: "KEY" });

  test("falls through to devintern.com when only Polar is silent", async () => {
    answers[WEBSITE_KEY] = () => Response.json({ valid: true, benefitId: SOLO_BENEFIT });

    expect(await check()).toMatchObject({ valid: true, source: "license-key" });
    expect(requests).toEqual([POLAR, WEBSITE_KEY]);
  });

  test("uses the cached entitlement when both are silent", async () => {
    answers[POLAR] = () => Response.json({ status: "granted", benefit_id: SOLO_BENEFIT });
    expect((await check()).source).toBe("license-key");
    answers = {};

    expect(await check()).toMatchObject({
      valid: true,
      source: "grace",
      entitlementSource: "solo-automation",
    });
    expect(cacheExists()).toBe(true);
  });

  test("without a cache, reports both timeouts and does not call the key invalid", async () => {
    const result = await check();

    expect(result).toMatchObject({ valid: false, source: "license-key" });
    expect(result.message).toBe(
      "License validation failed: Polar license validation timed out after 0.1 seconds; " +
        "Request to https://devintern.com timed out after 0.1 seconds",
    );
    expect(requests).toEqual([POLAR, WEBSITE_KEY]);
  });
});

describe("account entitlement with silent servers", () => {
  const check = () => checkLicense(options());

  async function cacheEntitlement() {
    answers[ACCOUNT] = () => Response.json({ entitled: true, source: "solo-automation" });
    expect((await check()).source).toBe("entitlement");
    answers = {};
    requests = [];
  }

  test("uses the cached entitlement after every attempt timed out", async () => {
    await cacheEntitlement();

    expect(await check()).toMatchObject({ valid: true, source: "grace" });
    expect(requests).toEqual([ACCOUNT, ACCOUNT, ACCOUNT]);
    expect(cacheExists()).toBe(true);
  });

  test("without a cache, fails as retryable", async () => {
    const result = await check();

    expect(result).toMatchObject({ valid: false, source: "none", retryable: true });
    expect(result.message).toContain("timed out");
  });

  test("a retry after a timed-out attempt can succeed", async () => {
    answers[ACCOUNT] = () =>
      requests.length === 1
        ? silent()
        : Response.json({ entitled: true, source: "solo-automation" });

    expect(await check()).toMatchObject({ valid: true, source: "entitlement" });
    expect(requests).toEqual([ACCOUNT, ACCOUNT]);
  });

  test("keeps the cache when a refused token cannot be replaced", async () => {
    await cacheEntitlement();
    answers[ACCOUNT] = () => Response.json({ reason: "expired token" }, { status: 401 });
    authAfterRejection = unreachable;

    expect(await check()).toMatchObject({ valid: true, source: "grace" });
    expect(cacheExists()).toBe(true);
  });
});

describe("Worker Pilot activation with silent servers", () => {
  test("fails with the timeout after the usual attempts", async () => {
    const result = await activateWorkerTrial(options());

    expect(result).toMatchObject({ valid: false, source: "none" });
    expect(result.signInRequired).toBeUndefined();
    expect(result.message).toContain("Could not start the free Worker Pilot");
    expect(result.message).toContain("timed out");
    expect(requests).toEqual([TRIAL, TRIAL, TRIAL]);
  });

  test("an unreachable sign-in server is retryable and does not ask to sign in", async () => {
    auth = unreachable;
    const result = await activateWorkerTrial(options());

    expect(result).toMatchObject({ valid: false, retryable: true, authUnavailable: true });
    expect(result.signInRequired).toBeUndefined();
    expect(requests).toEqual([]);
  });
});
