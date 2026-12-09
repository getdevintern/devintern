/**
 * Per-user private directories under the OS temp directory, and the shared
 * resolver for the default task output directory.
 *
 * The shared temp directory is world-writable, so a fixed name there may
 * already exist and belong to someone else. Locations that hold prompts and
 * ticket content use a per-user name and are checked before use.
 */

import type { Stats } from "node:fs";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const PRIVATE_DIR_MODE = 0o700;

/** Thrown when a private directory is a symlink, not a directory, or owned by another user. */
export class UnsafePrivateDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePrivateDirectoryError";
  }
}

/** Injectable environment for tests. */
export interface PrivateDirectoryDeps {
  /** Current uid; `undefined` skips the ownership check. */
  uid?: number | undefined;
  lstat?: (path: string) => Stats;
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** Stable per-user suffix: the uid, or a sanitized username where uids do not exist. */
export function userKey(): string {
  const uid = currentUid();
  if (uid !== undefined) return String(uid);
  return userInfo().username.replace(/[^a-zA-Z0-9._-]+/g, "-") || "user";
}

/** Per-user directory path `<tmpdir>/<name>-<uid>`. */
export function perUserTempDir(name: string): string {
  return join(tmpdir(), `${name}-${userKey()}`);
}

/** Default task output directory: `<tmpdir>/devintern-tasks-<uid>`. */
export function defaultOutputDir(): string {
  return perUserTempDir("devintern-tasks");
}

/** Task output base directory: `DEVINTERN_OUTPUT_DIR` when set, else the per-user default. */
export function resolveOutputBaseDir(): string {
  return process.env.DEVINTERN_OUTPUT_DIR || defaultOutputDir();
}

/**
 * Create `dir` with mode 0700 when missing. An existing `dir` must be a real
 * directory owned by the current user; a looser mode is tightened to 0700.
 *
 * @param dir - Directory to create or verify.
 * @param hint - Appended to the error message (how to choose another path).
 * @throws {UnsafePrivateDirectoryError} When `dir` is a symlink, not a
 *   directory, or owned by another user.
 */
export function ensurePrivateDirectory(
  dir: string,
  hint = "",
  deps: PrivateDirectoryDeps = {},
): void {
  try {
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch (error) {
    // A file in the way: reported below as "not a directory".
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = (deps.lstat ?? lstatSync)(dir);
  const uid = "uid" in deps ? deps.uid : currentUid();
  let problem: string | null = null;
  if (stat.isSymbolicLink()) problem = `${dir} is a symlink`;
  else if (!stat.isDirectory()) problem = `${dir} is not a directory`;
  else if (uid !== undefined && stat.uid !== uid) {
    problem = `${dir} is owned by uid ${stat.uid}, not the current user (uid ${uid})`;
  }
  if (problem) {
    throw new UnsafePrivateDirectoryError(
      `Refusing to use directory: ${problem}.${hint ? ` ${hint}` : ""}`,
    );
  }
  if ((stat.mode & 0o777) !== PRIVATE_DIR_MODE) chmodSync(dir, PRIVATE_DIR_MODE);
}

/**
 * Make the task output base directory ready: the default is checked like any
 * private directory; an explicit `DEVINTERN_OUTPUT_DIR` is the operator's
 * choice, so it is only created (mode 0700) when missing.
 *
 * @returns The base directory.
 */
export function ensureOutputBaseDir(deps: PrivateDirectoryDeps = {}): string {
  const explicit = process.env.DEVINTERN_OUTPUT_DIR;
  if (explicit) {
    mkdirSync(explicit, { recursive: true, mode: PRIVATE_DIR_MODE });
    return explicit;
  }
  const dir = defaultOutputDir();
  ensurePrivateDirectory(
    dir,
    "Remove it or set DEVINTERN_OUTPUT_DIR to a directory you own.",
    deps,
  );
  return dir;
}
