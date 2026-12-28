/** Service-hook routes of the Azure DevOps fake: project lookup and subscriptions. */

import { rejectWrongPat } from "./fake-auth";

/** One subscription request and the status it was answered with. */
export interface FakeAzureDevOpsSubscriptionRequest {
  apiVersion: string | null;
  body: unknown;
  status: number;
  /** Id of the subscription created, when one was. */
  id?: string;
}

/** A subscription the fake holds. */
export interface FakeAzureDevOpsSubscription extends Record<string, unknown> {
  id: string;
  eventType: string;
  status: string;
}

export class FakeAzureDevOpsHooks {
  /** Creations received, refused ones included. */
  readonly requests: FakeAzureDevOpsSubscriptionRequest[] = [];
  /** Subscriptions of the organization; a test may add to them or disable one. */
  readonly live: FakeAzureDevOpsSubscription[] = [];
  private rejection: { eventType: string; message: string } | undefined;

  constructor(
    private readonly options: {
      organization: string;
      project: string;
      projectId: string;
      pat: string | undefined;
    },
  ) {}

  /** Answer later subscriptions for `eventType` with a 403 carrying `message`. */
  reject(eventType: string, message: string): void {
    this.rejection = { eventType, message };
  }

  /** Accept subscriptions again after {@link reject}. */
  accept(): void {
    this.rejection = undefined;
  }

  /** The response for a service-hook request, or undefined for any other request. */
  route(request: Request): Promise<Response> | Response | undefined {
    const url = new URL(request.url);
    const { organization, project, projectId, pat } = this.options;
    const path = decodeURIComponent(url.pathname);
    const subscriptions = `/${organization}/_apis/hooks/subscriptions`;
    const lookup =
      request.method === "GET" && path === `/${organization}/_apis/projects/${project}`;
    const subscribe = request.method === "POST" && path === subscriptions;
    const list = request.method === "GET" && path === subscriptions;
    const unsubscribe = request.method === "DELETE" && path.startsWith(`${subscriptions}/`);
    if (!lookup && !subscribe && !list && !unsubscribe) return undefined;
    const unauthorized = rejectWrongPat(request, pat, () => {});
    if (unauthorized) return unauthorized;
    if (list) return this.list(url.searchParams);
    if (unsubscribe) return this.unsubscribe(path.slice(subscriptions.length + 1));
    return lookup ? Response.json({ id: projectId, name: project }) : this.subscribe(url, request);
  }

  private list(params: URLSearchParams): Response {
    const value = this.live.filter((subscription) =>
      ["publisherId", "consumerId", "consumerActionId"].every(
        (name) => !params.has(name) || params.get(name) === subscription[name],
      ),
    );
    return Response.json({ count: value.length, value });
  }

  private unsubscribe(id: string): Response {
    const index = this.live.findIndex((subscription) => subscription.id === id);
    if (index === -1) return Response.json({ message: "not found" }, { status: 404 });
    this.live.splice(index, 1);
    return new Response(null);
  }

  private async subscribe(url: URL, request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const rejected = this.rejection?.eventType === body.eventType ? this.rejection : undefined;
    const status = rejected ? 403 : 200;
    const id = rejected ? undefined : `sub-e2e-${this.requests.length + 1}`;
    const apiVersion = url.searchParams.get("api-version");
    this.requests.push({ apiVersion, body, status, ...(id ? { id } : {}) });
    if (rejected || !id) return Response.json({ message: rejected?.message }, { status });
    const subscription = { ...body, id, eventType: String(body.eventType), status: "enabled" };
    this.live.push(subscription);
    return Response.json(subscription);
  }
}
