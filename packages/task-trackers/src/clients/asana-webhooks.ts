/**
 * Asana webhooks, used by `AsanaClient`.
 *
 * https://developers.asana.com/docs/webhooks-guide
 */

import { z } from "zod";
import type { WebhookSync } from "./webhook-sync.ts";

/** The authenticated request helpers of `AsanaClient`. */
interface AsanaApi {
  request: (endpoint: string, method?: string, body?: Record<string, unknown>) => Promise<unknown>;
  requestPage: (endpoint: string) => Promise<{ data: unknown; nextOffset: string | undefined }>;
}

const projectSchema = z.object({ workspace: z.object({ gid: z.string() }) });
const createdSchema = z.object({ gid: z.string() });
const webhooksSchema = z.array(
  z.object({
    gid: z.string(),
    active: z.boolean(),
    target: z.string(),
    resource: z.object({ gid: z.string() }).nullish(),
  }),
);

type AsanaWebhook = z.infer<typeof webhooksSchema>[number];

/** The token's webhooks from `resourceGid` to `targetUrl`. */
async function findWebhooks(
  api: AsanaApi,
  resourceGid: string,
  targetUrl: string,
): Promise<AsanaWebhook[]> {
  // Listing webhooks requires the workspace, which is not configured.
  const project = projectSchema.parse(
    await api.request(`/projects/${encodeURIComponent(resourceGid)}?opt_fields=workspace.gid`),
  );
  const found: AsanaWebhook[] = [];
  let offset: string | undefined;
  do {
    const params = new URLSearchParams({
      workspace: project.workspace.gid,
      resource: resourceGid,
      limit: "100",
      ...(offset ? { offset } : {}),
    });
    const page = await api.requestPage(`/webhooks?${params}`);
    found.push(
      ...webhooksSchema
        .parse(page.data)
        .filter(({ target, resource }) => target === targetUrl && resource?.gid === resourceGid),
    );
    offset = page.nextOffset;
  } while (offset);
  return found;
}

/**
 * Deliver a project's events to `targetUrl`.
 *
 * An active webhook is kept as is: Asana shares the signing secret only in the
 * creation handshake, so the target already has it. `active` is read-only, so
 * an inactive webhook is deleted and created again.
 */
export async function ensureAsanaWebhook(
  api: AsanaApi,
  resourceGid: string,
  targetUrl: string,
): Promise<WebhookSync> {
  const existing = await findWebhooks(api, resourceGid, targetUrl);
  const [working, ...duplicates] = existing.filter(({ active }) => active);
  if (working) {
    return {
      ids: [working.gid],
      status: "unchanged",
      duplicateIds: duplicates.map(({ gid }) => gid),
    };
  }
  // Delete first: Asana may refuse a second webhook for the same project and target.
  for (const { gid } of existing) await api.request(`/webhooks/${gid}`, "DELETE");
  const created = createdSchema.parse(
    await api.request("/webhooks", "POST", {
      data: { resource: resourceGid, target: targetUrl },
    }),
  );
  return {
    ids: [created.gid],
    status: existing.length > 0 ? "repaired" : "created",
    duplicateIds: [],
  };
}
