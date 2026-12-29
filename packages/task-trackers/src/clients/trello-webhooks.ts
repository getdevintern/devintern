/**
 * Trello webhooks, used by `TrelloClient`.
 *
 * https://developer.atlassian.com/cloud/trello/guides/rest-api/webhooks/
 */

import { z } from "zod";
import type { WebhookSync } from "./webhook-sync.ts";

type TrelloRequest = (
  endpoint: string,
  method?: string,
  body?: Record<string, string>,
) => Promise<unknown>;

const webhookSchema = z.object({
  id: z.string(),
  idModel: z.string(),
  callbackURL: z.string(),
  active: z.boolean(),
});
const createdSchema = webhookSchema.pick({ id: true });

/**
 * Deliver a model's (typically a board's) events to `callbackUrl`.
 *
 * Trello lists webhooks per token, so one created with another token is not
 * found. A webhook Trello disabled after repeated failures is switched back on.
 *
 * @param idModel - 24-character id; Trello does not accept the short one here.
 */
export async function ensureTrelloWebhook(
  request: TrelloRequest,
  apiToken: string,
  callbackUrl: string,
  idModel: string,
): Promise<WebhookSync> {
  const existing = z
    .array(webhookSchema)
    .parse(await request(`/tokens/${encodeURIComponent(apiToken)}/webhooks`))
    .filter((webhook) => webhook.callbackURL === callbackUrl && webhook.idModel === idModel);
  const webhook = existing.find(({ active }) => active) ?? existing[0];
  if (!webhook) {
    const created = createdSchema.parse(
      await request("/webhooks", "POST", {
        callbackURL: callbackUrl,
        idModel,
        description: "DevIntern relay",
      }),
    );
    return { ids: [created.id], status: "created", duplicateIds: [] };
  }
  if (!webhook.active) {
    const updated = webhookSchema.parse(
      await request(`/webhooks/${webhook.id}`, "PUT", { active: "true" }),
    );
    if (!updated.active) {
      throw new Error(`Trello kept the existing webhook ${webhook.id} disabled`);
    }
    return { ids: [webhook.id], status: "repaired", duplicateIds: [] };
  }
  return {
    ids: [webhook.id],
    status: "unchanged",
    duplicateIds: existing
      .filter(({ id, active }) => active && id !== webhook.id)
      .map(({ id }) => id),
  };
}
