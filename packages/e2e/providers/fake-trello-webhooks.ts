/** Webhook routes of the Trello fake: create, list per token, and update. */

import { textResponse } from "./fake-auth";
import { json, readForm } from "./fake-trello-http";
import { probeWebhookTarget } from "./fake-webhook-probe";

/** One `POST /1/webhooks` request and the status it was answered with. */
export interface FakeTrelloWebhookRequest {
  callbackURL: string | undefined;
  idModel: string | undefined;
  status: number;
  /** Id of the webhook created, when one was. */
  id?: string;
}

/** A webhook the fake holds. */
export interface FakeTrelloWebhook {
  id: string;
  callbackURL: string;
  idModel: string;
  active: boolean;
}

export class FakeTrelloWebhooks {
  /** Creations received, refused ones included. */
  readonly requests: FakeTrelloWebhookRequest[] = [];
  /** Webhooks of the token; a test may add to them or deactivate one. */
  readonly live: FakeTrelloWebhook[] = [];
  private rejection: { status: number; message: string } | undefined;
  /**
   * Refuse a second webhook for the same callback and model. Atlassian's REST
   * and webhook docs do not describe this; the 400 and its text are what a user
   * quoted from Trello (2020):
   * https://community.n8n.io/t/workflow-started-by-a-trello-trigger-occasionally-fails-to-activate/825
   */
  refuseDuplicates = false;

  constructor(private readonly boardId: string) {}

  /** Answer later webhook creations with this plain-text error. */
  reject(status: number, message: string): void {
    this.rejection = { status, message };
  }

  /** Like Trello: the model must be a full id and the callback must answer a `HEAD`. */
  async create(request: Request): Promise<Response> {
    const { callbackURL, idModel } = await readForm(request);
    let failure = this.rejection;
    if (!failure && idModel !== this.boardId) failure = { status: 400, message: "invalid id" };
    const exists = this.live.some(
      (made) => made.callbackURL === callbackURL && made.idModel === idModel,
    );
    if (!failure && this.refuseDuplicates && exists) {
      failure = {
        status: 400,
        message: "A webhook with that callback, model, and token already exists",
      };
    }
    if (!failure) {
      const probe = await probeWebhookTarget(callbackURL ?? "", { method: "HEAD" });
      if (probe?.status !== 200) {
        failure = { status: 400, message: "callback URL did not return 200" };
      }
    }
    const status = failure?.status ?? 200;
    const id = failure ? undefined : `e2eb00c0${String(this.requests.length).padStart(16, "0")}`;
    this.requests.push({ callbackURL, idModel, status, ...(id ? { id } : {}) });
    if (failure || !id) return textResponse(failure?.message ?? "", status);
    const webhook = { id, callbackURL: callbackURL!, idModel: idModel!, active: true };
    this.live.push(webhook);
    return json(webhook);
  }

  /** `GET /1/tokens/{token}/webhooks`. */
  list(): Response {
    return json(this.live);
  }

  /** `PUT /1/webhooks/{id}`; only `active` is supported. */
  async update(id: string, request: Request): Promise<Response> {
    const { active } = await readForm(request);
    const webhook = this.live.find((entry) => entry.id === id);
    if (!webhook) return textResponse("The requested resource was not found.", 404);
    if (active !== undefined) webhook.active = active === "true";
    return json(webhook);
  }
}
