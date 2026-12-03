/**
 * Resolve a dashboard request to a {@link DashboardCaller}.
 *
 * Tailscale Serve facts this relies on (https://tailscale.com/kb/1312/serve,
 * "Identity headers"; `addTailscaleIdentityHeaders` in tailscale's
 * ipn/ipnlocal/serve.go):
 * - Serve adds `Tailscale-User-Login` (e.g. `alice@example.com`) and
 *   `Tailscale-User-Name` (display name) to proxied requests; non-ASCII values
 *   are RFC 2047 "Q" encoded (`=?utf-8?q?Ferris_B=C3=BCller?=`).
 * - "If Serve finds the following headers on an incoming request, it will
 *   remove them for security reasons, to avoid header spoofing." The source
 *   also strips a client-sent `Tailscale-Funnel-Request`.
 * - "These identity headers are not populated for traffic originating from
 *   tagged devices", and Funnel traffic carries none; Funnel requests get
 *   `Tailscale-Funnel-Request: ?1` instead.
 *
 * - Serve sets a single `X-Forwarded-For` to the client's tailnet address
 *   (`addProxyForwardedHeaders` in serve.go), replacing any the client sent.
 *
 * The stripping only protects requests that went through Serve, so identity
 * headers are trusted only when the Host matched an auto-detected Tailscale
 * Serve origin and `X-Forwarded-For` is one tailnet address
 * (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`). Anything else that is not plainly this machine (a loopback
 * Host and Origin with no forwarding or Tailscale headers, and, when a reverse
 * proxy is configured, a loopback Origin or Referer) is remote.
 */

import { isIPv4, isIPv6 } from "net";

import type { AccessTokenVerification } from "../state/access-tokens";
import type { DashboardCaller } from "./dashboard-access";
import {
  checkDashboardRequest,
  hasBearerAuthorization,
  matchDashboardHost,
} from "./dashboard-access-guard";
import type { DashboardRequestHost } from "./dashboard-access-guard";
import { isLoopbackDashboardHost } from "./dashboard-origins";
import type { DashboardAllowedOrigin } from "./dashboard-origins";

const TAILSCALE_USER_LOGIN = "tailscale-user-login";
const TAILSCALE_USER_NAME = "tailscale-user-name";
const TAILSCALE_FUNNEL_REQUEST = "tailscale-funnel-request";

/** Headers a proxy adds; their presence means the request came from elsewhere. */
const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "via",
];

/** Checks a presented bearer token (the workspace token store, or a test fake). */
export type DashboardTokenVerifier = (token: string) => AccessTokenVerification;

export interface DashboardCallerOptions {
  /** Trusted non-loopback origins (explicit and auto-detected). */
  allowedOrigins: readonly DashboardAllowedOrigin[];
  /** Token checker; without one every bearer token is refused. */
  verifyToken?: DashboardTokenVerifier;
}

export type DashboardCallerResult =
  | { ok: true; caller: DashboardCaller }
  | {
      ok: false;
      status: 401 | 403 | 415;
      /** `host`: an unknown Host (worth a Tailscale re-detection before refusing). */
      reason: "host" | "origin" | "content-type" | "funnel" | "token";
      error: string;
    };

/** Whether a request arrived through Tailscale Funnel (the public internet). */
export function isTailscaleFunnelRequest(request: Request): boolean {
  return request.headers.has(TAILSCALE_FUNNEL_REQUEST);
}

/** 403 for Funnel requests, API and UI alike. */
export const FUNNEL_REFUSAL =
  "forbidden: the dashboard is not available through Tailscale Funnel (the public internet); " +
  "use Tailscale Serve so only your tailnet can reach it";

/**
 * Decode RFC 2047 encoded words (`=?utf-8?q?…?=`, `=?utf-8?b?…?=`) in a
 * header value; anything else is returned unchanged.
 */
export function decodeRfc2047(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([qQbB])\?([^?]*)\?=/g, (word, charset: string, encoding, text) => {
      if (!/^utf-?8$/i.test(charset)) return word;
      let bytes: Buffer;
      if (encoding.toLowerCase() === "b") {
        bytes = Buffer.from(text, "base64");
      } else {
        const hex = text
          .replace(/_/g, " ")
          .replace(/=([0-9A-Fa-f]{2})/g, (_: string, pair: string) =>
            String.fromCharCode(parseInt(pair, 16)),
          );
        bytes = Buffer.from(hex, "latin1");
      }
      return new TextDecoder("utf-8").decode(bytes);
    });
}

/**
 * Whether a proxy (or Serve) handled the request. A non-Bearer
 * `Authorization` (a proxy's own `basic_auth`/`auth_basic` login, forwarded
 * by default) counts too: the dashboard never asks a local browser for one.
 */
function hasProxyHeaders(request: Request): boolean {
  if (FORWARDING_HEADERS.some((name) => request.headers.has(name))) return true;
  if (request.headers.has("authorization") && !hasBearerAuthorization(request)) return true;
  for (const name of request.headers.keys()) {
    if (name.toLowerCase().startsWith("tailscale-")) return true;
  }
  return false;
}

function originIsLoopback(origin: string): boolean {
  try {
    return isLoopbackDashboardHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/**
 * The allowed origin named by a browser's `Referer` on a request without
 * `Origin` (same-origin GETs). Lets a proxy that rewrites Host to the loopback
 * upstream (nginx's default `proxy_pass`) still be classified by its origin.
 */
function refererOrigin(request: Request): string | null {
  const referer = request.headers.get("referer");
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

/**
 * With a reverse proxy configured (an explicit allowed origin), a loopback
 * Host is not proof of a local caller: a proxy that rewrites Host to the
 * loopback upstream (nginx's default `proxy_pass`) and adds no forwarding
 * header looks the same. So such a request counts as local only with a
 * positive local signal, a loopback `Origin` or `Referer` (which a local
 * browser's dashboard page always sends). Clients that send neither (curl,
 * scripts) get the remote level; on this machine, use an access token.
 */
function isProxiedRequest(
  request: Request,
  allowedOrigins: readonly DashboardAllowedOrigin[],
): boolean {
  if (!allowedOrigins.some((entry) => entry.source === "explicit")) return false;
  const page = request.headers.get("origin") ?? refererOrigin(request);
  return page === null || !originIsLoopback(page);
}

/** Whether an IP address is in Tailscale's ranges, `100.64.0.0/10` or `fd7a:115c:a1e0::/48`. */
export function isTailnetAddress(address: string): boolean {
  const value = address
    .trim()
    .toLowerCase()
    .replace(/^::ffff:(?=\d+\.)/, "");
  if (isIPv4(value)) {
    const [first, second] = value.split(".").map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  if (!isIPv6(value)) return false;
  // The URL parser normalizes IPv6 (lowercase, no leading zeros); the first
  // three groups of the tailnet prefix are non-zero, so they stay spelled out.
  return new URL(`http://[${value}]/`).hostname.startsWith("[fd7a:115c:a1e0:");
}

/**
 * Whether `X-Forwarded-For` is exactly one tailnet address, as Serve sets it.
 * A missing, repeated, or listed value means Serve did not forward the request.
 */
function forwardedFromTailnet(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded === null || forwarded.includes(",")) return false;
  return isTailnetAddress(forwarded);
}

/** The allowed origin a request came through, if any. */
function matchedOrigin(
  request: Request,
  host: DashboardRequestHost,
  allowedOrigins: readonly DashboardAllowedOrigin[],
): DashboardAllowedOrigin | null {
  const origin = request.headers.get("origin");
  if (host.hostMatches.length > 0) {
    return host.hostMatches.find((entry) => entry.origin === origin) ?? host.hostMatches[0];
  }
  // A proxy that rewrites Host to the loopback upstream: the Origin (or, on
  // same-origin GETs, the Referer) names it.
  const page = origin ?? refererOrigin(request);
  return page === null ? null : (allowedOrigins.find((entry) => entry.origin === page) ?? null);
}

/** Classify a request that passed the Host/Origin checks and carries no token. */
function classifyBrowserCaller(
  request: Request,
  host: DashboardRequestHost,
  allowedOrigins: readonly DashboardAllowedOrigin[],
): DashboardCaller {
  const via = matchedOrigin(request, host, allowedOrigins);
  // Serve forwards the Host unchanged and sets X-Forwarded-For to the tailnet
  // client, so both are the signal; a loopback Host never carries identity.
  const servedByTailscale =
    host.hostMatches.some((entry) => entry.source !== "explicit") && forwardedFromTailnet(request);
  if (servedByTailscale) {
    const login = decodeRfc2047(request.headers.get(TAILSCALE_USER_LOGIN) ?? "").trim();
    if (login) {
      const name = decodeRfc2047(request.headers.get(TAILSCALE_USER_NAME) ?? "").trim();
      return { kind: "tailscale", login, name: name || login };
    }
  }
  const origin = request.headers.get("origin");
  const local =
    host.loopback &&
    via === null &&
    (origin === null || originIsLoopback(origin)) &&
    !hasProxyHeaders(request) &&
    !isProxiedRequest(request, allowedOrigins);
  if (local) return { kind: "local" };
  return { kind: "remote-anonymous", origin: via?.origin ?? origin ?? `http://${host.host}` };
}

/**
 * Resolve who is calling, after the Funnel, Host, Origin, and Content-Type
 * checks. A bearer token is never taken from a query string or cookie.
 *
 * @param request - Incoming `/api` request
 * @param options - Allowed origins and the token checker
 */
export function resolveDashboardCaller(
  request: Request,
  options: DashboardCallerOptions,
): DashboardCallerResult {
  if (isTailscaleFunnelRequest(request)) {
    return { ok: false, status: 403, reason: "funnel", error: FUNNEL_REFUSAL };
  }
  const rejection = checkDashboardRequest(request, { allowedOrigins: options.allowedOrigins });
  if (rejection) return { ok: false, ...rejection };
  const host = matchDashboardHost(request, options.allowedOrigins);
  if (!host) {
    // Unreachable: the guard above already checked the Host.
    return { ok: false, status: 403, reason: "host", error: "forbidden host" };
  }
  // Only the Bearer scheme is a token. Other schemes (a reverse proxy's own
  // basic-auth login, forwarded upstream by default) belong to the proxy.
  const authorization = request.headers.get("authorization");
  if (authorization !== null && /^bearer(\s|$)/i.test(authorization.trim())) {
    return resolveTokenCaller(authorization, options.verifyToken);
  }
  return { ok: true, caller: classifyBrowserCaller(request, host, options.allowedOrigins) };
}

function resolveTokenCaller(
  authorization: string,
  verifyToken: DashboardTokenVerifier | undefined,
): DashboardCallerResult {
  const match = /^bearer\s+(\S+)\s*$/i.exec(authorization);
  if (!match) {
    return {
      ok: false,
      status: 401,
      reason: "token",
      error: "unauthorized: expected Authorization: Bearer <token>",
    };
  }
  const result = verifyToken
    ? verifyToken(match[1])
    : { ok: false as const, reason: "invalid" as const };
  if (!result.ok) {
    const error =
      result.reason === "expired"
        ? "unauthorized: access token expired"
        : result.reason === "revoked"
          ? "unauthorized: access token revoked"
          : "unauthorized: invalid access token";
    return { ok: false, status: 401, reason: "token", error };
  }
  return {
    ok: true,
    caller: {
      kind: "token",
      tokenId: result.token.id,
      label: result.token.label,
      level: result.token.level,
    },
  };
}
