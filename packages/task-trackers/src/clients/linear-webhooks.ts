/**
 * Linear webhook GraphQL, used by `LinearClient`.
 *
 * https://linear.app/developers/webhooks
 */

import { z } from "zod";
import type { WebhookSync } from "./webhook-sync.ts";

type LinearRequest = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;

const RESOURCE_TYPES = ["Issue"];

const webhookPageSchema = z.object({
  webhooks: z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        /** Null for OAuth application webhooks. */
        url: z.string().nullish(),
        enabled: z.boolean(),
        resourceTypes: z.array(z.string()),
      }),
    ),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
  }),
});

type LinearWebhook = z.infer<typeof webhookPageSchema>["webhooks"]["nodes"][number];

async function findWebhooks(request: LinearRequest, url: string): Promise<LinearWebhook[]> {
  const found: LinearWebhook[] = [];
  let after: string | undefined;
  do {
    const { webhooks } = webhookPageSchema.parse(
      await request<unknown>(
        `query Webhooks($after: String) {
          webhooks(first: 100, after: $after) {
            nodes { id url enabled resourceTypes }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { after },
      ),
    );
    found.push(...webhooks.nodes.filter((webhook) => webhook.url === url));
    after = webhooks.pageInfo.hasNextPage ? (webhooks.pageInfo.endCursor ?? undefined) : undefined;
  } while (after);
  return found;
}

/**
 * Deliver Issue events of all public teams to `url`, signed with `secret`.
 *
 * An existing webhook for `url` is updated instead of adding a second one. The
 * update always sends the secret: the receiver was just given a new one, and
 * would reject deliveries signed with the old.
 */
export async function ensureLinearWebhook(
  request: LinearRequest,
  url: string,
  secret: string,
): Promise<WebhookSync> {
  const existing = await findWebhooks(request, url);
  const webhook = existing.find(({ enabled }) => enabled) ?? existing[0];
  if (!webhook) {
    const data = await request<{
      webhookCreate: { success: boolean; webhook: { id: string } | null };
    }>(
      `mutation CreateWebhook($input: WebhookCreateInput!) {
        webhookCreate(input: $input) { success webhook { id } }
      }`,
      { input: { url, secret, allPublicTeams: true, resourceTypes: RESOURCE_TYPES } },
    );
    if (!data.webhookCreate.success || !data.webhookCreate.webhook) {
      throw new Error("Linear webhook creation did not succeed");
    }
    return { ids: [data.webhookCreate.webhook.id], status: "created", duplicateIds: [] };
  }

  const data = await request<{ webhookUpdate: { success: boolean } }>(
    `mutation UpdateWebhook($id: String!, $input: WebhookUpdateInput!) {
      webhookUpdate(id: $id, input: $input) { success }
    }`,
    { id: webhook.id, input: { secret, enabled: true, resourceTypes: RESOURCE_TYPES } },
  );
  if (!data.webhookUpdate.success) {
    throw new Error(`Linear webhook update did not succeed (${webhook.id})`);
  }
  const working = webhook.enabled && RESOURCE_TYPES.every((t) => webhook.resourceTypes.includes(t));
  return {
    ids: [webhook.id],
    status: working ? "unchanged" : "repaired",
    duplicateIds: existing
      .filter(({ id, enabled }) => enabled && id !== webhook.id)
      .map(({ id }) => id),
  };
}
