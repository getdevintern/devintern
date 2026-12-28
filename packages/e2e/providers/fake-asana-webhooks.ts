/** Webhook routes of the Asana fake: create, list, delete, and the project lookup. */

import { asRecord, json, readJson } from "./fake-asana-http";
import { rejectWrongAsanaToken } from "./fake-auth";
import { probeWebhookTarget } from "./fake-webhook-probe";

/** One `POST /webhooks` request and the status it was answered with. */
export interface FakeAsanaWebhookRequest {
  resource: unknown;
  target: unknown;
  status: number;
  /** Gid of the webhook created, when one was. */
  gid?: string;
}

/** A webhook the fake holds. */
export interface FakeAsanaWebhook {
  gid: string;
  resource: { gid: string };
  target: string;
  active: boolean;
}

const API = "/api/1.0";
const WORKSPACE_GID = "1200000000000001";

export class FakeAsanaWebhooks {
  /** Creations received, refused ones included. */
  readonly requests: FakeAsanaWebhookRequest[] = [];
  /** Webhooks of the token; a test may add to them or deactivate one. */
  readonly live: FakeAsanaWebhook[] = [];
  private rejection: { status: number; message: string } | undefined;
  /**
   * Refuse a second webhook for the same resource and target. Asana's webhook
   * docs do not describe this. A forum user reports a `Forbidden` error for it
   * (2020), without a body, so the 403 and message text here are assumed:
   * https://forum.asana.com/t/asana-forbidden-when-trying-to-create-a-new-webhook/102787
   */
  refuseDuplicates = false;

  constructor(
    private readonly projectGid: string,
    private readonly apiToken: string | undefined,
  ) {}

  /** Answer later webhook creations with this Asana-shaped error. */
  reject(status: number, message: string): void {
    this.rejection = { status, message };
  }

  /** The response for a webhook request, or undefined for any other request. */
  route(request: Request): Promise<Response> | Response | undefined {
    const url = new URL(request.url);
    const answer = this.handler(request, url);
    return answer && (rejectWrongAsanaToken(request, this.apiToken, () => {}) ?? answer());
  }

  private handler(
    request: Request,
    { pathname, searchParams }: URL,
  ): (() => Promise<Response> | Response) | undefined {
    if (pathname === `${API}/webhooks`) {
      if (request.method === "POST") return () => this.create(request);
      if (request.method === "GET") return () => this.list(searchParams);
    }
    const gid = pathname.match(/^\/api\/1\.0\/webhooks\/([^/]+)$/)?.[1];
    if (gid && request.method === "DELETE") return () => this.remove(gid);
    if (request.method === "GET" && pathname === `${API}/projects/${this.projectGid}`) {
      return () => json({ data: { gid: this.projectGid, workspace: { gid: WORKSPACE_GID } } });
    }
    return undefined;
  }

  /** Like Asana: `workspace` is required, `resource` narrows the list. */
  private list(params: URLSearchParams): Response {
    if (params.get("workspace") !== WORKSPACE_GID) {
      return json({ errors: [{ message: "workspace: Missing input" }] }, 400);
    }
    const resource = params.get("resource");
    const data = this.live.filter((webhook) => !resource || webhook.resource.gid === resource);
    return json({ data, next_page: null });
  }

  private remove(gid: string): Response {
    const index = this.live.findIndex((webhook) => webhook.gid === gid);
    if (index === -1) return json({ errors: [{ message: "webhook: Not Found" }] }, 404);
    this.live.splice(index, 1);
    return json({ data: {} });
  }

  /** Like Asana: succeeds only once the target echoes a fresh `X-Hook-Secret`. */
  private async create(request: Request): Promise<Response> {
    const body = await readJson(request);
    const { resource, target } = (body.ok && asRecord(asRecord(body.value)?.data)) || {};
    let failure = this.rejection;
    if (!failure && (resource !== this.projectGid || typeof target !== "string")) {
      failure = { status: 400, message: "resource or target is invalid" };
    }
    const exists = this.live.some(
      (made) => made.resource.gid === resource && made.target === target,
    );
    if (!failure && this.refuseDuplicates && exists) {
      failure = { status: 403, message: "Duplicate webhook" };
    }
    if (!failure) {
      const secret = crypto.randomUUID();
      const reply = await probeWebhookTarget(String(target), {
        method: "POST",
        headers: { "x-hook-secret": secret },
      });
      if (!reply?.ok || reply.headers.get("x-hook-secret") !== secret) {
        failure = { status: 400, message: "The remote server did not complete the handshake" };
      }
    }
    const status = failure?.status ?? 201;
    const gid = failure ? undefined : String(1_700_000_000_000_000 + this.requests.length);
    this.requests.push({ resource, target, status, ...(gid ? { gid } : {}) });
    if (failure || !gid) return json({ errors: [{ message: failure?.message }] }, status);
    const webhook = {
      gid,
      resource: { gid: this.projectGid },
      target: String(target),
      active: true,
    };
    this.live.push(webhook);
    return json({ data: webhook }, status);
  }
}
