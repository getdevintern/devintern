import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { completePendingLogin, loginWithEmail, loginWithOAuth, startPendingLogin } from "../src/index";
import { hashConfirmationCode } from "../src/hand-off";
import {
  PENDING_LOGIN_TTL_MS,
  PendingLoginError,
  parsePendingLogin,
  pastedAddressMismatch,
  pendingLoginPath,
  readPendingLogin,
  writePendingLogin,
} from "../src/pending-login";
import type { PendingLogin } from "../src/pending-login";
import type { SupabaseAuthConfig } from "../src/types";

/** Minimal GoTrue stand-in: email OTP and the PKCE token exchange. */
interface FakeRequest {
  path: string;
  body: Record<string, unknown>;
}
let requests: FakeRequest[] = [];
let exchangeOk = true;
/** Accept the token exchange and never answer it. */
let exchangeSilent = false;
/** Results the browser left on the devintern.com hand-off page, by id. */
let handOffs = new Map<string, { code: string } | { error: string }>();
let pickups: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (url.pathname.startsWith("/api/cli-auth/")) {
        // devintern.com pickup stand-in: hand each result out once.
        const id = url.pathname.slice("/api/cli-auth/".length);
        pickups.push(id);
        const result = handOffs.get(id);
        if (!result) return Response.json({ status: "pending" }, { status: 202 });
        handOffs.delete(id);
        return Response.json(
          "code" in result ? { status: "complete", ...result } : { status: "error", ...result },
        );
      }
      requests.push({ path: `${url.pathname}${url.search}`, body });
      if (url.pathname === "/auth/v1/otp") return Response.json({});
      if (url.pathname === "/auth/v1/token") {
        if (exchangeSilent) return new Promise<Response>(() => {});
        if (!exchangeOk) {
          return Response.json(
            { code: "flow_state_not_found", msg: "invalid flow state, no valid flow state found" },
            { status: 404 },
          );
        }
        return Response.json({
          access_token: "fake-access",
          refresh_token: "fake-refresh",
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: {
            id: "user-1",
            aud: "authenticated",
            email: "me@example.com",
            created_at: "2026-01-01T00:00:00Z",
            app_metadata: {},
            user_metadata: {},
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

let dir: string;
let config: SupabaseAuthConfig;
/** Pending-login options pointing the hand-off at the fake server. */
let H: { handOff: { callbackUrl: string; pickupUrl: string; intervalMs: number } };

beforeEach(() => {
  requests = [];
  exchangeOk = true;
  exchangeSilent = false;
  handOffs = new Map();
  pickups = [];
  H = {
    handOff: {
      callbackUrl: `https://devintern.example/auth/cli-callback`,
      pickupUrl: `http://127.0.0.1:${server.port}/api/cli-auth`,
      intervalMs: 5,
    },
  };
  dir = mkdtempSync(join(tmpdir(), "auth-pending-"));
  config = {
    url: `http://127.0.0.1:${server.port}`,
    publishableKey: "pk",
    sessionFilePath: join(dir, "state", ".auth-session.json"),
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Redirect of a sign-in an older CLI started. */
const CALLBACK = "http://127.0.0.1:17865/auth/callback";

/** The pending sign-in's redirect, as saved. */
function pendingRedirect(): string {
  return parsePendingLogin(readFileSync(pendingLoginPath(config), "utf8"))!.redirectTo;
}

/** The address the browser lands on for the pending sign-in, with `query` added. */
function landed(query: string): string {
  return `${pendingRedirect()}&${query}`;
}

/** The hand-off id of the pending sign-in. */
function pendingId(): string {
  return new URL(pendingRedirect()).searchParams.get("id")!;
}

describe("startPendingLogin", () => {
  test("OAuth: returns the provider URL and saves an owner-only pending file", async () => {
    const started = await startPendingLogin(config, { method: "github" }, H);
    expect(started.method).toBe("github");
    expect(started.redirectTo).toMatch(
      /^https:\/\/devintern\.example\/auth\/cli-callback\?id=[A-Za-z0-9_-]{43}&confirm=[A-Za-z0-9_-]{43}$/,
    );
    const id = new URL(started.redirectTo).searchParams.get("id")!;
    expect(new URL(started.redirectTo).searchParams.get("confirm")).toBe(
      hashConfirmationCode(id, started.confirmationCode),
    );
    const url = new URL(started.url!);
    expect(url.pathname).toBe("/auth/v1/authorize");
    expect(url.searchParams.get("provider")).toBe("github");
    expect(url.searchParams.get("redirect_to")).toBe(started.redirectTo);
    expect(url.searchParams.get("code_challenge_method")).toBe("s256");
    // No network call is needed to build an OAuth URL.
    expect(requests).toEqual([]);

    const path = pendingLoginPath(config);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const saved = parsePendingLogin(readFileSync(path, "utf8"))!;
    expect(saved.method).toBe("github");
    expect(saved.redirectTo).toBe(started.redirectTo);
    expect(saved.confirmationCode).toBe(started.confirmationCode);
    expect(saved.codeVerifier.length).toBeGreaterThan(20);
    // The challenge in the URL is derived from the saved verifier, not the verifier itself.
    expect(url.searchParams.get("code_challenge")).not.toBe(saved.codeVerifier);
    expect(Date.parse(started.expiresAt) - Date.parse(saved.createdAt)).toBe(PENDING_LOGIN_TTL_MS);
  });

  test("email: returns the devintern.com page with the saved verifier's challenge and sends nothing", async () => {
    const started = await startPendingLogin(
      config,
      { method: "email", email: "me@example.com" },
      H,
    );
    expect(started.email).toBe("me@example.com");
    const url = new URL(started.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://devintern.com/auth/cli-email");
    expect(url.searchParams.get("redirect_to")).toBe(started.redirectTo);
    expect(url.searchParams.get("email")).toBe("me@example.com");
    const saved = parsePendingLogin(readFileSync(pendingLoginPath(config), "utf8"))!;
    expect(saved.url).toBe(started.url);
    const challenge = createHash("sha256").update(saved.codeVerifier).digest("base64url");
    expect(url.searchParams.get("challenge")).toBe(challenge);
    // The page asks Supabase for the link; the CLI makes no request.
    expect(requests).toEqual([]);
  });

  test("email without an address starts too; the page asks for it", async () => {
    const started = await startPendingLogin(config, { method: "email" }, H);
    expect(new URL(started.url).searchParams.has("email")).toBe(false);
    expect(started.email).toBeUndefined();
    expect(existsSync(pendingLoginPath(config))).toBe(true);
  });

  test("a new start replaces the earlier pending sign-in", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const first = readFileSync(pendingLoginPath(config), "utf8");
    await startPendingLogin(config, { method: "google" }, H);
    const second = parsePendingLogin(readFileSync(pendingLoginPath(config), "utf8"))!;
    expect(second.method).toBe("google");
    expect(second.codeVerifier).not.toBe(parsePendingLogin(first)!.codeVerifier);
  });

  test("starting the same method again reuses the waiting sign-in and its address", async () => {
    const start = Date.parse("2026-11-26T10:00:00Z");
    const first = await startPendingLogin(
      config,
      { method: "github" },
      { ...H, now: () => start },
    );
    const saved = readFileSync(pendingLoginPath(config), "utf8");
    const again = await startPendingLogin(
      config,
      { method: "github" },
      { ...H, now: () => start + 60_000 },
    );
    // Includes the confirmation code already shown.
    expect(again).toEqual({ ...first, reused: true });
    // The verifier behind the shown address is untouched, so it still completes.
    expect(readFileSync(pendingLoginPath(config), "utf8")).toBe(saved);
  });

  test("a waiting sign-in close to expiry, or `fresh`, starts a new one", async () => {
    const start = Date.parse("2026-11-26T10:00:00Z");
    const first = await startPendingLogin(
      config,
      { method: "github" },
      { ...H, now: () => start },
    );
    const late = await startPendingLogin(
      config,
      { method: "github" },
      { ...H, now: () => start + PENDING_LOGIN_TTL_MS - 60_000 },
    );
    expect(late.reused).toBeUndefined();
    expect(late.url).not.toBe(first.url);
    const fresh = await startPendingLogin(
      config,
      { method: "github" },
      { ...H, now: () => start + PENDING_LOGIN_TTL_MS - 50_000, fresh: true },
    );
    expect(fresh.reused).toBeUndefined();
    expect(fresh.url).not.toBe(late.url);
  });

  test("a waiting sign-in without a confirmation code is replaced", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const path = pendingLoginPath(config);
    const { confirmationCode: _, ...older } = parsePendingLogin(readFileSync(path, "utf8"))!;
    writeFileSync(path, JSON.stringify(older));
    const next = await startPendingLogin(config, { method: "github" }, H);
    expect(next.reused).toBeUndefined();
    expect(next.confirmationCode).toBeTruthy();
  });

  test("email reuse needs the same address and returns the same page", async () => {
    const first = await startPendingLogin(
      config,
      { method: "email", email: "me@example.com" },
      H,
    );
    const again = await startPendingLogin(
      config,
      { method: "email", email: "me@example.com" },
      H,
    );
    expect(again.reused).toBe(true);
    expect(again.url).toBe(first.url);
    const other = await startPendingLogin(
      config,
      { method: "email", email: "you@example.com" },
      H,
    );
    expect(other.reused).toBeUndefined();
    expect(other.url).not.toBe(first.url);
  });
});

describe("completePendingLogin", () => {
  test("without an address it waits for the browser and collects the code from devintern.com", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const verifier = parsePendingLogin(readFileSync(pendingLoginPath(config), "utf8"))!.codeVerifier;
    const id = pendingId();
    // The browser finishes a moment after the CLI starts waiting.
    setTimeout(() => handOffs.set(id, { code: "handed-off" }), 30);
    const user = await completePendingLogin(config, undefined, H);
    expect(user).toMatchObject({ id: "user-1" });
    expect(pickups.length).toBeGreaterThan(1);
    expect(pickups.every((p) => p === id)).toBe(true);
    const token = requests.find((r) => r.path.startsWith("/auth/v1/token"))!;
    expect(token.body).toEqual({ auth_code: "handed-off", code_verifier: verifier });
    expect(existsSync(pendingLoginPath(config))).toBe(false);
  });

  test("waiting ends with not-finished and keeps the sign-in for another try", async () => {
    const started = await startPendingLogin(config, { method: "github" }, H);
    const error = await completePendingLogin(config, undefined, {
      ...H,
      waitMs: 40,
      completeCommand: "devintern worker login --complete",
    }).catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("not-finished");
    expect((error as Error).message).toContain("devintern worker login --complete");
    expect((error as Error).message).toContain(started.confirmationCode);
    expect(existsSync(pendingLoginPath(config))).toBe(true);
    expect(requests).toEqual([]);
  });

  test("a provider error handed off ends the pending sign-in", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    handOffs.set(pendingId(), { error: "User denied" });
    const error = await completePendingLogin(config, undefined, H).catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("oauth-error");
    expect((error as Error).message).toContain("User denied");
    expect(existsSync(pendingLoginPath(config))).toBe(false);
  });

  test("a sign-in an older CLI started (127.0.0.1) needs the pasted address", async () => {
    const now = Date.now();
    const legacy: PendingLogin = {
      version: 1,
      method: "github",
      redirectTo: CALLBACK,
      url: "https://supabase.example/authorize",
      codeVerifier: "verifier-value",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    };
    await writePendingLogin(pendingLoginPath(config), legacy);
    const error = await completePendingLogin(config, undefined, H).catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("bad-address");
    // It is not reused either: a new start gets a hand-off redirect.
    const started = await startPendingLogin(config, { method: "github" }, H);
    expect(started.reused).toBeUndefined();
    expect(started.redirectTo).toStartWith(H.handOff.callbackUrl);
  });

  test("email: the emailed link's code is exchanged with the CLI's own verifier", async () => {
    await startPendingLogin(config, { method: "email" }, H);
    const verifier = parsePendingLogin(readFileSync(pendingLoginPath(config), "utf8"))!.codeVerifier;
    await completePendingLogin(config, landed("code=from-email"));
    const token = requests.find((r) => r.path.startsWith("/auth/v1/token"))!;
    expect(token.body).toEqual({ auth_code: "from-email", code_verifier: verifier });
  });

  test("exchanges the code with the saved verifier, saves the session, deletes the pending file", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const verifier = parsePendingLogin(readFileSync(pendingLoginPath(config), "utf8"))!.codeVerifier;
    const user = await completePendingLogin(config, landed("code=abc-123"));
    expect(user).toMatchObject({ id: "user-1", email: "me@example.com" });

    const token = requests.find((r) => r.path.startsWith("/auth/v1/token"))!;
    expect(token.path).toContain("grant_type=pkce");
    expect(token.body).toEqual({ auth_code: "abc-123", code_verifier: verifier });

    const session = JSON.parse(readFileSync(config.sessionFilePath, "utf8"));
    expect(session).toMatchObject({
      accessToken: "fake-access",
      refreshToken: "fake-refresh",
      user: { id: "user-1", email: "me@example.com" },
    });
    expect(existsSync(pendingLoginPath(config))).toBe(false);
  });

  test("a bare code= query works too", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    await completePendingLogin(config, "code=abc-123");
    expect(existsSync(config.sessionFilePath)).toBe(true);
  });

  test("nothing pending", async () => {
    const error = await completePendingLogin(config, `${CALLBACK}?code=x`, {
      startCommand: "devintern worker login github --no-wait",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PendingLoginError);
    expect((error as PendingLoginError).code).toBe("missing");
    expect((error as Error).message).toContain("devintern worker login github --no-wait");
    expect(requests).toEqual([]);
  });

  test("expired: refused, the file is deleted, and no exchange is attempted", async () => {
    const start = Date.now();
    await startPendingLogin(config, { method: "github" }, { ...H, now: () => start });
    const error = await completePendingLogin(config, landed("code=x"), {
      now: () => start + PENDING_LOGIN_TTL_MS + 1,
    }).catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("expired");
    expect(existsSync(pendingLoginPath(config))).toBe(false);
    expect(requests).toEqual([]);
  });

  test("an address from another sign-in (another id) is refused and the pending file kept", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const error = await completePendingLogin(
      config,
      `${H.handOff.callbackUrl}?id=${"x".repeat(43)}&code=x`,
    ).catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("mismatch");
    expect((error as Error).message).toContain(pendingRedirect());
    expect(existsSync(pendingLoginPath(config))).toBe(true);
    expect(requests).toEqual([]);
  });

  test("text that is not an address is refused and the pending file kept", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const error = await completePendingLogin(config, "hello").catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("bad-address");
    expect(existsSync(pendingLoginPath(config))).toBe(true);
  });

  test("an OAuth error address ends the pending sign-in", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const error = await completePendingLogin(
      config,
      landed("error=access_denied&error_description=User+denied"),
    ).catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("oauth-error");
    expect((error as Error).message).toContain("User denied");
    expect(existsSync(pendingLoginPath(config))).toBe(false);
  });

  test("a code the server rejects fails cleanly; no session is written", async () => {
    exchangeOk = false;
    await startPendingLogin(config, { method: "github" }, H);
    const error = await completePendingLogin(config, landed("code=bogus")).catch(
      (e: unknown) => e,
    );
    expect((error as PendingLoginError).code).toBe("exchange-failed");
    expect((error as Error).message).toContain("invalid flow state");
    expect(existsSync(config.sessionFilePath)).toBe(false);
  });

  test("an exchange the server never answers fails within the limit and can be retried", async () => {
    await startPendingLogin(config, { method: "github" }, H);
    const saved = readFileSync(pendingLoginPath(config), "utf8");
    exchangeSilent = true;
    const startedAt = performance.now();
    const error = await completePendingLogin(
      { ...config, requestTimeoutMs: 100 },
      landed("code=abc-123"),
    ).catch((e: unknown) => e);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect((error as PendingLoginError).code).toBe("exchange-failed");
    expect((error as Error).message).toContain("timed out");
    expect(readFileSync(pendingLoginPath(config), "utf8")).toBe(saved);
    expect(existsSync(config.sessionFilePath)).toBe(false);

    exchangeSilent = false;
    expect(await completePendingLogin(config, landed("code=abc-123"))).toMatchObject({
      id: "user-1",
    });
  });
});

describe("readPendingLogin", () => {
  const pending: PendingLogin = {
    version: 1,
    method: "github",
    redirectTo: CALLBACK,
    codeVerifier: "verifier-value",
    createdAt: "2026-11-26T00:00:00.000Z",
    expiresAt: "2026-11-26T00:30:00.000Z",
  };

  test.skipIf(process.platform === "win32")(
    "refuses and deletes a file readable by others",
    async () => {
      const path = join(dir, ".auth-pending.json");
      writeFileSync(path, JSON.stringify(pending));
      chmodSync(path, 0o644);
      const error = await readPendingLogin(path, "x", Date.parse(pending.createdAt)).catch(
        (e: unknown) => e,
      );
      expect((error as PendingLoginError).code).toBe("unsafe");
      expect(existsSync(path)).toBe(false);
    },
  );

  test("refuses and deletes a corrupt file", async () => {
    const path = join(dir, ".auth-pending.json");
    writeFileSync(path, "{not json", { mode: 0o600 });
    const error = await readPendingLogin(path, "x").catch((e: unknown) => e);
    expect((error as PendingLoginError).code).toBe("invalid");
    expect(existsSync(path)).toBe(false);
  });

  test("parsePendingLogin rejects wrong versions and methods", () => {
    expect(parsePendingLogin(JSON.stringify(pending))).toEqual(pending);
    expect(parsePendingLogin(JSON.stringify({ ...pending, version: 2 }))).toBeNull();
    expect(parsePendingLogin(JSON.stringify({ ...pending, method: "facebook" }))).toBeNull();
    expect(parsePendingLogin(JSON.stringify({ ...pending, codeVerifier: "" }))).toBeNull();
  });

  test("pastedAddressMismatch compares origin, path, and the hand-off id", () => {
    const handedOff = { ...pending, redirectTo: `https://devintern.com/auth/cli-callback?id=${"a".repeat(43)}` };
    expect(pastedAddressMismatch(`${handedOff.redirectTo}&code=1`, handedOff)).toBeNull();
    expect(
      pastedAddressMismatch(`https://devintern.com/auth/cli-callback?id=${"b".repeat(43)}&code=1`, handedOff),
    ).not.toBeNull();
    expect(pastedAddressMismatch(`${CALLBACK}?code=1`, pending)).toBeNull();
    expect(pastedAddressMismatch("code=1", pending)).toBeNull();
    expect(pastedAddressMismatch("http://localhost:17865/auth/callback?code=1", pending)).toContain(
      "not from the sign-in waiting on this host",
    );
    expect(pastedAddressMismatch("http://127.0.0.1:17865/other?code=1", pending)).not.toBeNull();
  });
});

describe("loginWithOAuth", () => {
  test("finishes on its own when the browser lands on the devintern.com hand-off page", async () => {
    const statuses: string[] = [];
    const user = await loginWithOAuth(config, "github", {
      onStatus: (message) => statuses.push(message),
      acceptPastedCallback: false,
      // The "browser" signs in and the hand-off page stores the code.
      openUrl: async (url) => {
        const redirect = new URL(new URL(url).searchParams.get("redirect_to")!);
        expect(`${redirect.origin}${redirect.pathname}`).toBe(H.handOff.callbackUrl);
        handOffs.set(redirect.searchParams.get("id")!, { code: "interactive" });
      },
      handOff: H.handOff,
    });
    expect(user).toMatchObject({ id: "user-1" });
    const token = requests.find((r) => r.path.startsWith("/auth/v1/token"))!;
    expect(token.body.auth_code).toBe("interactive");
    expect(existsSync(config.sessionFilePath)).toBe(true);
  });

  test("a provider error handed off fails the login", async () => {
    const error = await loginWithOAuth(config, "github", {
      onStatus: () => {},
      acceptPastedCallback: false,
      openUrl: async (url) => {
        const redirect = new URL(new URL(url).searchParams.get("redirect_to")!);
        handOffs.set(redirect.searchParams.get("id")!, { error: "User denied" });
      },
      handOff: H.handOff,
    }).catch((e: unknown) => e);
    expect((error as Error).message).toContain("User denied");
    expect(existsSync(config.sessionFilePath)).toBe(false);
  });
});

describe("loginWithEmail", () => {
  /** Hooks whose "browser" opens the emailed link right away. */
  function emailHooks() {
    return {
      onStatus: () => {},
      acceptPastedCallback: false,
      openUrl: async (url: string) => {
        const redirect = new URL(new URL(url).searchParams.get("redirect_to")!);
        handOffs.set(redirect.searchParams.get("id")!, { code: "emailed" });
      },
      handOff: H.handOff,
    };
  }

  test("exchanges the emailed link's code and saves the session", async () => {
    const user = await loginWithEmail(config, "me@example.com", emailHooks());
    expect(user).toMatchObject({ id: "user-1" });
    const token = requests.find((r) => r.path.startsWith("/auth/v1/token"))!;
    expect(token.body.auth_code).toBe("emailed");
    expect(existsSync(config.sessionFilePath)).toBe(true);
  });

  test("an exchange the server never answers fails within the limit", async () => {
    exchangeSilent = true;
    const startedAt = performance.now();
    const error = await loginWithEmail(
      { ...config, requestTimeoutMs: 100 },
      "me@example.com",
      emailHooks(),
    ).catch((e: unknown) => e);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("timed out");
    expect(existsSync(config.sessionFilePath)).toBe(false);
  });
});
