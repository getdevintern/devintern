/**
 * Azure DevOps Service Hook subscriptions, used by `AzureDevOpsClient`.
 *
 * https://learn.microsoft.com/en-us/rest/api/azure/devops/hooks/subscriptions
 */

import { z } from "zod";
import { parseResourceId } from "./azure-devops-responses.ts";
import type { WebhookSync } from "./webhook-sync.ts";

/** Request helper taking a path below the organization root. */
type AzureDevOpsRequest = (path: string, method?: string, body?: unknown) => Promise<unknown>;

const EVENT_TYPES = ["workitem.created", "workitem.updated"];

const inputs = z.record(z.string(), z.unknown()).catch(() => ({}));
const subscriptionsSchema = z.object({
  value: z.array(
    z.object({
      id: z.string(),
      eventType: z.string(),
      /** Omitted by the API for some subscriptions; those are not disabled. */
      status: z.string().nullish(),
      publisherInputs: inputs,
      consumerInputs: inputs,
    }),
  ),
});

type Subscription = z.infer<typeof subscriptionsSchema>["value"][number];

/** `onProbation` still delivers; every `disabledBy…` status does not. */
function isActive({ status }: Subscription): boolean {
  return !status?.startsWith("disabled");
}

/**
 * Deliver a project's work item events to `targetUrl`, with one subscription
 * per event type.
 *
 * Azure DevOps accepts identical subscriptions and then delivers every event
 * once per copy, so only missing ones are created. A disabled subscription is
 * replaced; the API does not document switching one back on.
 */
export async function ensureAzureDevOpsWebhooks(
  request: AzureDevOpsRequest,
  projectId: string,
  targetUrl: string,
): Promise<WebhookSync> {
  const existing = subscriptionsSchema
    .parse(
      await request(
        "/_apis/hooks/subscriptions?publisherId=tfs&consumerId=webHooks&consumerActionId=httpRequest&api-version=7.0",
      ),
    )
    .value.filter(
      ({ eventType, publisherInputs, consumerInputs }) =>
        EVENT_TYPES.includes(eventType) &&
        publisherInputs.projectId === projectId &&
        consumerInputs.url === targetUrl,
    );

  const ids: string[] = [];
  const duplicateIds: string[] = [];
  let created = 0;
  for (const eventType of EVENT_TYPES) {
    const [working, ...duplicates] = existing.filter(
      (subscription) => subscription.eventType === eventType && isActive(subscription),
    );
    if (working) {
      ids.push(working.id);
      duplicateIds.push(...duplicates.map(({ id }) => id));
      continue;
    }
    const id = parseResourceId(
      await request("/_apis/hooks/subscriptions?api-version=7.0", "POST", {
        publisherId: "tfs",
        eventType,
        resourceVersion: "1.0",
        consumerId: "webHooks",
        consumerActionId: "httpRequest",
        publisherInputs: { projectId },
        consumerInputs: { url: targetUrl },
      }),
    );
    if (id) ids.push(id);
    created++;
    for (const disabled of existing.filter((entry) => entry.eventType === eventType)) {
      // Best effort: a disabled subscription left behind delivers nothing.
      await request(`/_apis/hooks/subscriptions/${disabled.id}?api-version=7.0`, "DELETE").catch(
        () => {},
      );
    }
  }
  const status = created === 0 ? "unchanged" : existing.length === 0 ? "created" : "repaired";
  return { ids, status, duplicateIds };
}
