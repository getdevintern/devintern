/**
 * Writable Bun install/temp roots for sandboxed runs.
 *
 * Bun defaults `BUN_INSTALL` to `~/.bun`, which sandbox providers keep
 * read-only (the policy only grants most of `$HOME` as readable). A child
 * `bun install` / `bun add` therefore fails with
 *
 *   error: EACCES accessing temporary directory. Please set $BUN_TMPDIR or $BUN_INSTALL
 *
 * before it resolves a single package. Providers overlay these environment
 * variables so dependency work lands in a cache the sandbox already trusts,
 * instead of the user's real Bun installation.
 *
 * The cache is persistent (a warm install cache avoids re-downloading packages
 * on every run) but not unbounded: `workspace-cache.ts` evicts stale roots and
 * {@link pruneStaleTemp} removes old temp entries.
 *
 * The base lives under `~/.cache`, not the OS tmpdir: every sandboxed run is
 * granted the whole tmpdir read+write, so a cache there could be poisoned by
 * one repository against another. Only the current workspace's subdirectory is
 * granted, leaving the base and sibling repositories unreadable/unwritable.
 */

import { lstatSync, readdirSync, rmSync } from "fs";
import { delimiter, join } from "path";
import { isPathWithin, prepareWorkspaceCache, tryCache } from "./workspace-cache.js";
import type { CacheOverlay, CacheSpec } from "./workspace-cache.js";

/** Remove individual BUN_TMPDIR entries older than this on every run. */
const STALE_TEMP_MS = 7 * 24 * 60 * 60 * 1000;

const BUN_CACHE: CacheSpec = {
  label: "Bun",
  name: "bun",
  subdirs: ["install", "tmp"],
  variables: "BUN_INSTALL/BUN_TMPDIR",
};

/** Bun environment additions plus the writable root a provider must grant. */
export interface BunSandboxEnv {
  /** Environment overlay for the wrapped child. */
  env: { BUN_INSTALL: string; BUN_TMPDIR: string };
  /** Root directory containing both paths; grant read+write. */
  writablePath: string;
}

/**
 * Remove individual BUN_TMPDIR leftovers from crashed runs.
 *
 * Temp files are only needed while a run is active; anything older than
 * {@link STALE_TEMP_MS} is safe to discard even when the package cache stays
 * warm.
 *
 * @param temp - The cache's BUN_TMPDIR directory.
 */
function pruneStaleTemp(temp: string): void {
  let entries;
  try {
    entries = readdirSync(temp, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_TEMP_MS;
  for (const entry of entries) {
    const path = join(temp, entry.name);
    try {
      if (lstatSync(path).mtimeMs < cutoff) {
        rmSync(path, { recursive: true, force: true });
      }
    } catch {
      // A concurrent run removed it first; nothing left to prune.
    }
  }
}

/**
 * Resolve and create a sandbox-local Bun install/temp root.
 *
 * Paths are stable per user (and per workspace when one is given) so a
 * provider's grant and preflight caches are reused across runs. Directories
 * are created with mode 0700 when missing; a warm install cache avoids
 * re-downloading packages on every run. Roots unused for 30 days and temp
 * entries older than 7 days are evicted, including roots for workspaces other
 * than the current one.
 *
 * Throws when the root cannot be created safely (symlink, foreign owner,
 * regular file, read-only parent). Callers should omit the overlay rather than
 * abort the run; use {@link trySandboxBunEnv} to get a warning instead.
 *
 * @param base - Root cache directory. Defaults to `~/.cache/devintern/bun`.
 * @param workspace - Working directory the sandboxed run operates on. When
 *   set, the cache is scoped to that workspace so repositories cannot influence
 *   each other's launchers or package cache.
 * @returns The env overlay and the single writable root to grant.
 */
export function sandboxBunEnv(base?: string, workspace?: string): BunSandboxEnv {
  const root = prepareWorkspaceCache(BUN_CACHE, base, workspace);
  const install = join(root, "install");
  const temp = join(root, "tmp");
  pruneStaleTemp(temp);
  return {
    env: { BUN_INSTALL: install, BUN_TMPDIR: temp },
    writablePath: root,
  };
}

/**
 * {@link sandboxBunEnv} without throwing: warns once and returns undefined when
 * the cache cannot be created safely.
 *
 * @param base - Root cache directory. Defaults to `~/.cache/devintern/bun`.
 * @param workspace - Working directory used to scope the cache.
 */
export function trySandboxBunEnv(base?: string, workspace?: string): BunSandboxEnv | undefined {
  return tryCache(BUN_CACHE, () => sandboxBunEnv(base, workspace));
}

/**
 * Compose the Bun env overlay for a provider that grants `writableRoots`.
 *
 * A configured `BUN_INSTALL`/`BUN_TMPDIR` is kept only when the sandbox grants
 * the child write access to it. A default `BUN_INSTALL=$HOME/.bun` is writable
 * for this process but read-only for a sandboxed child, so `bun install` would
 * still fail with EACCES. When the install root is redirected:
 *
 * - `<cache>/bin` is appended to `PATH`, because `bun install -g` writes its
 *   launchers there and they would otherwise be unreachable by name (ENOENT).
 *   Appending (rather than prepending) keeps system tools ahead of anything a
 *   sandboxed run can plant in the writable cache.
 * - The CLI self-updaters are disabled: an install into the ephemeral root
 *   cannot replace the running binary, while their skip cache under
 *   `~/.devintern` is read-only in the sandbox, so they would re-exec the
 *   unchanged binary forever.
 *
 * Both providers call this so a future provider cannot silently omit the
 * overlay or the writable root.
 *
 * @param bun - Cache resolved by {@link sandboxBunEnv}.
 * @param writableRoots - Roots the provider grants read+write to the child.
 * @param childEnv - Environment the child is spawned with, before this overlay.
 * @returns The env overlay and the root to grant.
 */
export function bunSandboxOverlay(
  bun: BunSandboxEnv,
  writableRoots: readonly string[],
  childEnv: NodeJS.ProcessEnv = process.env,
): CacheOverlay {
  const env: Record<string, string> = {};
  const installWritable =
    childEnv.BUN_INSTALL !== undefined && isPathWithin(childEnv.BUN_INSTALL, writableRoots);
  if (!installWritable) {
    env.BUN_INSTALL = bun.env.BUN_INSTALL;
  }
  if (childEnv.BUN_TMPDIR === undefined || !isPathWithin(childEnv.BUN_TMPDIR, writableRoots)) {
    env.BUN_TMPDIR = bun.env.BUN_TMPDIR;
  }
  if (!installWritable) {
    const bin = join(bun.env.BUN_INSTALL, "bin");
    env.PATH = childEnv.PATH ? `${childEnv.PATH}${delimiter}${bin}` : bin;
    env.DEVINTERN_NO_UPDATE = "1";
    env.DEVPM_NO_UPDATE = "1";
  }
  return {
    env,
    writablePath: bun.writablePath,
    usesCache: env.BUN_INSTALL !== undefined || env.BUN_TMPDIR !== undefined,
  };
}
