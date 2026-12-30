/**
 * Git settings DevIntern passes to its own git commands in the worker's
 * shared bare clones, without depending on a write to the shared config.
 */

import { readFileSync, realpathSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { resolveWorkspaceDir } from "@devintern/workspace";
import { gitSubcommand } from "./git-credentials";

/** Git's switch for the worktree-prune task of automatic maintenance. */
export const AUTO_WORKTREE_PRUNE_KEY = "maintenance.worktree-prune.auto";

/** Subcommands that end by starting `git maintenance run --auto`. */
const AUTO_MAINTENANCE_SUBCOMMANDS = new Set(["am", "commit", "fetch", "merge", "pull", "rebase"]);

/** The common git directory for `cwd`, read from disk without spawning git. */
function commonGitDir(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    // A bare clone is its own common directory.
    if (statSync(join(dir, "HEAD"), { throwIfNoEntry: false })?.isFile()) {
      if (statSync(join(dir, "objects"), { throwIfNoEntry: false })?.isDirectory()) return dir;
    }
    const dotGit = join(dir, ".git");
    const stat = statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return dotGit;
    if (stat?.isFile()) {
      const target = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
      if (!target) return undefined;
      const gitDir = resolve(dir, target);
      return resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Whether `cwd` is in one of the worker's shared clones or a worktree of one. */
function isInSharedClone(cwd: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const commonDir = commonGitDir(cwd);
    if (!commonDir) return false;
    // Same directory as `reposDir`, which is not imported to keep this module
    // free of the workspace layer.
    const clones = realpathSync(join(resolveWorkspaceDir(env), "repos"));
    return dirname(realpathSync(commonDir)) === clones;
  } catch {
    return false;
  }
}

/**
 * Environment for one git command: `env`, plus automatic worktree pruning
 * turned off when the command starts maintenance in a shared clone.
 *
 * The setting travels in `GIT_CONFIG_*`, which the detached maintenance
 * process inherits, so it holds even while the clone's config cannot be
 * written. Existing `GIT_CONFIG_*` entries are kept. Commands in any other
 * repository (a user's own checkout) get `env` unchanged.
 */
export function sharedCloneGitEnv(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): NodeJS.ProcessEnv {
  const subcommand = gitSubcommand(args);
  if (!subcommand || !AUTO_MAINTENANCE_SUBCOMMANDS.has(subcommand)) return env;
  const rawCount = env.GIT_CONFIG_COUNT?.trim() || "0";
  // Git rejects a malformed count itself.
  if (!/^\d+$/.test(rawCount) || !isInSharedClone(cwd, env)) return env;
  const count = Number(rawCount);
  return {
    ...env,
    [`GIT_CONFIG_KEY_${count}`]: AUTO_WORKTREE_PRUNE_KEY,
    [`GIT_CONFIG_VALUE_${count}`]: "0",
    GIT_CONFIG_COUNT: String(count + 1),
  };
}
