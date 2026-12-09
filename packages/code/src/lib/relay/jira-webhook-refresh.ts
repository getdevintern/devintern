/**
 * Keeps the Jira dynamic webhooks alive. Atlassian expires them after 30
 * days, so the worker refreshes any that expire in less than 10 days at
 * startup and then once a day. A failure is logged and recorded on the
 * credential for `worker doctor`; polling carries on as before.
 */

import { readdirSync } from "fs";
import { join } from "path";

import {
  getJiraAccessToken,
  JiraWebhookClient,
  loadJiraOAuthCredential,
  updateJiraOAuthCredential,
} from "@devintern/task-trackers";
import type { JiraCredentialScope } from "@devintern/task-trackers";

import { createRelayJiraRefresh } from "./jira-oauth-token";

/** Refresh webhooks that expire in less than this. */
export const JIRA_WEBHOOK_REFRESH_WINDOW_MS = 10 * 24 * 60 * 60 * 1000;

/** How often the worker checks. */
export const JIRA_WEBHOOK_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The Jira connections stored in a workspace: the workspace-wide one and each team's. */
export function listJiraCredentialScopes(workspaceDir: string): JiraCredentialScope[] {
  let files: string[];
  try {
    files = readdirSync(join(workspaceDir, "credentials"));
  } catch {
    return [];
  }
  const scopes: JiraCredentialScope[] = [];
  for (const file of files) {
    const match = /^jira(?:-(.+))?\.json$/.exec(file);
    if (match) scopes.push({ workspaceDir, ...(match[1] ? { team: match[1] } : {}) });
  }
  return scopes;
}

/** Result of one check of one connection. */
export interface JiraWebhookRefreshResult {
  team?: string;
  status: "refreshed" | "not_due" | "skipped" | "failed";
  message?: string;
}

/** Dependencies of a refresh pass; all optional outside tests. */
export interface JiraWebhookRefreshDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Token source; defaults to the stored credential refreshed through the relay. */
  getAccessToken?: (scope: JiraCredentialScope) => () => Promise<string>;
  log?: (message: string) => void;
}

async function refreshOne(
  scope: JiraCredentialScope,
  deps: JiraWebhookRefreshDeps,
): Promise<JiraWebhookRefreshResult> {
  const team = scope.team;
  const credential = loadJiraOAuthCredential(scope);
  const now = (deps.now ?? Date.now)();
  if (!credential?.webhook || credential.needsReauth) return { team, status: "skipped" };
  const { webhook } = credential;
  if (webhook.expiresAt - now >= JIRA_WEBHOOK_REFRESH_WINDOW_MS) return { team, status: "not_due" };
  try {
    const getAccessToken =
      deps.getAccessToken?.(scope) ??
      (() =>
        getJiraAccessToken({
          ...scope,
          refreshTokens: createRelayJiraRefresh({ fetchImpl: deps.fetchImpl }),
        }));
    const client = new JiraWebhookClient({
      getAccessToken,
      cloudId: credential.cloudId,
      fetchImpl: deps.fetchImpl,
      now: deps.now,
    });
    const expiresAt = await client.refresh(webhook.ids);
    await updateJiraOAuthCredential(scope, (current) => {
      const { webhookError: _cleared, ...rest } = current;
      return current.webhook ? { ...rest, webhook: { ...current.webhook, expiresAt } } : rest;
    });
    return { team, status: "refreshed" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A webhook that already expired is gone; only connecting again registers a new one.
    const advice =
      webhook.expiresAt <= now
        ? ". The webhook expired; run `devintern worker connect jira` to register a new one."
        : "";
    await updateJiraOAuthCredential(scope, (current) => ({
      ...current,
      webhookError: { message: `${message}${advice}`, at: now },
    })).catch(() => {});
    return { team, status: "failed", message };
  }
}

/** Check every stored Jira connection once and refresh the webhooks that are due. */
export async function refreshJiraWebhooks(
  workspaceDir: string,
  deps: JiraWebhookRefreshDeps = {},
): Promise<JiraWebhookRefreshResult[]> {
  const log = deps.log ?? ((message: string) => console.log(message));
  const results: JiraWebhookRefreshResult[] = [];
  for (const scope of listJiraCredentialScopes(workspaceDir)) {
    const result = await refreshOne(scope, deps);
    results.push(result);
    const label = `Jira${scope.team ? ` (team "${scope.team}")` : ""}`;
    if (result.status === "refreshed") log(`🔔 ${label}: webhook refreshed`);
    if (result.status === "failed") {
      log(`⚠️  ${label}: webhook refresh failed, polling continues: ${result.message}`);
    }
  }
  return results;
}

/**
 * Refresh at startup and once a day.
 *
 * @returns A stop function for the worker's shutdown
 */
export function startJiraWebhookRefresher(
  workspaceDir: string,
  deps: JiraWebhookRefreshDeps & { intervalMs?: number } = {},
): () => void {
  const run = () => {
    refreshJiraWebhooks(workspaceDir, deps).catch((error) => {
      console.error(`⚠️  Jira webhook refresh failed: ${(error as Error).message}`);
    });
  };
  run();
  const timer = setInterval(run, deps.intervalMs ?? JIRA_WEBHOOK_CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
