/**
 * Owner-only credential files shared by the OAuth stores (Linear, Jira): the
 * per-credential cross-process lock and the atomic write. Concurrent processes
 * (the worker and its task subprocesses) must never lose a rotated refresh
 * token, so every read-modify-write runs under {@link withCredentialLock}.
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

/** Team names become file names, so only workspace-style slugs are accepted. */
const TEAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 60_000;
const LOCK_HEARTBEAT_MS = 5_000;
const LOCK_RETRY_MS = 50;

/**
 * `<workspace>/credentials/<provider>.json`, or `<provider>-<team>.json` for a
 * team-scoped credential.
 *
 * @param provider - Display name for errors (`Linear`); the file prefix is its lower case
 * @throws When the team name cannot be used as a file name
 */
export function credentialFilePath(
  provider: string,
  scope: { workspaceDir: string; team?: string },
): string {
  if (scope.team !== undefined && !TEAM_PATTERN.test(scope.team)) {
    throw new Error(`Invalid team name "${scope.team}" for a ${provider} credential.`);
  }
  const prefix = provider.toLowerCase();
  const file = scope.team ? `${prefix}-${scope.team}.json` : `${prefix}.json`;
  return join(scope.workspaceDir, "credentials", file);
}

/** Atomic owner-only write (temp file + rename). Call only while holding the lock. */
export function writeCredentialFile(path: string, credential: unknown): void {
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

/**
 * Run `fn` while holding the cross-process lock for one credential file.
 *
 * @param provider - Display name for the timeout error
 */
export async function withCredentialLock<T>(
  provider: string,
  path: string,
  fn: () => Promise<T>,
): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (!tryLock(lockPath, token)) {
    removeStaleLock(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for the ${provider} credential lock ${lockPath}`);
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
