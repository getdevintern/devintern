/**
 * Credential residue scan over a directory a process may still be writing to.
 * A file or directory removed while the scan runs (ENOENT) is skipped; any
 * other error fails the caller.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/** What a scan leaves out. */
export interface SecretScanOptions {
  /** Entry names (files or directories) not listed or descended into. */
  skip?: (name: string) => boolean;
  /** Listed files not read, such as the one that is meant to hold a secret. */
  exclude?: (path: string) => boolean;
}

/** `skip` for git object stores (`.git` directories and bare `*.git` repositories). */
export function isGitStore(name: string): boolean {
  return name.endsWith(".git");
}

/** Run a filesystem call, returning `undefined` when its target no longer exists. */
function unlessGone<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Recursively list the files under `dir`, following symlinks. */
function listFiles(dir: string, skip: (name: string) => boolean): string[] {
  const files: string[] = [];
  for (const entry of unlessGone(() => readdirSync(dir)) ?? []) {
    if (skip(entry)) continue;
    const path = join(dir, entry);
    const stats = unlessGone(() => statSync(path));
    if (stats?.isDirectory()) files.push(...listFiles(path, skip));
    else if (stats?.isFile()) files.push(path);
  }
  return files;
}

/**
 * Root-relative paths of the files under `root` that contain any secret, raw or
 * URL-encoded. Only paths are returned, never the secrets.
 */
export function filesWithSecrets(
  root: string,
  secrets: readonly string[],
  { skip = () => false, exclude = () => false }: SecretScanOptions = {},
): string[] {
  const forms = secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  return listFiles(root, skip)
    .filter((path) => !exclude(path))
    .filter((path) => {
      const content = unlessGone(() => readFileSync(path, "latin1"));
      return content !== undefined && forms.some((form) => content.includes(form));
    })
    .map((path) => relative(root, path));
}
