import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getAuthenticatedUser } from "../src/index";
import { withSessionLock } from "../src/session-store";
import type { SupabaseAuthConfig } from "../src/types";

/** Fake clock, epoch seconds. */
const NOW = 2_000_000_000;
const now = () => NOW * 1000;

function jwt(name: string, exp: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: name, exp })}.c2ln`;
}

const USER = {
  id: "user-1",
  aud: "authenticated",
  email: "test@example.invalid",
  created_at: "2026-01-01T00:00:00Z",
};

/** Refresh tokens sent to the fake server, in order. */
let refreshes: string[] = [];
let refreshOk = true;
let server: ReturnType<typeof Bun.serve>;
let dir: string;
let config: SupabaseAuthConfig;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/auth/v1/user") return Response.json(USER);
      if (pathname === "/auth/v1/token") {
        const body = (await request.json()) as { refresh_token: string };
        refreshes.push(body.refresh_token);
        if (!refreshOk) {
          return Response.json(
            { code: "refresh_token_not_found", msg: "Invalid Refresh Token" },
            { status: 400 },
          );
        }
        return Response.json({
          access_token: jwt(`refreshed-${refreshes.length}`, NOW + 3600),
          refresh_token: `refresh-${refreshes.length}`,
          token_type: "bearer",
          expires_in: 3600,
          expires_at: NOW + 3600,
          user: USER,
        });
      }
      return Response.json({}, { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  refreshes = [];
  refreshOk = true;
  dir = mkdtempSync(join(tmpdir(), "session-refresh-test-"));
  config = {
    url: `http://127.0.0.1:${server.port}`,
    publishableKey: "pk",
    sessionFilePath: join(dir, "session.json"),
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSession(
  name: string,
  secondsLeft: number,
  expiresAt: number | null = NOW + secondsLeft,
): string {
  const accessToken = jwt(name, NOW + secondsLeft);
  writeFileSync(
    config.sessionFilePath,
    JSON.stringify({
      accessToken,
      refreshToken: `refresh-${name}`,
      expiresAt,
      user: { id: USER.id, email: USER.email, createdAt: USER.created_at },
    }),
  );
  return accessToken;
}

function storedSession(): { accessToken: string; refreshToken: string } {
  return JSON.parse(readFileSync(config.sessionFilePath, "utf8"));
}

describe("getAuthenticatedUser token refresh", () => {
  test("refreshes a token that expires in one second before returning it", async () => {
    const old = writeSession("old", 1);

    const user = await getAuthenticatedUser(config, { now });

    expect(refreshes).toEqual(["refresh-old"]);
    expect(user?.accessToken).not.toBe(old);
    expect(storedSession().accessToken).toBe(user!.accessToken);
    expect(storedSession().refreshToken).toBe("refresh-1");
    // No lock or temp file is left behind.
    expect(readdirSync(dir)).toEqual(["session.json"]);
  });

  test("keeps a token with 30 minutes left and leaves the file alone", async () => {
    const token = writeSession("current", 30 * 60);
    const before = readFileSync(config.sessionFilePath, "utf8");

    const user = await getAuthenticatedUser(config, { now });

    expect(user?.accessToken).toBe(token);
    expect(refreshes).toEqual([]);
    expect(readFileSync(config.sessionFilePath, "utf8")).toBe(before);
  });

  test("reads the expiry from the JWT when the file has none", async () => {
    const token = writeSession("current", 30 * 60, null);
    expect((await getAuthenticatedUser(config, { now }))?.accessToken).toBe(token);
    expect(refreshes).toEqual([]);

    writeSession("old", 60, null);
    await getAuthenticatedUser(config, { now });
    expect(refreshes).toEqual(["refresh-old"]);
  });

  test("concurrent calls share one refresh", async () => {
    writeSession("old", 1);

    const [first, second] = await Promise.all([
      getAuthenticatedUser(config, { now }),
      getAuthenticatedUser(config, { now }),
    ]);

    expect(refreshes).toHaveLength(1);
    expect(first?.accessToken).toBe(second!.accessToken);
  });

  test("uses a token another process wrote while this one waited for the lock", async () => {
    writeSession("old", 1);
    let newer = "";
    let pending: ReturnType<typeof getAuthenticatedUser> | undefined;

    await withSessionLock(config, async () => {
      pending = getAuthenticatedUser(config, { now });
      await Bun.sleep(100);
      newer = writeSession("other-process", 3600);
    });

    expect((await pending)?.accessToken).toBe(newer);
    expect(refreshes).toEqual([]);
    expect(storedSession().refreshToken).toBe("refresh-other-process");
    expect(existsSync(`${config.sessionFilePath}.lock`)).toBe(false);
  });

  test("replaces a rejected token even though it looks unexpired", async () => {
    const rejected = writeSession("current", 30 * 60);

    const user = await getAuthenticatedUser(config, { now, rejectedAccessToken: rejected });

    expect(refreshes).toEqual(["refresh-current"]);
    expect(user?.accessToken).not.toBe(rejected);
  });

  test("does not refresh again when the rejected token was already replaced", async () => {
    const token = writeSession("current", 30 * 60);

    const user = await getAuthenticatedUser(config, { now, rejectedAccessToken: "older-token" });

    expect(user?.accessToken).toBe(token);
    expect(refreshes).toEqual([]);
  });

  test("falls back to an unexpired token when the refresh fails", async () => {
    refreshOk = false;
    const token = writeSession("old", 60);

    expect((await getAuthenticatedUser(config, { now }))?.accessToken).toBe(token);
    expect(storedSession().refreshToken).toBe("refresh-old");
  });

  test("returns null when the refresh fails and the token is expired or rejected", async () => {
    refreshOk = false;
    writeSession("old", -1);
    expect(await getAuthenticatedUser(config, { now })).toBeNull();

    const rejected = writeSession("current", 30 * 60);
    expect(await getAuthenticatedUser(config, { now, rejectedAccessToken: rejected })).toBeNull();
  });
});
