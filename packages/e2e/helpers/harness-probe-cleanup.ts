/**
 * Remove stale harness probe directories at suite startup.
 *
 * A probe removes its own temporary directory in a `finally`, but a killed run
 * leaves `devintern-harness-probe-*` behind. Only real directories owned by the
 * current user and older than one hour are removed; every failure is ignored so
 * cleanup can never fail the suite.
 */

import { lstatSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROBE_DIR_PREFIX = "devintern-harness-probe-";
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;

/** Options for {@link cleanupStaleHarnessProbeDirs} (tests inject time/tmp). */
export interface StaleProbeCleanupOptions {
  /** Directory containing probe directories. Defaults to `tmpdir()`. */
  root?: string;
  /** Age threshold in milliseconds. Defaults to one hour. */
  maxAgeMs?: number;
  /** Current time in epoch milliseconds. Defaults to `Date.now()`. */
  now?: number;
  /** Expected owner uid. Defaults to the current process uid. */
  uid?: number;
}

/**
 * Remove stale `devintern-harness-probe-*` directories.
 *
 * A candidate must have the exact probe prefix, be a real directory (not a
 * symlink or other file type), be owned by the current user, and have an mtime
 * older than the age threshold. Other names are never touched.
 *
 * @param options - Optional root, age, clock, and owner overrides.
 * @returns Paths of directories that were removed.
 */
export function cleanupStaleHarnessProbeDirs(options: StaleProbeCleanupOptions = {}): string[] {
  const removed: string[] = [];
  const root = options.root ?? tmpdir();
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
  const currentUid =
    "uid" in options
      ? options.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : undefined;
  if (currentUid === undefined) return removed;

  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(PROBE_DIR_PREFIX)) continue;
    const path = join(root, name);
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue;
      if (stats.uid !== currentUid) continue;
      if (stats.mtimeMs >= cutoff) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch {
      // Best-effort cleanup: one failure must not fail the suite or stop others.
    }
  }
  return removed;
}
