/** `webhookCreate` of the Linear fake (`mutation CreateWebhook`). */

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

export class FakeLinearWebhooks {
  readonly requests: FakeLinearWebhookRequest[] = [];
  private failure: FakeLinearWebhookFailure | undefined;

  fail(failure: FakeLinearWebhookFailure): void {
    this.failure = failure;
  }

  create(input: unknown, authorization: string | null): Response {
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
    return Response.json({ data: { webhookCreate: { success: true, webhook: { id } } } });
  }
}
