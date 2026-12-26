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

export class FakeAzureDevOpsHooks {
  readonly requests: FakeAzureDevOpsSubscriptionRequest[] = [];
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

  /** The response for a service-hook request, or undefined for any other request. */
  route(request: Request): Promise<Response> | Response | undefined {
    const url = new URL(request.url);
    const { organization, project, projectId, pat } = this.options;
    const path = decodeURIComponent(url.pathname);
    const lookup =
      request.method === "GET" && path === `/${organization}/_apis/projects/${project}`;
    const subscribe =
      request.method === "POST" && path === `/${organization}/_apis/hooks/subscriptions`;
    if (!lookup && !subscribe) return undefined;
    const unauthorized = rejectWrongPat(request, pat, () => {});
    if (unauthorized) return unauthorized;
    return lookup ? Response.json({ id: projectId, name: project }) : this.subscribe(url, request);
  }

  private async subscribe(url: URL, request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const rejected = this.rejection?.eventType === body.eventType ? this.rejection : undefined;
    const status = rejected ? 403 : 200;
    const id = rejected ? undefined : `sub-e2e-${this.requests.length + 1}`;
    const apiVersion = url.searchParams.get("api-version");
    this.requests.push({ apiVersion, body, status, ...(id ? { id } : {}) });
    if (rejected) return Response.json({ message: rejected.message }, { status });
    return Response.json({ ...body, id, status: "enabled" });
  }
}
