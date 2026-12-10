/**
 * Loopback stand-in for Atlassian's OAuth 2.0 (3LO) side of a Jira Cloud
 * connection, plus the relay's Jira OAuth actions that sit in front of it.
 *
 * {@link FakeAtlassian.url} plays `https://api.atlassian.com` (the
 * `atlassian-redirect-preload.cjs` helper rewrites the CLI's requests onto it):
 * `GET /oauth/token/accessible-resources`, and the per-site gateway
 * `/ex/jira/<cloudId>/rest/api/3/...`. Webhook calls are answered here; every
 * other path is forwarded to a {@link FakeJiraTracker}, which keeps the issues.
 * Gateway requests must carry the OAuth bearer token; anything else gets 401.
 *
 * {@link FakeAtlassian.relayAction} answers the `/v1/connect` actions the CLI
 * sends the relay (`jira-oauth-start`, `-poll`, `-token`, `register-jira-app`,
 * `disconnect-jira-app`), as the relay does. Nothing here leaves the machine.
 */

import { FakeJiraTracker } from "./fake-jira";

export interface FakeAtlassianSite {
  id: string;
  url: string;
  name: string;
}

/** A dynamic webhook as this fake stores it. */
export interface FakeAtlassianWebhook {
  id: number;
  url: string;
  jqlFilter: string;
  events: string[];
}

export class FakeAtlassian {
  readonly site: FakeAtlassianSite = {
    id: "cloud-e2e",
    url: "https://e2e-jira.atlassian.net",
    name: "E2E Jira",
  };
  readonly accessToken = `e2e-jira-access-${crypto.randomUUID()}`;
  readonly refreshToken = `e2e-jira-refresh-${crypto.randomUUID()}`;
  /** Webhooks registered through the gateway, by id. */
  readonly webhooks = new Map<number, FakeAtlassianWebhook>();
  /** `METHOD /path` of every gateway request that carried the right bearer token. */
  readonly gatewayRequests: string[] = [];
  /** Gateway requests refused for a missing or wrong bearer token. */
  readonly unauthorizedRequests: string[] = [];
  /** `/v1/connect` actions the relay side answered, in order. */
  readonly relayActions: Array<Record<string, unknown>> = [];
  readonly url: string;

  private readonly server: ReturnType<typeof Bun.serve>;
  private approved = false;
  private nextWebhookId = 4_000;

  constructor(private readonly tracker: FakeJiraTracker) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  /** The person approved the authorization in the browser. */
  approve(): void {
    this.approved = true;
  }

  /** `FakeRelayOptions.connectActions`: the relay's answer to one Jira OAuth action. */
  relayAction = (
    action: string,
    body: Record<string, unknown>,
  ): { status?: number; body: unknown } | undefined => {
    if (!action.startsWith("jira-") && !action.endsWith("-jira-app")) return undefined;
    this.relayActions.push({ ...body, action });
    switch (action) {
      case "jira-oauth-start":
        return {
          body: {
            authorizeUrl: `https://auth.atlassian.com/authorize?audience=api.atlassian.com&state=${String(body.state)}`,
            clientId: "e2e-client",
            redirectUri: "https://relay.e2e.invalid/v1/jira/callback",
            expiresAt: Date.now() + 900_000,
          },
        };
      case "jira-oauth-poll":
        return { body: { status: this.approved ? "authorized" : "pending" } };
      case "jira-oauth-token":
        return {
          body: {
            accessToken: this.accessToken,
            refreshToken: this.refreshToken,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            scopes: ["read:jira-work", "write:jira-work", "manage:jira-webhook", "offline_access"],
          },
        };
      case "register-jira-app":
        return {
          body: {
            cloudId: body.cloudId,
            siteUrl: this.site.url,
            siteName: this.site.name,
            registrations: [{ kind: "source", key: "jira", createdAt: 1, lastEventAt: null }],
          },
        };
      case "disconnect-jira-app":
        return { body: { ok: true } };
      default:
        return undefined;
    }
  };

  async cleanup(): Promise<void> {
    await this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    const bearer = request.headers.get("authorization") === `Bearer ${this.accessToken}`;
    const label = `${request.method} ${pathname}`;
    if (!bearer) {
      this.unauthorizedRequests.push(label);
      return Response.json({ message: "unauthorized" }, { status: 401 });
    }
    this.gatewayRequests.push(label);
    if (pathname === "/oauth/token/accessible-resources") {
      return Response.json([{ ...this.site, scopes: ["read:jira-work", "write:jira-work"] }]);
    }
    const gateway = `/ex/jira/${this.site.id}`;
    if (!pathname.startsWith(`${gateway}/`)) return new Response("not found", { status: 404 });
    const path = pathname.slice(gateway.length);
    if (path === "/rest/api/3/myself") {
      return Response.json({ accountId: "acct-e2e", displayName: "DevIntern Bot" });
    }
    if (path.startsWith("/rest/api/3/webhook")) return this.webhook(request, path);
    // The tracker checks Basic credentials, so forward with the ones it expects.
    const { JIRA_EMAIL, JIRA_API_TOKEN } = this.tracker.environment();
    const headers = new Headers(request.headers);
    headers.set("authorization", `Basic ${btoa(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`)}`);
    return fetch(`${this.tracker.url}${path}${search}`, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    });
  }

  private async webhook(request: Request, path: string): Promise<Response> {
    const body = request.method === "GET" ? undefined : await request.json().catch(() => ({}));
    const expiry = () => new Date(Date.now() + 30 * 86_400_000).toISOString();
    if (request.method === "POST") {
      const created = (body.webhooks as Array<{ jqlFilter: string; events: string[] }>).map(
        (entry) => {
          const id = this.nextWebhookId++;
          this.webhooks.set(id, { id, url: body.url, ...entry });
          return { createdWebhookId: id };
        },
      );
      return Response.json({ webhookRegistrationResult: created });
    }
    if (request.method === "GET") {
      return Response.json({
        values: [...this.webhooks.values()].map((hook) => ({
          ...hook,
          expirationDate: expiry(),
        })),
        isLast: true,
      });
    }
    if (request.method === "PUT" && path.endsWith("/refresh")) {
      return Response.json({ expirationDate: expiry() });
    }
    if (request.method === "DELETE") {
      for (const id of body.webhookIds as number[]) this.webhooks.delete(id);
      return new Response(null, { status: 202 });
    }
    return new Response("not found", { status: 404 });
  }
}
