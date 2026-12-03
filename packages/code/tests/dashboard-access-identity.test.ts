import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  decodeRfc2047,
  isTailnetAddress,
  resolveDashboardCaller,
} from "../src/lib/observability/dashboard-access-identity";
import type { DashboardCallerOptions } from "../src/lib/observability/dashboard-access-identity";
import { verifyWorkspaceAccessToken } from "../src/lib/observability/dashboard-access-control";
import {
  mergeDashboardAllowedOrigins,
  parseDashboardAllowedOrigin,
} from "../src/lib/observability/dashboard-origins";
import type { DashboardAllowedOrigin } from "../src/lib/observability/dashboard-origins";
import { AccessTokenStore, digestsMatch } from "../src/lib/state/access-tokens";

const TS_HOST = "box.tail125e4f.ts.net";
const SERVE: DashboardAllowedOrigin = {
  origin: `https://${TS_HOST}`,
  host: TS_HOST,
  scheme: "https:",
  source: "tailscale-serve",
};
const PROXY = (() => {
  const parsed = parseDashboardAllowedOrigin("https://dash.example.internal");
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
})();
const JSON_TYPE = { "Content-Type": "application/json" };
/** The single X-Forwarded-For Tailscale Serve sets: the tailnet client's address. */
const TAILNET_IP = "100.101.102.103";

function request(method: string, headers: Record<string, string>, path = "/api/runs"): Request {
  return new Request(`http://127.0.0.1:4400${path}`, { method, headers });
}

function resolve(req: Request, options: Partial<DashboardCallerOptions> = {}) {
  return resolveDashboardCaller(req, { allowedOrigins: [SERVE, PROXY], ...options });
}

describe("resolveDashboardCaller: browsers", () => {
  test("loopback Host with no Origin, or a loopback Origin, is local", () => {
    // Without a reverse proxy configured, a header-less loopback request is local.
    expect(
      resolve(request("GET", { Host: "127.0.0.1:4400" }), { allowedOrigins: [SERVE] }),
    ).toEqual({ ok: true, caller: { kind: "local" } });
    const post = request("POST", {
      Host: "localhost:4400",
      Origin: "http://localhost:4400",
      ...JSON_TYPE,
    });
    expect(resolve(post)).toEqual({ ok: true, caller: { kind: "local" } });
  });

  test("Tailscale Serve with identity headers is a tailscale caller (RFC 2047 names decoded)", () => {
    const req = request("GET", {
      Host: TS_HOST,
      "X-Forwarded-For": TAILNET_IP,
      "Tailscale-User-Login": "alice@example.com",
      "Tailscale-User-Name": "=?utf-8?q?Ferris_B=C3=BCller?=",
    });
    expect(resolve(req)).toEqual({
      ok: true,
      caller: { kind: "tailscale", login: "alice@example.com", name: "Ferris Büller" },
    });
  });

  test("Serve without identity headers (a tagged device) is remote-anonymous", () => {
    expect(resolve(request("GET", { Host: TS_HOST }))).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: `https://${TS_HOST}` },
    });
  });

  test("identity headers on a request that did not match a Serve origin are ignored", () => {
    const spoof = { "Tailscale-User-Login": "admin@example.com", "Tailscale-User-Name": "Admin" };
    // An explicit reverse-proxy origin.
    expect(resolve(request("GET", { Host: "dash.example.internal", ...spoof }))).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: "https://dash.example.internal" },
    });
    // A loopback Host: never trusted for identity, and the headers make it remote.
    expect(resolve(request("GET", { Host: "127.0.0.1:4400", ...spoof }))).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: "http://127.0.0.1:4400" },
    });
    // Serve's Origin on a loopback Host (Serve never rewrites Host).
    const rewritten = request("POST", {
      Host: "127.0.0.1:4400",
      Origin: SERVE.origin,
      ...JSON_TYPE,
      ...spoof,
    });
    expect(resolve(rewritten)).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: SERVE.origin },
    });
  });

  test("a reverse-proxy origin on a loopback Host counts as remote", () => {
    const post = request("POST", {
      Host: "127.0.0.1:4400",
      Origin: PROXY.origin,
      ...JSON_TYPE,
    });
    expect(resolve(post)).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: PROXY.origin },
    });
  });

  test("a Host-rewriting proxy's same-origin GET (no Origin) counts as remote", () => {
    // nginx's default proxy_pass: Host rewritten, no forwarding headers.
    const viaReferer = request("GET", {
      Host: "127.0.0.1:4400",
      Referer: `${PROXY.origin}/runs`,
    });
    expect(resolve(viaReferer)).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: PROXY.origin },
    });
    const noReferer = request("GET", { Host: "127.0.0.1:4400", "Sec-Fetch-Site": "same-origin" });
    expect(resolve(noReferer)).toMatchObject({ ok: true, caller: { kind: "remote-anonymous" } });
    // A local browser's page sends a loopback Referer.
    const localPage = request("GET", {
      Host: "127.0.0.1:4400",
      Referer: "http://127.0.0.1:4400/runs",
      "Sec-Fetch-Site": "same-origin",
    });
    expect(resolve(localPage)).toEqual({ ok: true, caller: { kind: "local" } });
    // Without a reverse proxy configured, a loopback browser stays local.
    expect(resolve(noReferer, { allowedOrigins: [SERVE] })).toEqual({
      ok: true,
      caller: { kind: "local" },
    });
  });

  test("with a reverse proxy configured, a loopback request needs a loopback Origin or Referer to be local", () => {
    // A Host-rewriting proxy without forwarding headers relays curl or a
    // script like this: nothing tells it apart from a local client, so it is
    // not given admin.
    const bare = request("GET", { Host: "127.0.0.1:4400" });
    expect(resolve(bare)).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: "http://127.0.0.1:4400" },
    });
    const bareProxyOnly = resolve(bare, { allowedOrigins: [PROXY] });
    expect(bareProxyOnly).toMatchObject({ ok: true, caller: { kind: "remote-anonymous" } });
    // A loopback Origin or Referer is the local signal.
    const localSignals: Array<Record<string, string>> = [
      { Origin: "http://127.0.0.1:4400" },
      { Referer: "http://localhost:4400/inbox" },
    ];
    for (const header of localSignals) {
      expect(resolve(request("GET", { Host: "127.0.0.1:4400", ...header }))).toEqual({
        ok: true,
        caller: { kind: "local" },
      });
    }
  });

  test("a proxy's Basic login is not a token: the request goes through as the proxy", () => {
    const basic = { Authorization: "Basic YTpi" };
    const post = request("POST", {
      Host: "127.0.0.1:4400",
      Origin: PROXY.origin,
      ...JSON_TYPE,
      ...basic,
    });
    expect(resolve(post)).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: PROXY.origin },
    });
    expect(resolve(request("GET", { Host: "dash.example.internal", ...basic }))).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: PROXY.origin },
    });
    // On a loopback Host with no Origin, a Basic header still marks a proxy.
    expect(resolve(request("GET", { Host: "127.0.0.1:4400", ...basic }))).toMatchObject({
      ok: true,
      caller: { kind: "remote-anonymous" },
    });
    // A malformed Bearer header is still refused.
    expect(
      resolve(request("GET", { Host: "127.0.0.1:4400", Authorization: "Bearer" })),
    ).toMatchObject({ ok: false, status: 401, reason: "token" });
  });

  test("a Serve name also listed in allowed_origins keeps its Serve identity", () => {
    const explicit = parseDashboardAllowedOrigin(SERVE.origin);
    if (!explicit.ok) throw new Error(explicit.error);
    const allowedOrigins = mergeDashboardAllowedOrigins([explicit.value], [SERVE]);
    expect(allowedOrigins).toEqual([SERVE]);
    const req = request("GET", {
      Host: TS_HOST,
      "X-Forwarded-For": TAILNET_IP,
      "Tailscale-User-Login": "alice@example.com",
    });
    expect(resolve(req, { allowedOrigins })).toEqual({
      ok: true,
      caller: { kind: "tailscale", login: "alice@example.com", name: "alice@example.com" },
    });
  });

  test("identity headers need X-Forwarded-For to be one tailnet address", () => {
    const identity = { Host: TS_HOST, "Tailscale-User-Login": "alice@example.com" };
    const anonymous = {
      ok: true as const,
      caller: { kind: "remote-anonymous" as const, origin: SERVE.origin },
    };
    for (const forwarded of [TAILNET_IP, "fd7a:115c:a1e0::1234", "FD7A:115C:A1E0:AB12::1"]) {
      expect(resolve(request("GET", { ...identity, "X-Forwarded-For": forwarded }))).toMatchObject({
        ok: true,
        caller: { kind: "tailscale", login: "alice@example.com" },
      });
    }
    const untrusted = [
      null, // no X-Forwarded-For
      "203.0.113.9", // outside the tailnet
      "100.128.0.1", // just past 100.64.0.0/10
      "100.63.255.255", // just before it
      "fd7a:115c:a1e1::1", // outside fd7a:115c:a1e0::/48
      `${TAILNET_IP}, 100.64.0.2`, // a chain: more than one hop
      "not-an-ip",
    ];
    for (const forwarded of untrusted) {
      const headers: Record<string, string> = { ...identity };
      if (forwarded !== null) headers["X-Forwarded-For"] = forwarded;
      expect([forwarded, resolve(request("GET", headers))]).toEqual([forwarded, anonymous]);
    }
    expect(isTailnetAddress("100.64.0.0")).toBe(true);
    expect(isTailnetAddress("100.127.255.255")).toBe(true);
    expect(isTailnetAddress("::ffff:100.64.0.1")).toBe(true);
    expect(isTailnetAddress("127.0.0.1")).toBe(false);
  });

  test("a reverse proxy that keeps the Host or sends X-Forwarded-For is never local", () => {
    // Even with a forged loopback Origin or Referer, a remote client relayed by
    // a proxy that keeps the original Host, or adds X-Forwarded-For, is remote.
    const forged = { Referer: "http://127.0.0.1:4400/runs" };
    expect(resolve(request("GET", { Host: "dash.example.internal", ...forged }))).toEqual({
      ok: true,
      caller: { kind: "remote-anonymous", origin: PROXY.origin },
    });
    const forwarded = request("GET", {
      Host: "127.0.0.1:4400",
      Origin: "http://127.0.0.1:4400",
      "X-Forwarded-For": "203.0.113.9",
      ...forged,
    });
    expect(resolve(forwarded)).toMatchObject({ ok: true, caller: { kind: "remote-anonymous" } });
    // A forged loopback Origin on a POST through a Host-keeping proxy is refused outright.
    const post = request("POST", {
      Host: "dash.example.internal",
      Origin: "http://127.0.0.1:4400",
      ...JSON_TYPE,
    });
    expect(resolve(post)).toMatchObject({ ok: false, status: 403, reason: "origin" });
  });

  test("forwarding headers on a loopback request make it remote", () => {
    for (const header of ["X-Forwarded-For", "Forwarded", "X-Real-IP", "Via"]) {
      const result = resolve(request("GET", { Host: "localhost:4400", [header]: "203.0.113.9" }));
      expect(result).toMatchObject({ ok: true, caller: { kind: "remote-anonymous" } });
    }
  });

  test("Tailscale Funnel requests are refused", () => {
    const funnel = request("GET", {
      Host: TS_HOST,
      "Tailscale-Funnel-Request": "?1",
    });
    expect(resolve(funnel)).toMatchObject({ ok: false, status: 403, reason: "funnel" });
  });

  test("the Host/Origin guard still runs first", () => {
    expect(resolve(request("GET", { Host: "evil.example.com" }))).toMatchObject({
      ok: false,
      status: 403,
      reason: "host",
    });
  });
});

describe("resolveDashboardCaller: bearer tokens", () => {
  let dir: string;
  let dbPath: string;
  let clock: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dashboard-access-identity-"));
    dbPath = join(dir, "queue.db");
    clock = Date.UTC(2026, 0, 1);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function store(): AccessTokenStore {
    return new AccessTokenStore(dbPath, { now: () => clock });
  }

  let compare = mock(digestsMatch);

  function verify(token: string) {
    const reader = AccessTokenStore.openForVerify(dbPath, { now: () => clock, compare });
    if (!reader) return { ok: false as const, reason: "invalid" as const };
    try {
      return reader.verify(token);
    } finally {
      reader.close();
    }
  }

  function bearer(token: string, extra: Record<string, string> = {}) {
    return resolve(
      request(
        "POST",
        { Host: "127.0.0.1:4400", Authorization: `Bearer ${token}`, ...JSON_TYPE, ...extra },
        "/api/tasks",
      ),
      { verifyToken: verify },
    );
  }

  test("a valid token resolves without an Origin, and only with an allowed Host", () => {
    const writer = store();
    const created = writer.create({ label: "ci", level: "act" });
    writer.close();
    expect(bearer(created.token)).toEqual({
      ok: true,
      caller: { kind: "token", tokenId: created.id, label: "ci", level: "act" },
    });
    const wrongHost = resolve(
      request("GET", { Host: "evil.example.com", Authorization: `Bearer ${created.token}` }),
      { verifyToken: verify },
    );
    expect(wrongHost).toMatchObject({ ok: false, reason: "host" });
  });

  test("expired and revoked tokens are refused with 401", () => {
    const writer = store();
    const expiring = writer.create({ label: "short", level: "read", expiresAt: clock + 1_000 });
    const revoked = writer.create({ label: "gone", level: "admin" });
    writer.revoke(revoked.id);
    writer.close();
    clock += 1_000;
    expect(bearer(expiring.token)).toEqual({
      ok: false,
      status: 401,
      reason: "token",
      error: "unauthorized: access token expired",
    });
    expect(bearer(revoked.token)).toMatchObject({
      status: 401,
      error: "unauthorized: access token revoked",
    });
  });

  test("a wrong token is refused, compared in constant time", () => {
    const writer = store();
    const created = writer.create({ label: "ci", level: "act" });
    writer.close();
    compare = mock(digestsMatch);
    const last = created.token.at(-1) === "A" ? "B" : "A";
    const wrong = `${created.token.slice(0, -1)}${last}`;
    expect(bearer(wrong)).toMatchObject({
      ok: false,
      status: 401,
      error: "unauthorized: invalid access token",
    });
    expect(compare).toHaveBeenCalledTimes(1);
    // An unknown id still runs the comparison (against a dummy digest).
    expect(bearer(`dvi_000000000000_${"x".repeat(43)}`)).toMatchObject({ status: 401 });
    expect(compare).toHaveBeenCalledTimes(2);
  });

  test("digestsMatch is constant-time and length-safe", () => {
    const a = Buffer.alloc(32, 1);
    expect(digestsMatch(a, Buffer.alloc(32, 1))).toBe(true);
    expect(digestsMatch(a, Buffer.alloc(32, 2))).toBe(false);
    expect(digestsMatch(a, Buffer.alloc(31, 1))).toBe(false);
  });

  test("a malformed Bearer header and a missing verifier are refused", () => {
    const malformed = resolve(
      request("GET", { Host: "127.0.0.1:4400", Authorization: "Bearer two parts" }),
    );
    expect(malformed).toMatchObject({ ok: false, status: 401 });
    const noVerifier = resolve(
      request("GET", { Host: "127.0.0.1:4400", Authorization: "Bearer anything" }),
    );
    expect(noVerifier).toMatchObject({ ok: false, status: 401 });
  });

  test("verifyWorkspaceAccessToken treats a missing database as no tokens and records use", () => {
    expect(verifyWorkspaceAccessToken(join(dir, "absent.db"), "dvi_x")).toEqual({
      ok: false,
      reason: "invalid",
    });
    const writer = store();
    const created = writer.create({ label: "ci", level: "read" });
    writer.close();
    expect(verifyWorkspaceAccessToken(dbPath, created.token).ok).toBe(true);
    const reader = store();
    expect(reader.list()[0].lastUsedAt).not.toBeNull();
    reader.close();
  });
});

describe("access token store", () => {
  test("stores only a salted hash, never the token", () => {
    const dir = mkdtempSync(join(tmpdir(), "access-token-store-"));
    try {
      const dbPath = join(dir, "queue.db");
      const store = new AccessTokenStore(dbPath);
      const created = store.create({ label: "ci", level: "read" });
      const secret = created.token.split("_").slice(2).join("_");
      expect(secret.length).toBeGreaterThanOrEqual(43); // 32 bytes, base64url
      store.close();
      const raw = new (require("bun:sqlite").Database)(dbPath, { readonly: true });
      const row = raw.query("SELECT * FROM dashboard_access_tokens").get() as Record<
        string,
        unknown
      >;
      raw.close();
      expect(JSON.stringify(row)).not.toContain(secret);
      expect(row.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(row.salt).toMatch(/^[a-f0-9]{32}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("decodeRfc2047", () => {
  test("decodes Q and B encoded UTF-8 words and leaves plain values alone", () => {
    expect(decodeRfc2047("=?utf-8?q?Ferris_B=C3=BCller?=")).toBe("Ferris Büller");
    expect(decodeRfc2047("=?UTF-8?B?RmVycmlzIELDvGxsZXI=?=")).toBe("Ferris Büller");
    expect(decodeRfc2047("alice@example.com")).toBe("alice@example.com");
    expect(decodeRfc2047("=?iso-8859-1?q?x?=")).toBe("=?iso-8859-1?q?x?=");
  });
});
