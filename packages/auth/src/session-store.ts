/**
 * The CLI session file: owner-only, written atomically, and changed only under
 * a cross-process lock so concurrent processes (the worker, its task
 * subprocesses, a CLI command) never write a spent refresh token over a newer
 * one.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { readTextFileIfExists } from "./runtime";
import type { SupabaseAuthConfig } from "./types";

/** Contents of the session file. */
export interface StoredSession {
  accessToken: string;
  refreshToken: string;
  /** Access token expiry, epoch seconds. */
  expiresAt: number | null;
  user: {
    id: string;
    email: string | null;
    createdAt: string | null;
  };
}

/** A lock this old was left by a crashed process; holders keep theirs newer. */
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 60_000;
const LOCK_HEARTBEAT_MS = 5_000;
const LOCK_RETRY_MS = 50;

/** Read and validate the persisted session file, or `null` if missing or corrupt. */
export async function readStoredSession(config: SupabaseAuthConfig): Promise<StoredSession | null> {
  const content = await readTextFileIfExists(config.sessionFilePath);
  if (content === null) {
    return null;
  }

  try {
    const parsed = JSON.parse(content) as StoredSession;
    if (!parsed.accessToken || !parsed.refreshToken) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Replace the session file (temp file + rename), so readers never see a partial
 * write. A symlinked session file keeps its link. Call only while holding
 * {@link withSessionLock}.
 */
export async function writeStoredSession(
  config: SupabaseAuthConfig,
  session: StoredSession,
): Promise<void> {
  await mkdir(dirname(config.sessionFilePath), { recursive: true });
  const path = await realpath(config.sessionFilePath).catch(() => config.sessionFilePath);
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify(session, null, 2), { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function tryLock(lockPath: string, token: string): Promise<boolean> {
  try {
    await writeFile(lockPath, token, { mode: 0o600, flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

async function removeStaleLock(lockPath: string): Promise<void> {
  try {
    const { mtimeMs } = await stat(lockPath);
    if (Date.now() - mtimeMs > LOCK_STALE_MS) await rm(lockPath, { force: true });
  } catch {
    // Released meanwhile.
  }
}

/**
 * Run `fn` while holding the cross-process lock for the session file.
 *
 * @throws When the lock cannot be created, or another holder keeps it too long.
 */
export async function withSessionLock<T>(
  config: SupabaseAuthConfig,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = `${config.sessionFilePath}.lock`;
  await mkdir(dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (!(await tryLock(lockPath, token))) {
    await removeStaleLock(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for the session lock ${lockPath}`);
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
  const heartbeat = setInterval(() => {
    const now = new Date();
    // A missing lock counts as released, so a failed touch needs no handling.
    utimes(lockPath, now, now).catch(() => {});
  }, LOCK_HEARTBEAT_MS);
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      if ((await readFile(lockPath, "utf8")) === token) await rm(lockPath, { force: true });
    } catch {
      // Already gone.
    }
  }
}
