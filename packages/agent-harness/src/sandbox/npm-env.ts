/**
 * Writable npm cache for sandboxed runs.
 *
 * npm caches under `~/.npm`, which sandbox providers keep read-only, so any
 * command that fetches from the registry (`npm view`, `npm install`, `npx`)
 * fails with
 *
 *   EROFS: read-only file system, open '~/.npm/_cacache/tmp/...'
 *
 * Providers point `npm_config_cache` at a private per-workspace directory
 * instead, under the same rules as Bun's (see `workspace-cache.ts`). npm's
 * `_npx` installs and `_logs` live inside its cache, so they follow along.
 */

import { join } from "path";
import { isPathWithin, prepareWorkspaceCache, tryCache } from "./workspace-cache.js";
import type { CacheOverlay, CacheSpec } from "./workspace-cache.js";

const NPM_CACHE: CacheSpec = {
  label: "npm",
  name: "npm",
  subdirs: ["cache"],
  variables: "npm_config_cache",
};

/** npm's cache directory plus the writable root a provider must grant. */
export interface NpmSandboxEnv {
  /** Environment overlay for the wrapped child. */
  env: { npm_config_cache: string };
  /** Root directory containing the cache; grant read+write. */
  writablePath: string;
}

/**
 * Resolve and create a sandbox-local npm cache.
 *
 * Throws when it cannot be created safely; use {@link trySandboxNpmEnv} to get
 * a warning instead.
 *
 * @param base - Root cache directory. Defaults to `~/.cache/devintern/npm`.
 * @param workspace - Working directory used to scope the cache, so
 *   repositories cannot poison each other's packages.
 */
export function sandboxNpmEnv(base?: string, workspace?: string): NpmSandboxEnv {
  const root = prepareWorkspaceCache(NPM_CACHE, base, workspace);
  return { env: { npm_config_cache: join(root, "cache") }, writablePath: root };
}

/**
 * {@link sandboxNpmEnv} without throwing: warns once and returns undefined when
 * the cache cannot be created safely.
 *
 * @param base - Root cache directory. Defaults to `~/.cache/devintern/npm`.
 * @param workspace - Working directory used to scope the cache.
 */
export function trySandboxNpmEnv(base?: string, workspace?: string): NpmSandboxEnv | undefined {
  return tryCache(NPM_CACHE, () => sandboxNpmEnv(base, workspace));
}

/**
 * Compose the npm env overlay for a provider that grants `writableRoots`.
 *
 * A configured cache is kept only when the sandbox grants the child write
 * access to it. npm reads `npm_config_*` names case-insensitively, ignores
 * empty values, and lets the last spelling win, so every spelling already in
 * the child env is checked and, on redirect, replaced.
 *
 * @param npm - Cache resolved by {@link sandboxNpmEnv}.
 * @param writableRoots - Roots the provider grants read+write to the child.
 * @param childEnv - Environment the child is spawned with, before this overlay.
 */
export function npmSandboxOverlay(
  npm: NpmSandboxEnv,
  writableRoots: readonly string[],
  childEnv: NodeJS.ProcessEnv = process.env,
): CacheOverlay {
  const configured = Object.keys(childEnv).filter(
    (key) => key.toLowerCase() === "npm_config_cache" && childEnv[key],
  );
  const keep =
    configured.length > 0 &&
    configured.every((key) => isPathWithin(childEnv[key] ?? "", writableRoots));
  const env: Record<string, string> = {};
  if (!keep) {
    for (const key of ["npm_config_cache", ...configured]) env[key] = npm.env.npm_config_cache;
  }
  return { env, writablePath: npm.writablePath, usesCache: !keep };
}
