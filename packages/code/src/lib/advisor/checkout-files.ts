/**
 * What the file signals may see of a repository's checkout. Its content is
 * untrusted: symlinks are never followed, reads are limited in size, and
 * nothing is run. Anything that cannot be told throws
 * {@link UnknownCheckoutError}, so "could not look" never reads as "not there".
 */

import { lstatSync, readdirSync, readFileSync } from "fs";
import type { Dirent, Stats } from "fs";
import { basename, join } from "path";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_IGNORE_RULES = 500;

export class UnknownCheckoutError extends Error {}

interface IgnoreRule {
  glob: Bun.Glob;
  /** Matched against the whole path instead of the file name. */
  wholePath: boolean;
  negated: boolean;
}

function parseIgnoreRules(text: string): IgnoreRule[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .slice(0, MAX_IGNORE_RULES)
    .map((line) => {
      const negated = line.startsWith("!");
      const pattern = line.slice(negated ? 1 : 0).replace(/\/$/, "");
      return {
        glob: new Bun.Glob(pattern.replace(/^\//, "")),
        wholePath: pattern.includes("/"),
        negated,
      };
    });
}

export class CheckoutFiles {
  private ignoreRules: IgnoreRule[] | undefined;

  constructor(private readonly root: string) {}

  /** `path` without following a symlink anywhere below the root; undefined when absent. */
  private stat(path: string): Stats | undefined {
    let current = this.root;
    let stats: Stats | undefined;
    for (const part of path.split("/")) {
      if (stats && !stats.isDirectory()) return undefined;
      current = join(current, part);
      stats = lstatSync(current, { throwIfNoEntry: false });
      if (!stats) return undefined;
      if (stats.isSymbolicLink()) throw new UnknownCheckoutError(`${path} is a symlink`);
    }
    return stats;
  }

  /**
   * Entries of a directory below the root (`""` for the root), by name. Empty when it does not exist.
   *
   * @throws When it cannot be read, or is reached through a symlink
   */
  list(path: string): Dirent[] {
    if (path !== "" && !this.stat(path)?.isDirectory()) return [];
    return readdirSync(join(this.root, path), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
  }

  /** Whether `path` is a regular file with content. */
  hasContent(path: string): boolean {
    const stats = this.stat(path);
    return stats !== undefined && stats.isFile() && stats.size > 0;
  }

  /**
   * A small text file; undefined when absent.
   *
   * @throws When it is a symlink, not a regular file, too large, or unreadable
   */
  read(path: string): string | undefined {
    const stats = this.stat(path);
    if (!stats) return undefined;
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) {
      throw new UnknownCheckoutError(`${path} is not a small regular file`);
    }
    return readFileSync(join(this.root, path), "utf8");
  }

  /**
   * Whether the root `.gitignore` names `path`: a file an earlier run left in
   * the checkout says nothing about the repository.
   */
  ignored(path: string): boolean {
    this.ignoreRules ??= parseIgnoreRules(this.read(".gitignore") ?? "");
    const last = this.ignoreRules
      .filter(({ glob, wholePath }) => glob.match(wholePath ? path : basename(path)))
      .at(-1);
    return last !== undefined && !last.negated;
  }
}
