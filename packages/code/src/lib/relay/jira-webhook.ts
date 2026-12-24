/**
 * The dynamic webhook behind a Jira OAuth connection. The worker owns it:
 * `connect jira` registers it (or leaves it alone / replaces it), the worker
 * keeps it alive (`jira-webhook-refresh.ts`), `--disconnect` deletes it.
 *
 * Nothing here throws on an Atlassian failure that polling can cover: the
 * failure is stored on the credential (`webhookError`) for `worker doctor`.
 */

import {
  JIRA_WEBHOOK_INGEST_PATH,
  JiraWebhookClient,
  JiraWebhookError,
  loadJiraOAuthCredential,
  normalizeProjectKeys,
  sameProjectKeys,
  updateJiraOAuthCredential,
} from "@devintern/task-trackers";
import type { JiraCredentialScope, JiraWebhookState } from "@devintern/task-trackers";

/** Where Atlassian is told to deliver: `<relay origin>/ingest/jira-app`. */
export function jiraWebhookUrl(relayUrl: string): string {
  return `${new URL(relayUrl).origin}${JIRA_WEBHOOK_INGEST_PATH}`;
}

/** What a webhook step needs from its caller. */
export interface JiraWebhookDeps {
  scope: JiraCredentialScope;
  /** A fresh Jira access token (refreshed through the relay when needed). */
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function clientFor(deps: JiraWebhookDeps, cloudId: string): JiraWebhookClient {
  return new JiraWebhookClient({
    getAccessToken: deps.getAccessToken,
    cloudId,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
  });
}

/** Keep the outcome on the credential, next to the tokens (not a new file). */
async function recordWebhook(
  deps: JiraWebhookDeps,
  result: { webhook?: JiraWebhookState | null; error?: string },
): Promise<void> {
  const at = (deps.now ?? Date.now)();
  await updateJiraOAuthCredential(deps.scope, (credential) => {
    const { webhook: _old, webhookError: _error, ...rest } = credential;
    const webhook = result.webhook === undefined ? credential.webhook : result.webhook;
    return {
      ...rest,
      ...(webhook ? { webhook } : {}),
      ...(result.error ? { webhookError: { message: result.error, at } } : {}),
    };
  });
}

function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What `connect jira` did about the webhook. */
export interface JiraWebhookSync {
  /** Ids to hand to `register-jira-app`; empty when polling is all there is. */
  ids: number[];
  status: "registered" | "replaced" | "unchanged" | "failed";
  expiresAt?: number;
  error?: string;
}

/**
 * Make sure one webhook covers `projectKeys`: register it, replace it when the
 * project set (or relay) changed, or leave a live one alone.
 *
 * @param projectKeys - Projects from workspace.toml for this team or workspace
 * @param relayUrl - The relay the connection is paired with
 */
export async function syncJiraWebhook(
  deps: JiraWebhookDeps & { relayUrl: string; projectKeys: readonly string[] },
): Promise<JiraWebhookSync> {
  const credential = loadJiraOAuthCredential(deps.scope);
  if (!credential) return { ids: [], status: "failed", error: "no Jira credential is stored" };
  const existing = credential.webhook;
  const keys = normalizeProjectKeys(deps.projectKeys);
  const now = (deps.now ?? Date.now)();
  try {
    if (keys.length === 0) {
      throw new Error(
        "no Jira project key to filter on; set JIRA_DEFAULT_PROJECT_KEY or a project in the task query",
      );
    }
    const url = jiraWebhookUrl(deps.relayUrl);
    const client = clientFor(deps, credential.cloudId);
    if (
      existing &&
      existing.url === url &&
      existing.expiresAt > now &&
      sameProjectKeys(existing.projectKeys, keys)
    ) {
      // Same projects: leave it alone, unless Atlassian no longer has it.
      const live = await client.list();
      const alive = existing.ids.every((id) => live.some((hook) => hook.id === id));
      if (alive) {
        const expiresAt =
          live.find((hook) => hook.id === existing.ids[0])?.expiresAt ?? existing.expiresAt;
        await recordWebhook(deps, { webhook: { ...existing, expiresAt } });
        return { ids: existing.ids, status: "unchanged", expiresAt };
      }
    }
    // Register first, so a refused registration keeps the old webhook working.
    const webhook = await client.register(url, keys);
    await recordWebhook(deps, { webhook });
    if (existing) await client.delete(existing.ids).catch(() => {});
    return {
      ids: webhook.ids,
      status: existing ? "replaced" : "registered",
      expiresAt: webhook.expiresAt,
    };
  } catch (error) {
    const message = describeFailure(error);
    await recordWebhook(deps, { error: message }).catch(() => {});
    return {
      ids: existing && existing.expiresAt > now ? existing.ids : [],
      status: "failed",
      error: message,
    };
  }
}

/**
 * Delete the connection's webhook at Atlassian. Best effort: the relay drops
 * the route either way, so a dead token must not block `--disconnect`.
 *
 * @returns An error message when the webhook may still exist, else null
 */
export async function deleteJiraWebhook(deps: JiraWebhookDeps): Promise<string | null> {
  const credential = loadJiraOAuthCredential(deps.scope);
  if (!credential?.webhook) return null;
  try {
    await clientFor(deps, credential.cloudId).delete(credential.webhook.ids);
    return null;
  } catch (error) {
    // An expired grant cannot delete anything; Atlassian removes the webhook itself in 30 days.
    return error instanceof JiraWebhookError || error instanceof Error
      ? error.message
      : describeFailure(error);
  }
}
