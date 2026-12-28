/**
 * Private, writable package-manager caches for sandboxed runs.
 *
 * Package managers keep their caches under `$HOME`, which sandbox providers
 * leave read-only. `bun-env.ts` and `npm-env.ts` point each tool at a cache
 * prepared here instead; this module owns where it lives, who may use it, and
 * when it is discarded.
 */

import { createHash } from "crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import type { Stats } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import { resolveHomeDir } from "./harness-state.js";

/** Discard a whole cache root after this long without a sandboxed run. */
const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Marker recording the last time this cache root was reused. */
const CACHE_MARKER = ".last-used";

/** A provider's adaptation for one tool: the env overlay plus the root to grant. */
export interface CacheOverlay {
  /** Environment additions merged over the child env. */
  env: Record<string, string>;
  /** Root directory the provider must grant read+write. */
  writablePath: string;
  /** True when the overlay actually points at the sandbox cache. */
  usesCache: boolean;
}

/** What distinguishes one tool's cache from another's. */
export interface CacheSpec {
  /** Tool name used in errors and warnings (`Bun`, `npm`). */
  label: string;
  /** Directory name under `~/.cache/devintern`. */
  name: string;
  /** Subdirectories holding the cached content. */
  subdirs: readonly string[];
  /** Environment variables the overlay sets, named in the fallback warning. */
  variables: string;
}

/**
 * Per-user cache root.
 *
 * Lives under `~/.cache` rather than the OS tmpdir: `buildDefaultSandboxPolicy`
 * grants every sandboxed run write access to the whole tmpdir, so a cache there
 * is reachable (and poisonable) by any repository's agent. `~/.cache` itself is
 * only readable in the default policy, and providers grant just the current
 * workspace's subdirectory (see {@link prepareWorkspaceCache}).
 *
 * The path is scoped to the current user by `$HOME`; `ensurePrivateDir` still
 * rejects symlinks, foreign owners, and non-directories so a pre-created entry
 * cannot redirect the grant.
 *
 * @param name - Directory name of the tool's cache (`bun`, `npm`).
 */
function defaultCacheBase(name: string): string {
  return join(resolveHomeDir(), ".cache", "devintern", name);
}

/**
 * Stable directory name for a workspace.
 *
 * Two repositories must never share a writable cache root: an agent working on
 * one untrusted repo could otherwise plant a launcher or poison the package
 * cache that a later run in another repo loads. Hashing keeps the directory
 * name filesystem-safe regardless of the workspace path.
 *
 * @param workspace - Absolute working directory of the sandboxed run.
 */
function workspaceKey(workspace: string): string {
  return createHash("sha256").update(resolve(workspace)).digest("hex").slice(0, 16);
}

/**
 * Create (or validate) a private directory.
 *
 * Rejects a path that is a symlink, is not a directory, or is owned by another
 * user before any child directory is created under it. That check prevents a
 * pre-created link from redirecting `mkdirSync` (and therefore the nono
 * `--allow` grant) somewhere else. Existing directories owned by this user are
 * tightened to 0700.
 *
 * @param path - Directory to create or validate.
 * @param label - Tool name used in error messages.
 */
function ensurePrivateDir(path: string, label: string): void {
  const existing = lstatIfExists(path);
  if (!existing) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  const stats = existing ?? lstatSync(path);
  validatePrivateDir(path, stats, label);
  // A directory created by an earlier version (or with a permissive umask)
  // may still be group/world accessible; tighten what we own.
  if ((stats.mode & 0o077) !== 0o000) {
    chmodSync(path, 0o700);
  }
  accessSync(path, constants.W_OK);
}

function lstatIfExists(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function validatePrivateDir(path: string, stats: Stats, label: string): void {
  if (stats.isSymbolicLink()) {
    throw new Error(`refusing to use a symlinked ${label} cache directory: ${path}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} cache path is not a directory: ${path}`);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error(`${label} cache directory is owned by another user: ${path}`);
  }
}

/**
 * Discard a cache root's contents after a long period without use.
 *
 * The package cache is intentionally persistent — re-downloading every
 * dependency on each run would be slow — but leaving it on disk forever lets a
 * long-lived worker accumulate stale installs. A marker file records the last
 * use; when it is older than {@link CACHE_MAX_AGE_MS} the cache's
 * subdirectories are removed and recreated. Eviction is best-effort: a cache that cannot
 * be inspected stays usable instead of aborting the run.
 *
 * @param dir - Cache root (the base or a workspace subdirectory).
 * @param subdirs - Subdirectories holding the cached content.
 */
function evictStaleCache(dir: string, subdirs: readonly string[]): void {
  const marker = join(dir, CACHE_MARKER);
  try {
    const stats = lstatIfExists(marker);
    if (stats && !stats.isFile()) return;
    if (stats && Date.now() - stats.mtimeMs > CACHE_MAX_AGE_MS) {
      for (const subdir of subdirs) {
        rmSync(join(dir, subdir), { recursive: true, force: true });
      }
    }
    writeFileSync(marker, "", { mode: 0o600 });
  } catch {
    // Eviction is opportunistic; keep using the cache if it cannot be pruned.
  }
}

/**
 * Sweep every workspace root under `base`, discarding roots idle past
 * {@link CACHE_MAX_AGE_MS}.
 *
 * `evictStaleCache` only inspects the root being resolved, so one-off or
 * abandoned workspaces (the harness probe creates a fresh temp working dir per
 * probe) would otherwise accumulate forever. This runs on every resolution so
 * the cache is genuinely bounded regardless of which workspace is active.
 *
 * @param base - Cache base directory containing per-workspace hash roots.
 * @param subdirs - Content subdirectories, which a workspace-less root keeps
 *   directly under `base`.
 */
function sweepStaleRoots(base: string, subdirs: readonly string[]): void {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // A workspace-less root keeps its content directly under `base`; those are
    // handled by `evictStaleCache(base)` and must not be removed here.
    if (!entry.isDirectory() || subdirs.includes(entry.name)) continue;
    const dir = join(base, entry.name);
    try {
      const marker = lstatIfExists(join(dir, CACHE_MARKER));
      // Fall back to the directory mtime for roots written before markers
      // existed (or whose marker was removed).
      const lastUsed = marker?.isFile() ? marker.mtimeMs : lstatSync(dir).mtimeMs;
      if (Date.now() - lastUsed > CACHE_MAX_AGE_MS) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Concurrent removal or an unreadable root: leave it for the next sweep.
    }
  }
}

/**
 * Create (or reuse) a tool's cache root and its subdirectories.
 *
 * Directories get mode 0700. Roots unused for 30 days are discarded, including
 * those of workspaces other than the current one.
 *
 * Throws when the root cannot be created safely (symlink, foreign owner,
 * regular file, read-only parent); see {@link tryCache}.
 *
 * @param spec - The tool's cache layout.
 * @param base - Root cache directory. Defaults to `~/.cache/devintern/<name>`.
 * @param workspace - Working directory the cache is scoped to.
 * @returns The single writable root to grant.
 */
export function prepareWorkspaceCache(
  spec: CacheSpec,
  base: string = defaultCacheBase(spec.name),
  workspace?: string,
): string {
  ensurePrivateDir(base, spec.label);
  sweepStaleRoots(base, spec.subdirs);
  const root = workspace ? join(base, workspaceKey(workspace)) : base;
  if (workspace) ensurePrivateDir(root, spec.label);
  evictStaleCache(root, spec.subdirs);
  for (const subdir of spec.subdirs) ensurePrivateDir(join(root, subdir), spec.label);
  return root;
}

/** Tools whose cache fallback was already reported, to avoid a warning per spawn. */
const warnedCaches = new Set<string>();

/**
 * Forget the cache warnings, so tests (or a long-lived host that repairs its
 * cache) can observe the next failure.
 */
export function resetCacheWarnings(): void {
  warnedCaches.clear();
}

/**
 * Resolve a tool's cache without throwing.
 *
 * `wrapCommand` runs before every sandboxed spawn; a cache problem (foreign
 * owner, symlink, read-only home) must not abort harnesses that never invoke
 * the tool, so providers omit the overlay instead. The degraded state is still
 * reported once per process and tool — otherwise the run would silently fall
 * back to the read-only default cache with nothing explaining why.
 *
 * @param spec - The tool's cache layout.
 * @param prepare - Creates the cache; may throw.
 * @returns The prepared cache, or undefined when it cannot be created safely.
 */
export function tryCache<T>(spec: CacheSpec, prepare: () => T): T | undefined {
  try {
    return prepare();
  } catch (error) {
    if (!warnedCaches.has(spec.label)) {
      warnedCaches.add(spec.label);
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(
        `[sandbox] ${spec.label} cache unavailable (${reason}); ` +
          `continuing without ${spec.variables} overrides.`,
      );
    }
    return undefined;
  }
}

/**
 * Canonical form of an absolute path for sandbox-grant comparison.
 *
 * Grants are enforced on canonical paths, so comparing lexically would treat a
 * `<writable>/.bun` symlink pointing at read-only `~/.bun` as writable.
 * `realpathSync` resolves existing links; for a path that does not exist yet,
 * the nearest existing ancestor is canonicalized and the remainder reattached.
 * A dangling symlink is followed through its declared target so it cannot
 * masquerade as writable either.
 *
 * @param path - Absolute path to canonicalize.
 * @param seen - Paths already visited, to terminate symlink cycles.
 */
function canonicalPath(path: string, seen: Set<string> = new Set()): string {
  const absolute = resolve(path);
  if (seen.has(absolute)) return absolute;
  seen.add(absolute);
  try {
    return realpathSync(absolute);
  } catch {
    // Missing or dangling target: resolve the link/parent manually below.
  }
  let existing: Stats | undefined;
  try {
    existing = lstatIfExists(absolute);
  } catch {
    // An inaccessible or non-directory component cannot be a writable target.
    return absolute;
  }
  if (existing?.isSymbolicLink()) {
    try {
      const target = readlinkSync(absolute);
      return canonicalPath(isAbsolute(target) ? target : resolve(dirname(absolute), target), seen);
    } catch {
      return absolute;
    }
  }
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return join(canonicalPath(parent, seen), basename(absolute));
}

/**
 * True when `path` equals or is nested under any of `roots`.
 *
 * Both operands are canonicalized (`realpathSync`) before comparison, so a
 * symlink inside a granted root that points outside it is not treated as
 * writable — the sandbox enforces grants on canonical paths too. A path that
 * does not exist yet is canonicalized through its nearest existing ancestor.
 * Component boundaries are respected, so a path that merely shares a string
 * prefix (`/tmp/bunny` vs `/tmp/bun`) cannot fool the check.
 *
 * Relative paths are rejected: they are interpreted against the child's working
 * directory, which this helper does not know, so it must never assume one is
 * inside a grant.
 *
 * @param path - Path to test.
 * @param roots - Roots a provider grants read+write.
 */
export function isPathWithin(path: string, roots: readonly string[]): boolean {
  if (!isAbsolute(path)) return false;
  const target = canonicalPath(path);
  return roots.some((root) => {
    // An empty or relative root cannot be trusted as a grant.
    if (!root || !isAbsolute(root)) return false;
    const rel = relative(canonicalPath(root), target);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}
