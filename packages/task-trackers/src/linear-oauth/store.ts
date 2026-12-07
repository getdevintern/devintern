/**
 * Linear OAuth token store: `<workspace>/credentials/linear.json`, or
 * `linear-<team>.json` for a team-scoped connection. Owner-only files, written
 * atomically under a per-credential lock so concurrent processes (the worker
 * and its task subprocesses) never lose a rotated refresh token.
 */

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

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

/** Team names become file names, so only workspace-style slugs are accepted. */
const TEAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 60_000;
const LOCK_HEARTBEAT_MS = 5_000;
const LOCK_RETRY_MS = 50;

/**
 * Path of the credential file for a scope.
 *
 * @throws When the team name cannot be used as a file name
 */
export function linearOAuthCredentialPath(scope: LinearCredentialScope): string {
  if (scope.team !== undefined && !TEAM_PATTERN.test(scope.team)) {
    throw new Error(`Invalid team name "${scope.team}" for a Linear credential.`);
  }
  const file = scope.team ? `linear-${scope.team}.json` : "linear.json";
  return join(scope.workspaceDir, "credentials", file);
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
  const path = linearOAuthCredentialPath(scope);
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function tryLock(lockPath: string, token: string): boolean {
  try {
    writeFileSync(lockPath, token, { mode: 0o600, flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** A holder refreshes the lock's mtime, so an old one was left by a crash. */
function removeStaleLock(lockPath: string): void {
  try {
    if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) rmSync(lockPath, { force: true });
  } catch {
    // Released meanwhile.
  }
}

/** Run `fn` while holding the cross-process lock for one credential file. */
export async function withLinearCredentialLock<T>(
  scope: LinearCredentialScope,
  fn: () => Promise<T>,
): Promise<T> {
  const path = linearOAuthCredentialPath(scope);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (!tryLock(lockPath, token)) {
    removeStaleLock(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for the Linear credential lock ${lockPath}`);
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockPath, now, now);
    } catch {
      // The next acquirer treats a missing lock as released.
    }
  }, LOCK_HEARTBEAT_MS);
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      if (readFileSync(lockPath, "utf8") === token) rmSync(lockPath, { force: true });
    } catch {
      // Already gone.
    }
  }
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
