import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getAuthenticatedUser, getAuthStatus } from "../src/index";
import type { SupabaseAuthConfig } from "../src/types";

const USER = { id: "user-1", aud: "authenticated", email: "test@example.invalid" };

/** What the fake auth server answers per endpoint; `null` means success. */
let tokenFailure: (() => Response | Promise<Response>) | null = null;
let userFailure: (() => Response | Promise<Response>) | null = null;
let server: ReturnType<typeof Bun.serve>;
let dir: string;
let config: SupabaseAuthConfig;

const serverError = () => Response.json({ msg: "upstream down" }, { status: 503 });
const gatewayPage = () => new Response("<html>bad gateway</html>", { status: 502 });
/** Accepts the request and never answers. */
const silent = () => new Promise<Response>(() => {});
/** Sends a refusal's status and headers, then never finishes the body. */
const stalledRefusal = () =>
  new Response(
    new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode("{")) }),
    { status: 401, headers: { "content-type": "application/json" } },
  );
const invalidGrant = () =>
  Response.json({ error: "invalid_grant", error_description: "Invalid" }, { status: 400 });

/**
 * supabase-js retries a failed refresh with backoff for about 30 seconds.
 * Moving the clock past that window on each attempt ends it after one.
 */
let clockOffset = 0;
let clock: ReturnType<typeof spyOn>;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/auth/v1/user") return userFailure?.() ?? Response.json(USER);
      clockOffset += 60_000;
      return tokenFailure?.() ?? Response.json({}, { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  tokenFailure = null;
  userFailure = null;
  const realNow = Date.now.bind(Date);
  clock = spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  dir = mkdtempSync(join(tmpdir(), "auth-status-test-"));
  config = {
    url: `http://127.0.0.1:${server.port}`,
    publishableKey: "pk",
    sessionFilePath: join(dir, "session.json"),
  };
});

afterEach(() => {
  clock.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

/** Store a session whose access token expires `secondsLeft` from now. */
function writeSession(secondsLeft: number): void {
  const expiresAt = Math.floor(Date.now() / 1000) + secondsLeft;
  writeFileSync(
    config.sessionFilePath,
    JSON.stringify({
      accessToken: "header.payload.signature",
      refreshToken: "refresh-1",
      expiresAt,
      user: { id: USER.id, email: USER.email, createdAt: null },
    }),
  );
}

describe("getAuthStatus", () => {
  test("no stored session is signed out", async () => {
    expect(await getAuthStatus(config)).toEqual({ status: "signed-out" });
  });

  test("a working session is signed in", async () => {
    writeSession(3600);
    expect(await getAuthStatus(config)).toMatchObject({
      status: "signed-in",
      user: { id: USER.id },
    });
  });

  test.each([
    ["a 503", serverError],
    ["a gateway error page", gatewayPage],
  ])("an expired token whose refresh gets %s is unavailable", async (_name, failure) => {
    writeSession(-60);
    tokenFailure = failure;

    expect((await getAuthStatus(config)).status).toBe("unavailable");
    expect(await getAuthenticatedUser(config)).toBeNull();
  });

  test.each([
    ["a 503", serverError],
    ["a 500 with an error code", () => Response.json({ code: "unexpected" }, { status: 507 })],
  ])("a user lookup that gets %s is unavailable", async (_name, failure) => {
    writeSession(3600);
    userFailure = failure;

    expect((await getAuthStatus(config)).status).toBe("unavailable");
    expect(await getAuthenticatedUser(config)).toBeNull();
  });

  test("a server that cannot be connected to is unavailable", async () => {
    writeSession(3600);
    // Nothing listens on port 1.
    const status = await getAuthStatus({ ...config, url: "http://127.0.0.1:1" });
    expect(status.status).toBe("unavailable");
  });

  test.each([
    ["never answers", silent],
    ["stalls while refusing", stalledRefusal],
  ])("a user lookup is unavailable when the server %s", async (_name, failure) => {
    writeSession(3600);
    const stored = readFileSync(config.sessionFilePath, "utf8");
    userFailure = failure;

    expect(await getAuthStatus({ ...config, requestTimeoutMs: 100 })).toEqual({
      status: "unavailable",
      reason: `Request to ${config.url} timed out after 0.1 seconds`,
    });
    expect(readFileSync(config.sessionFilePath, "utf8")).toBe(stored);
  });

  test.each([
    ["never answers", silent],
    ["stalls while refusing", stalledRefusal],
  ])("a refresh is unavailable when the server %s, and frees the lock", async (_name, failure) => {
    writeSession(-60);
    const stored = readFileSync(config.sessionFilePath, "utf8");
    tokenFailure = failure;

    const status = await getAuthStatus({ ...config, requestTimeoutMs: 100 });

    expect(status.status).toBe("unavailable");
    expect(readFileSync(config.sessionFilePath, "utf8")).toBe(stored);
    expect(existsSync(`${config.sessionFilePath}.lock`)).toBe(false);
  });

  test("a rejected refresh token is signed out", async () => {
    writeSession(-60);
    tokenFailure = invalidGrant;
    expect(await getAuthStatus(config)).toEqual({ status: "signed-out" });
  });

  test("a user the server no longer knows is signed out", async () => {
    writeSession(3600);
    userFailure = () => Response.json({ msg: "User not found" }, { status: 404 });
    expect(await getAuthStatus(config)).toEqual({ status: "signed-out" });
  });

  test("an unexpired token still works when only the refresh is unavailable", async () => {
    writeSession(4 * 60);
    tokenFailure = serverError;
    expect((await getAuthStatus(config)).status).toBe("signed-in");
  });
});
