/**
 * Central CSRF / DNS-rebinding guard for every dashboard `/api` request: the
 * Host, Origin, and Content-Type checks. Which allowed origin a request
 * matched is kept, so the caller resolver can classify it.
 */

import { dashboardOriginMatchesHost, isLoopbackDashboardHost } from "./dashboard-origins";
import type { DashboardAllowedOrigin } from "./dashboard-origins";

/** Why {@link checkDashboardRequest} refused a request. */
export interface DashboardRequestRejection {
  status: 403 | 415;
  /** `host`: the Host is neither loopback nor allowlisted (worth a re-detection). */
  reason: "host" | "origin" | "content-type";
  error: string;
}

export interface DashboardRequestGuardOptions {
  /** Trusted non-loopback origins (explicit and auto-detected). */
  allowedOrigins?: readonly DashboardAllowedOrigin[];
}

/** What the Host check learned about a request that passed it. */
export interface DashboardRequestHost {
  /** Lowercased `Host` authority, e.g. `box.tailnet.ts.net` or `127.0.0.1:4400`. */
  host: string;
  /** Whether the Host names a loopback address. */
  loopback: boolean;
  /** Allowed origins whose Host is this request's Host. */
  hostMatches: DashboardAllowedOrigin[];
}

/** Parse a `Host` header into its lowercased authority, or null when malformed. */
function parseHostHeader(header: string | null): { host: string; hostname: string } | null {
  if (!header || /[/@?#\s]/.test(header)) return null;
  let parsed: URL;
  try {
    parsed = new URL(`http://${header}`);
  } catch {
    return null;
  }
  return { host: parsed.host, hostname: parsed.hostname };
}

/** Whether the request carries `Authorization: Bearer …` (a script, not a browser). */
export function hasBearerAuthorization(request: Request): boolean {
  return /^bearer\s/i.test(request.headers.get("authorization") ?? "");
}

/**
 * Run the Host check alone.
 *
 * @returns The parsed Host, or null when it is malformed or neither loopback
 *          nor an allowed origin's Host
 */
export function matchDashboardHost(
  request: Request,
  allowedOrigins: readonly DashboardAllowedOrigin[],
): DashboardRequestHost | null {
  const host = parseHostHeader(request.headers.get("host"));
  if (!host) return null;
  const loopback = isLoopbackDashboardHost(host.hostname);
  const hostMatches = allowedOrigins.filter((entry) =>
    dashboardOriginMatchesHost(entry, host.host),
  );
  if (!loopback && hostMatches.length === 0) return null;
  return { host: host.host, loopback, hostMatches };
}

/**
 * Central CSRF / DNS-rebinding guard for every `/api` request.
 *
 * Host (every method, GET included, because rebinding can read):
 * - a loopback name (`127.0.0.1`, `localhost`, `[::1]`) on ANY port is
 *   accepted. A DNS-rebinding page cannot make a browser send a loopback Host
 *   (the Host is the attacker's own name), and a remapped port (an SSH tunnel
 *   on `localhost:8440`) is still the user's own machine;
 * - otherwise the Host must belong to an allowed origin (explicit
 *   `allowed_origins` or a detected Tailscale Serve name), else 403.
 *
 * Writes (non-GET/HEAD):
 * - `Origin` must be the origin of the request's own Host: `http://<Host>`
 *   for a loopback Host, or the allowed origin whose Host matched. A page on
 *   another localhost port can neither read the API (same-origin policy, no
 *   CORS headers) nor write it (its Origin is not this Host). An allowed
 *   origin is also accepted on a loopback Host, for proxies that rewrite Host
 *   to the upstream address. A missing `Origin` passes only with
 *   `Sec-Fetch-Site: same-origin` or a bearer token (a script, which a
 *   cross-site page cannot send without a CORS preflight). Otherwise 403;
 * - `Content-Type` must start with `application/json`, which a cross-origin
 *   page cannot send without a CORS preflight the server never approves,
 *   else 415.
 *
 * `X-Forwarded-*` headers are never consulted to grant access.
 *
 * @param request - Incoming request
 * @param options - Allowed non-loopback origins
 * @returns null when the request may proceed, else the rejection to send
 */
export function checkDashboardRequest(
  request: Request,
  options: DashboardRequestGuardOptions = {},
): DashboardRequestRejection | null {
  const allowedOrigins = options.allowedOrigins ?? [];
  const host = matchDashboardHost(request, allowedOrigins);
  if (!host) {
    return {
      status: 403,
      reason: "host",
      error:
        "forbidden host; open the dashboard via http://localhost:<port> or http://127.0.0.1:<port>, " +
        "or add its origin to [dashboard].allowed_origins",
    };
  }
  if (request.method === "GET" || request.method === "HEAD") {
    return null;
  }
  const origin = request.headers.get("origin");
  if (origin === null) {
    if (
      request.headers.get("sec-fetch-site") !== "same-origin" &&
      !hasBearerAuthorization(request)
    ) {
      return { status: 403, reason: "origin", error: "forbidden: missing Origin header" };
    }
  } else {
    const trusted = host.loopback
      ? origin === `http://${host.host}` || allowedOrigins.some((entry) => entry.origin === origin)
      : host.hostMatches.some((entry) => entry.origin === origin);
    if (!trusted) {
      return { status: 403, reason: "origin", error: "forbidden: cross-origin request" };
    }
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return {
      status: 415,
      reason: "content-type",
      error: "unsupported media type: expected application/json",
    };
  }
  return null;
}
