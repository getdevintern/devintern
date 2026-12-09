/**
 * Jira OAuth token store: `<workspace>/credentials/jira.json`, or
 * `jira-<team>.json` for a team-scoped connection. Owner-only files, written
 * atomically under a per-credential lock (see `../credential-store`).
 */

import { readFileSync } from "node:fs";

import {
  credentialFilePath,
  withCredentialLock,
  writeCredentialFile,
} from "../credential-store/index.ts";

import type { JiraWebhookState } from "./webhooks.ts";

/** Contents of one stored Jira Cloud OAuth connection. */
export interface JiraOAuthCredential {
  version: 1;
  accessToken: string;
  refreshToken: string;
  /** Access token expiry, epoch milliseconds. */
  expiresAt: number;
  /** Atlassian site the tokens are valid for; the API base is built from it. */
  cloudId: string;
  /** Site URL for browse links, e.g. `https://acme.atlassian.net`. */
  siteUrl: string;
  siteName: string;
  /** Atlassian account that authorized; comments and transitions appear as it. */
  accountId: string;
  accountName: string;
  scopes: string[];
  /** OAuth app the tokens belong to. */
  clientId: string;
  /** `state` of the authorization that created it, so a waiting command can recognise its own. */
  authorizationState?: string;
  /** Atlassian rejected the refresh token; the user has to connect again. */
  needsReauth?: boolean;
  /** The dynamic webhook the worker registered for this site, with its expiry. */
  webhook?: JiraWebhookState;
  /** Last webhook registration or refresh failure; the worker keeps polling. Cleared on success. */
  webhookError?: { message: string; at: number };
}

/** Which stored credential: a workspace, and optionally one of its teams. */
export interface JiraCredentialScope {
  workspaceDir: string;
  team?: string;
}

/**
 * Path of the credential file for a scope.
 *
 * @throws When the team name cannot be used as a file name
 */
export function jiraOAuthCredentialPath(scope: JiraCredentialScope): string {
  return credentialFilePath("Jira", scope);
}

const REQUIRED_STRINGS = [
  "accessToken",
  "refreshToken",
  "cloudId",
  "siteUrl",
  "siteName",
  "accountId",
  "accountName",
  "clientId",
];

function parseCredential(value: unknown): JiraOAuthCredential | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || typeof data.expiresAt !== "number") return null;
  if (REQUIRED_STRINGS.some((key) => typeof data[key] !== "string")) return null;
  if (!Array.isArray(data.scopes)) return null;
  return data as unknown as JiraOAuthCredential;
}

/** The stored credential, or null when there is none or it cannot be read. */
export function loadJiraOAuthCredential(scope: JiraCredentialScope): JiraOAuthCredential | null {
  try {
    return parseCredential(JSON.parse(readFileSync(jiraOAuthCredentialPath(scope), "utf8")));
  } catch {
    return null;
  }
}

/** Atomic owner-only write (temp file + rename). Call only while holding the lock. */
export function writeJiraOAuthCredential(
  credential: JiraOAuthCredential,
  scope: JiraCredentialScope,
): void {
  writeCredentialFile(jiraOAuthCredentialPath(scope), credential);
}

/** Run `fn` while holding the cross-process lock for one credential file. */
export async function withJiraCredentialLock<T>(
  scope: JiraCredentialScope,
  fn: () => Promise<T>,
): Promise<T> {
  return withCredentialLock("Jira", jiraOAuthCredentialPath(scope), fn);
}

/** Store a credential (mode 0600, atomic, under the lock). */
export async function saveJiraOAuthCredential(
  credential: JiraOAuthCredential,
  scope: JiraCredentialScope,
): Promise<void> {
  await withJiraCredentialLock(scope, async () => {
    writeJiraOAuthCredential(credential, scope);
  });
}

/**
 * Change one stored credential in place under the lock, so a concurrent token
 * refresh is never overwritten with a stale copy. Does nothing when none is stored.
 *
 * @returns The credential as written, or null when there was none
 */
export async function updateJiraOAuthCredential(
  scope: JiraCredentialScope,
  change: (credential: JiraOAuthCredential) => JiraOAuthCredential,
): Promise<JiraOAuthCredential | null> {
  return withJiraCredentialLock(scope, async () => {
    const current = loadJiraOAuthCredential(scope);
    if (!current) return null;
    const next = change(current);
    writeJiraOAuthCredential(next, scope);
    return next;
  });
}
