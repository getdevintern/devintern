/** Webhook operations of the Linear fake: `webhooks`, `webhookCreate`, `webhookUpdate`. */

import { asRecord } from "./fake-linear-json";

/** One `webhookCreate` mutation the fake received. */
export interface FakeLinearWebhookRequest {
  /** The `input` variable exactly as received. Carries the webhook secret. */
  input: unknown;
  /** The `Authorization` header. Carries the credential; compare it, never print it. */
  authorization: string | null;
  /** Id of the webhook created, when one was. */
  id?: string;
}

/** How later `webhookCreate` mutations fail; both answer HTTP 200, like Linear. */
export type FakeLinearWebhookFailure = "unsuccessful" | "authentication-error";

/** A webhook the fake holds. */
export interface FakeLinearWebhook {
  id: string;
  url: string;
  enabled: boolean;
  resourceTypes: string[];
  /** Signs its deliveries; compare it, never print it. */
  secret: string;
}

export class FakeLinearWebhooks {
  /** Creations received, refused ones included. */
  readonly requests: FakeLinearWebhookRequest[] = [];
  /** Webhooks of the workspace; a test may add to them or disable one. */
  readonly live: FakeLinearWebhook[] = [];
  private failure: FakeLinearWebhookFailure | undefined;

  fail(failure: FakeLinearWebhookFailure): void {
    this.failure = failure;
  }

  /** The response for a webhook operation, or undefined for any other operation. */
  answer(
    operation: string | undefined,
    variables: Record<string, unknown>,
    authorization: string | null,
  ): Response | undefined {
    if (operation === "CreateWebhook") return this.create(variables.input, authorization);
    if (operation === "UpdateWebhook") return this.update(variables);
    if (operation !== "Webhooks") return undefined;
    // The secret is left out, because the product does not select it.
    const nodes = this.live.map(({ secret: _secret, ...webhook }) => webhook);
    return Response.json({
      data: { webhooks: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
    });
  }

  private update({ id, input }: Record<string, unknown>): Response {
    const webhook = this.live.find((entry) => entry.id === id);
    if (webhook) Object.assign(webhook, asRecord(input));
    return Response.json({ data: { webhookUpdate: { success: webhook !== undefined } } });
  }

  private create(input: unknown, authorization: string | null): Response {
    if (this.failure === "authentication-error") {
      this.requests.push({ input, authorization });
      return Response.json({
        data: null,
        errors: [
          {
            message: "Authentication required, not authenticated",
            extensions: { code: "AUTHENTICATION_ERROR" },
          },
        ],
      });
    }
    if (this.failure === "unsuccessful") {
      this.requests.push({ input, authorization });
      return Response.json({ data: { webhookCreate: { success: false, webhook: null } } });
    }
    const id = `e2e-linear-webhook-${this.requests.length + 1}`;
    this.requests.push({ input, authorization, id });
    const { url, secret, resourceTypes } = input as FakeLinearWebhook;
    this.live.push({ id, url, secret, resourceTypes, enabled: true });
    return Response.json({ data: { webhookCreate: { success: true, webhook: { id } } } });
  }
}
