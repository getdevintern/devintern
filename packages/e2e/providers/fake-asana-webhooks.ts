/** `POST /webhooks` of the Asana fake. */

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

export class FakeAsanaWebhooks {
  readonly requests: FakeAsanaWebhookRequest[] = [];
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

  /** The response for a webhook creation, or undefined for any other request. */
  route(request: Request): Promise<Response> | Response | undefined {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/1.0/webhooks") {
      return undefined;
    }
    return rejectWrongAsanaToken(request, this.apiToken, () => {}) ?? this.create(request);
  }

  /** Like Asana: succeeds only once the target echoes a fresh `X-Hook-Secret`. */
  private async create(request: Request): Promise<Response> {
    const body = await readJson(request);
    const { resource, target } = (body.ok && asRecord(asRecord(body.value)?.data)) || {};
    let failure = this.rejection;
    if (!failure && (resource !== this.projectGid || typeof target !== "string")) {
      failure = { status: 400, message: "resource or target is invalid" };
    }
    const exists = this.requests.some(
      (made) => made.gid && made.resource === resource && made.target === target,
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
    if (failure) return json({ errors: [{ message: failure.message }] }, status);
    return json({ data: { gid, resource: { gid: resource }, target, active: true } }, status);
  }
}
