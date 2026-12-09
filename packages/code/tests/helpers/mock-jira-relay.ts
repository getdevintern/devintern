/**
 * A mock relay plus a mock Atlassian for the Jira connect tests, as one
 * `fetch`: the relay's `/v1/capabilities` and `/v1/connect` actions, Atlassian's
 * `accessible-resources` and Jira `myself`. Nothing reaches a real network.
 */

import { resetJiraOAuthAvailability } from "../../src/lib/relay/jira-oauth-availability";

export interface MockSite {
  id: string;
  url: string;
  name: string;
}

export const ACME: MockSite = { id: "cloud-acme", url: "https://acme.atlassian.net", name: "Acme" };
export const GLOBEX: MockSite = {
  id: "cloud-globex",
  url: "https://globex.atlassian.net",
  name: "Globex",
};

type Queued = { status?: number; body?: unknown };

export interface MockJiraOptions {
  /** `jira-oauth-poll` answers, in order. */
  polls?: unknown[];
  /** `GET /v1/capabilities`; defaults to Jira sign-in enabled. */
  capabilities?: "disabled" | "older" | "error";
  /** Make `jira-oauth-start` answer with this status and error. */
  start?: { status: number; error: string };
  /** Sites Atlassian lists for the token. */
  sites?: MockSite[];
  token?: Queued[];
  refresh?: Queued[];
  register?: Queued[];
  disconnect?: Queued[];
  /** Set to make the relay support per-worker routing. */
  workerId?: string;
}

export function mockJiraBackend(options: MockJiraOptions = {}) {
  resetJiraOAuthAvailability();
  const polls = [...(options.polls ?? [{ status: "authorized" }])];
  const queues = {
    "jira-oauth-token": [...(options.token ?? [])],
    "jira-oauth-refresh": [...(options.refresh ?? [])],
    "register-jira-app": [...(options.register ?? [])],
    "disconnect-jira-app": [...(options.disconnect ?? [])],
  } as Record<string, Queued[]>;
  const calls = {
    relay: [] as Array<Record<string, unknown>>,
    /** Authorization headers Atlassian saw, by path. */
    atlassian: [] as Array<{ path: string; authorization: string | null }>,
    /** Direct use of Atlassian's token endpoint; must stay empty. */
    directToken: [] as string[],
  };
  const sites = options.sites ?? [ACME];
  let refreshes = 0;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://auth.atlassian.com/oauth/token") {
      calls.directToken.push(url);
      return new Response("Atlassian's token endpoint must not be called", { status: 500 });
    }
    if (url.startsWith("https://api.atlassian.com/")) {
      const path = url.slice("https://api.atlassian.com".length);
      const headers = new Headers(init?.headers);
      calls.atlassian.push({ path, authorization: headers.get("authorization") });
      if (path === "/oauth/token/accessible-resources") {
        return Response.json(
          sites.map((site) => ({ ...site, scopes: ["read:jira-work", "write:jira-work"] })),
        );
      }
      if (path.endsWith("/rest/api/3/myself")) {
        return Response.json({ accountId: "acct-1", displayName: "DevIntern Bot" });
      }
      return new Response("not found", { status: 404 });
    }
    if (url.endsWith("/v1/worker/register") && options.workerId) {
      return Response.json({ worker: { workerId: options.workerId }, cursor: 0 });
    }
    if (url.endsWith("/v1/capabilities")) {
      if (options.capabilities === "older") return new Response("not found", { status: 404 });
      if (options.capabilities === "error") return new Response("boom", { status: 500 });
      return Response.json({ jiraOAuth: options.capabilities !== "disabled" });
    }
    if (!url.endsWith("/v1/connect")) return new Response("not found", { status: 404 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.relay.push(body);
    const action = String(body.action);
    if (action === "register-source") {
      return Response.json({
        ingestUrl: "https://relay.test/ingest/jira/token",
        registrations: [{ kind: "source", key: "jira", createdAt: 1, lastEventAt: null }],
      });
    }
    if (action === "jira-oauth-start" && options.start) {
      return Response.json({ error: options.start.error }, { status: options.start.status });
    }
    if (action === "jira-oauth-start") {
      return Response.json({
        authorizeUrl: `https://auth.atlassian.com/authorize?audience=api.atlassian.com&state=${String(body.state)}`,
        clientId: "client-1",
        redirectUri: "https://relay.test/v1/jira/callback",
        expiresAt: Date.now() + 900_000,
      });
    }
    if (action === "jira-oauth-poll") return Response.json(polls.shift() ?? { status: "pending" });
    const next = queues[action]?.shift();
    if (next?.status && next.status !== 200) {
      return Response.json(next.body ?? {}, { status: next.status });
    }
    if (next?.body) return Response.json(next.body);
    if (action === "jira-oauth-token" || action === "jira-oauth-refresh") {
      refreshes += action === "jira-oauth-refresh" ? 1 : 0;
      return Response.json({
        accessToken: action === "jira-oauth-token" ? "jira-access" : `jira-access-${refreshes + 1}`,
        refreshToken:
          action === "jira-oauth-token" ? "jira-refresh" : `jira-refresh-${refreshes + 1}`,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: ["read:jira-work", "write:jira-work", "offline_access"],
      });
    }
    if (action === "register-jira-app") {
      return Response.json({
        cloudId: body.cloudId,
        siteUrl: sites.find((site) => site.id === body.cloudId)?.url,
        siteName: "Acme",
        registrations: [{ kind: "source", key: "jira", createdAt: 1, lastEventAt: null }],
      });
    }
    if (action === "disconnect-jira-app") return Response.json({ ok: true });
    return Response.json({ error: `unsupported action: ${action}` }, { status: 400 });
  }) as typeof fetch;
  return { fetchImpl, calls, reset: resetJiraOAuthAvailability };
}

/** The relay calls of one action. */
export function relayCalls(
  calls: ReturnType<typeof mockJiraBackend>["calls"],
  action: string,
): Array<Record<string, unknown>> {
  return calls.relay.filter((body) => body.action === action);
}
