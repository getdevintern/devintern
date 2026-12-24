/**
 * Linear OAuth token store: `<workspace>/credentials/linear.json`, or
 * `linear-<team>.json` for a team-scoped connection. Owner-only files, written
 * atomically under a per-credential lock so concurrent processes (the worker
 * and its task subprocesses) never lose a rotated refresh token.
 */

import { readFileSync } from "node:fs";

import {
  credentialFilePath,
  withCredentialLock,
  writeCredentialFile,
} from "../credential-store/index.ts";

/** Contents of one stored Linear OAuth connection. */
export interface LinearOAuthCredential {
  version: 1;
  accessToken: string;
  refreshToken: string;
  /** Access token expiry, epoch milliseconds. */
  expiresAt: number;
  organizationId: string;
  organizationName: string;
  appUserId: string;
  scopes: string[];
  /** OAuth app the tokens belong to; refreshing needs it. */
  clientId: string;
  /** `state` of the authorization that created it, so a waiting command can recognise its own. */
  authorizationState?: string;
  /** Linear rejected the refresh token; the user has to connect again. */
  needsReauth?: boolean;
}

/** Which stored credential: a workspace, and optionally one of its teams. */
export interface LinearCredentialScope {
  workspaceDir: string;
  team?: string;
}

/**
 * Path of the credential file for a scope.
 *
 * @throws When the team name cannot be used as a file name
 */
export function linearOAuthCredentialPath(scope: LinearCredentialScope): string {
  return credentialFilePath("Linear", scope);
}

function parseCredential(value: unknown): LinearOAuthCredential | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  const strings = [
    "accessToken",
    "refreshToken",
    "organizationId",
    "organizationName",
    "appUserId",
    "clientId",
  ];
  if (data.version !== 1 || typeof data.expiresAt !== "number") return null;
  if (strings.some((key) => typeof data[key] !== "string") || !Array.isArray(data.scopes)) {
    return null;
  }
  return data as unknown as LinearOAuthCredential;
}

/** The stored credential, or null when there is none or it cannot be read. */
export function loadLinearOAuthCredential(
  scope: LinearCredentialScope,
): LinearOAuthCredential | null {
  try {
    return parseCredential(JSON.parse(readFileSync(linearOAuthCredentialPath(scope), "utf8")));
  } catch {
    return null;
  }
}

/** Atomic owner-only write (temp file + rename). Call only while holding the lock. */
export function writeLinearOAuthCredential(
  credential: LinearOAuthCredential,
  scope: LinearCredentialScope,
): void {
  writeCredentialFile(linearOAuthCredentialPath(scope), credential);
}

/** Run `fn` while holding the cross-process lock for one credential file. */
export async function withLinearCredentialLock<T>(
  scope: LinearCredentialScope,
  fn: () => Promise<T>,
): Promise<T> {
  return withCredentialLock("Linear", linearOAuthCredentialPath(scope), fn);
}

/** Store a credential (mode 0600, atomic, under the lock). */
export async function saveLinearOAuthCredential(
  credential: LinearOAuthCredential,
  scope: LinearCredentialScope,
): Promise<void> {
  await withLinearCredentialLock(scope, async () => {
    writeLinearOAuthCredential(credential, scope);
  });
}
