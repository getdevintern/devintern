/**
 * Sweep stale DevIntern-owned directories out of the OS temp directory.
 *
 * Per-run temp dirs (sandbox settings, nono profiles, test state, probe homes)
 * are removed by their owners, but a SIGKILLed or timed-out process never runs
 * its cleanup. On a busy worker host those leftovers accumulate by the
 * thousands and can exhaust a tmpfs's inode table. This sweep removes such
 * debris once it is clearly abandoned.
 *
 * Only directories that start with `devintern-`, are owned by the current
 * user, and have not been modified for {@link DEFAULT_STALE_TEMP_MAX_AGE_MS}
 * are removed. Long-lived DevIntern locations under tmpdir are never touched.
 * The sweep is best-effort and never throws.
 */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEVINTERN_TEMP_PREFIX = "devintern-";

/** Abandoned per-run dirs older than this are removed. */
export const DEFAULT_STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Long-lived DevIntern dirs under tmpdir: the default task output dir, the
 * prompt-file dir, and the legacy webhook queue location (still read for
 * migration).
 */
const PROTECTED_NAMES = new Set(["devintern-tasks", "devintern-prompts", "devintern-webhooks"]);

/** Per-user variants (`<name>-<uid>`) of the long-lived dirs above. */
const PROTECTED_PREFIXES_PER_USER = ["devintern-tasks-", "devintern-prompts-"];

/** Review worktree roots (`devintern-review-*`) are managed by their leases. */
const PROTECTED_PREFIXES = ["devintern-review-", ...PROTECTED_PREFIXES_PER_USER];

export interface StaleTempSweepOptions {
  /** Directory to scan; defaults to the OS tmpdir. */
  root?: string;
  /** Current time in ms; injectable for tests. */
  now?: number;
  /** Minimum age (by mtime) before a dir counts as stale. */
  maxAgeMs?: number;
  /**
   * Only remove dirs owned by this uid. Defaults to the current process uid;
   * `null` disables the check (platforms without uids).
   */
  uid?: number | null;
}

export interface StaleTempSweepResult {
  /** Absolute paths that were removed. */
  removed: string[];
  /** Absolute paths that matched but could not be removed. */
  failed: string[];
}

function isSweepableName(name: string): boolean {
  if (!name.startsWith(DEVINTERN_TEMP_PREFIX)) return false;
  if (PROTECTED_NAMES.has(name)) return false;
  return !PROTECTED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function currentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function isStaleOwnedDir(path: string, cutoff: number, uid: number | null): boolean {
  try {
    // lstat: a symlink is never followed, so a link named devintern-* cannot
    // redirect the sweep to someone else's directory.
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return false;
    if (uid !== null && stat.uid !== uid) return false;
    return stat.mtimeMs < cutoff;
  } catch {
    return false;
  }
}

/**
 * Remove stale `devintern-*` directories from the temp root.
 *
 * @param options - Root, clock, threshold, and owner overrides.
 * @returns The paths removed and the paths that could not be removed.
 */
export function sweepStaleDevinternTempDirs(
  options: StaleTempSweepOptions = {},
): StaleTempSweepResult {
  const root = options.root ?? tmpdir();
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? DEFAULT_STALE_TEMP_MAX_AGE_MS);
  const uid = options.uid === undefined ? currentUid() : options.uid;
  const result: StaleTempSweepResult = { removed: [], failed: [] };

  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return result;
  }

  for (const name of names) {
    if (!isSweepableName(name)) continue;
    const path = join(root, name);
    if (!isStaleOwnedDir(path, cutoff, uid)) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      result.removed.push(path);
    } catch {
      result.failed.push(path);
    }
  }
  return result;
}
