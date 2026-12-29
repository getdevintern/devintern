import { spawnSync } from "child_process";
import type { Stats } from "fs";
import { copyFileSync, existsSync, lstatSync, statSync, utimesSync } from "fs";
import { join } from "path";
import { inheritedExcludesFile, isSandboxPlaceholderPath } from "./sandbox-placeholders";

/**
 * Whether an untracked worktree entry is sandbox debris rather than real work.
 *
 * @param stats - `lstat` of the entry, or `undefined` when it vanished
 * @param path - Worktree-root-relative path
 */
export function isSandboxPlaceholderEntry(stats: Stats | undefined, path: string): boolean {
  if (!stats) return true; // Vanished between listing and staging: nothing to stage.
  // Devices, FIFOs, and sockets are never project content (git cannot stage them).
  if (!stats.isFile() && !stats.isSymbolicLink()) return true;
  if (!stats.isFile() || stats.size !== 0) return false;
  return isSandboxPlaceholderPath(path);
}

function isSandboxPlaceholder(cwd: string, path: string): boolean {
  let stats: Stats | undefined;
  try {
    stats = lstatSync(join(cwd, path));
  } catch {
    stats = undefined;
  }
  return isSandboxPlaceholderEntry(stats, path);
}

type GitFailure = { success: false; error?: string };

type UntrackedListing = {
  success: true;
  cwd: string;
  /** `-c core.excludesFile=<inherited>`: git args that see past the sandbox excludes file. */
  configArgs: string[];
  /** Real new files (not ignored, not placeholders). */
  untracked: string[];
  /** Untracked sandbox placeholders. */
  debris: string[];
};

/** Worktree top level plus its untracked, non-ignored files, split into real work and placeholders. */
function listRealUntracked(dir: string): GitFailure | UntrackedListing {
  const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dir,
    encoding: "utf8",
  });
  if (toplevel.status !== 0) {
    return { success: false, error: toplevel.stderr || toplevel.error?.message };
  }
  const cwd = toplevel.stdout.trim();

  // Use the inherited excludes file, not the per-worktree one worktree setup
  // points at: that one also hides every sandbox placeholder path whatever
  // its content, and the content check below must decide those instead.
  const configArgs = ["-c", `core.excludesFile=${inheritedExcludesFile(cwd)}`];
  const listed = spawnSync(
    "git",
    [...configArgs, "ls-files", "-z", "--others", "--exclude-standard"],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0) {
    return { success: false, error: listed.stderr || listed.error?.message };
  }
  const untracked: string[] = [];
  const debris: string[] = [];
  for (const path of listed.stdout.split("\0")) {
    if (path === "") continue;
    (isSandboxPlaceholder(cwd, path) ? debris : untracked).push(path);
  }
  return { success: true, cwd, configArgs, untracked, debris };
}

/**
 * Copy a git index to stage into as a snapshot, keeping its modification time.
 * Git re-reads the content of a file modified no earlier than the index was
 * written, since an edit of the same size would otherwise go unnoticed. A copy
 * stamped with the current time loses that protection.
 *
 * The time is rounded down to a whole second: `utimes` cannot keep every
 * nanosecond, and an older index only makes git compare more files by content.
 *
 * @param source - The index to copy; nothing is copied when it does not exist
 * @param target - Where to put the copy
 */
export function copyIndexForSnapshot(source: string, target: string): void {
  if (!existsSync(source)) return;
  // Read the time first: if git rewrites the index in between, it errs old.
  const seconds = Number(statSync(source, { bigint: true }).mtimeNs / 1_000_000_000n);
  copyFileSync(source, target);
  utimesSync(target, seconds, seconds);
}

/**
 * Stage real work in a worktree an agent just edited: every change to tracked
 * files (`git add -u`, which also marks resolved merge conflicts and records
 * deletions) plus new untracked files that are not ignored and are not
 * sandbox placeholders.
 *
 * Replaces `git add -A`, which fails fatally on the sandbox's `/dev/null`
 * mounts and, when they are left behind as empty files, would commit them.
 * A legitimately new non-empty `.mcp.json` or `.claude/` file is still staged.
 *
 * Runs from the worktree top level even when `dir` is a subdirectory:
 * `git add -u` always covers the whole tree, but `git ls-files --others`
 * only lists (cwd-relative) paths under the cwd, which would leave new files
 * elsewhere out of the commit and mis-match the root-relative placeholders.
 *
 * @param dir - Any directory inside the worktree
 * @param snapshot - Stage into this copy of the index (made with
 *   {@link copyIndexForSnapshot}) instead, leaving out the
 *   new files `skip` matches; the worktree's own index is not touched
 * @returns `success: false` with the git error when a staging command fails
 */
export function stageWorkTreeChanges(
  dir: string,
  snapshot?: { indexFile: string; skip: (path: string) => boolean },
): { success: boolean; error?: string } {
  const listing = listRealUntracked(dir);
  if (!listing.success) return listing;
  const { cwd } = listing;
  const untracked = snapshot
    ? listing.untracked.filter((path) => !snapshot.skip(path))
    : listing.untracked;
  const env = snapshot ? { ...process.env, GIT_INDEX_FILE: snapshot.indexFile } : process.env;

  const tracked = spawnSync("git", ["add", "-u"], { cwd, encoding: "utf8", env });
  if (tracked.status !== 0) {
    return { success: false, error: tracked.stderr || tracked.error?.message };
  }

  if (untracked.length === 0) return { success: true };

  // `--literal-pathspecs`: these are file names, not pathspecs. Without it an
  // untracked file named `:!src` would act as an exclude for the whole batch.
  // `--force`: the list already honors the real ignore rules; the worktree's
  // sandbox excludes file would otherwise reject a real `.mcp.json`. Every
  // entry is a file, so it cannot pull in ignored directory contents.
  const added = spawnSync(
    "git",
    ["--literal-pathspecs", "add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
    {
      cwd,
      encoding: "utf8",
      env,
      input: `${untracked.join("\0")}\0`,
    },
  );
  if (added.status !== 0) {
    return { success: false, error: added.stderr || added.error?.message };
  }
  return { success: true };
}

/**
 * Whether the index differs from `HEAD`, i.e. `git commit` has something to
 * record. Use this after {@link stageWorkTreeChanges} instead of
 * `git status --porcelain`, which also lists the untracked sandbox
 * placeholders that staging deliberately skips.
 *
 * @param cwd - Worktree root
 * @returns `success: false` with the git error when the check itself fails
 */
export function hasStagedChanges(cwd: string): {
  success: boolean;
  staged: boolean;
  error?: string;
} {
  const diff = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd, encoding: "utf8" });
  if (diff.status === 0) return { success: true, staged: false };
  if (diff.status === 1) return { success: true, staged: true };
  return { success: false, staged: false, error: diff.stderr || diff.error?.message };
}

/**
 * Whether the worktree holds real uncommitted work: staged or unstaged
 * changes to tracked files (including unresolved conflicts), or new files
 * {@link stageWorkTreeChanges} would stage. Unlike `git status --porcelain`,
 * the untracked sandbox placeholders do not count. Does not touch the index.
 *
 * @param dir - Any directory inside the worktree
 * @returns `success: false` with the git error when a check fails
 */
export function hasUncommittedWork(dir: string): {
  success: boolean;
  dirty: boolean;
  error?: string;
} {
  const listing = listRealUntracked(dir);
  if (!listing.success) return { success: false, dirty: false, error: listing.error };
  if (listing.untracked.length > 0) return { success: true, dirty: true };

  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: listing.cwd,
    encoding: "utf8",
  });
  if (status.status !== 0) {
    return { success: false, dirty: false, error: status.stderr || status.error?.message };
  }
  return { success: true, dirty: status.stdout.trim() !== "" };
}

/**
 * Root-relative paths of the worktree's real uncommitted work: staged and
 * unstaged changes to tracked files plus the new files
 * {@link stageWorkTreeChanges} would stage. Does not touch the index.
 *
 * @param dir - Any directory inside the worktree
 */
export function uncommittedWorkPaths(dir: string): GitFailure | { success: true; paths: string[] } {
  const listing = listRealUntracked(dir);
  if (!listing.success) return listing;
  const tracked = spawnSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD"], {
    cwd: listing.cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (tracked.status !== 0) {
    return { success: false, error: tracked.stderr || tracked.error?.message };
  }
  const changed = tracked.stdout.split("\0").filter((path) => path !== "");
  return { success: true, paths: [...new Set([...changed, ...listing.untracked])] };
}

/**
 * `git status --porcelain` for real uncommitted work: like
 * {@link hasUncommittedWork}, it sees new files at paths the worktree's
 * sandbox excludes file hides (a real `.claude/skills/...`) and leaves out the
 * sandbox placeholders. Untracked files are listed individually.
 *
 * @param dir - Any directory inside the worktree
 */
export function uncommittedWorkStatus(dir: string): {
  success: boolean;
  output: string;
  error?: string;
} {
  const listing = listRealUntracked(dir);
  if (!listing.success) return { success: false, output: "", error: listing.error };
  const status = spawnSync(
    "git",
    [...listing.configArgs, "status", "--porcelain", "--untracked-files=all"],
    { cwd: listing.cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (status.status !== 0) {
    return { success: false, output: "", error: status.stderr || status.error?.message };
  }
  const debris = new Set(listing.debris.map((path) => `?? ${path}`));
  const output = status.stdout
    .split("\n")
    .filter((line) => line !== "" && !debris.has(line))
    .join("\n");
  return { success: true, output };
}

/**
 * Real new files that the worktree's own git config hides: the sandbox
 * excludes file covers `.claude/skills`, `.vscode`, `.mcp.json`, ... whatever
 * their content, so an agent's own `git add -A` / `git status` never sees a
 * real file there. Callers that let the agent commit use this to pick those
 * files up afterwards.
 *
 * @param dir - Any directory inside the worktree
 * @returns root-relative paths; `success: false` with the git error when a check fails
 */
export function realWorkHiddenFromGit(
  dir: string,
): GitFailure | { success: true; paths: string[] } {
  const listing = listRealUntracked(dir);
  if (!listing.success) return listing;
  if (listing.untracked.length === 0) return { success: true, paths: [] };
  const visible = spawnSync("git", ["ls-files", "-z", "--others", "--exclude-standard"], {
    cwd: listing.cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (visible.status !== 0) {
    return { success: false, error: visible.stderr || visible.error?.message };
  }
  const seen = new Set(visible.stdout.split("\0"));
  return { success: true, paths: listing.untracked.filter((path) => !seen.has(path)) };
}

/**
 * Arguments for `git` that stash every piece of real uncommitted work in the
 * worktree, tracked and untracked, repo-wide. Unlike a plain
 * `stash push --include-untracked`, the stash also holds new files at paths
 * the worktree's sandbox excludes file hides (that flag skips ignored files),
 * and it leaves the sandbox placeholders out.
 *
 * @param dir - Any directory inside the worktree
 * @param message - Stash message
 * @returns the arguments plus the worktree top level to run them in
 */
export function realWorkStashArgs(
  dir: string,
  message: string,
): GitFailure | { success: true; cwd: string; args: string[] } {
  const listing = listRealUntracked(dir);
  if (!listing.success) return listing;
  return {
    success: true,
    cwd: listing.cwd,
    args: [
      ...listing.configArgs,
      "stash",
      "push",
      "--include-untracked",
      "-m",
      message,
      "--",
      ":/",
      ...listing.debris.map((path) => `:(top,exclude,literal)${path}`),
    ],
  };
}

/**
 * Check out `branch` in a worktree the agent drifted off it, keeping real
 * uncommitted work. Git treats ignored files as expendable, so a plain checkout would
 * silently overwrite a real new `.claude/skills/...` file that `branch`
 * tracks. The first checkout therefore uses the inherited excludes file.
 * When it is refused, real work is stashed ({@link realWorkStashArgs}, which
 * a plain `stash -u` would miss), the checkout is retried, and that stash
 * (only that one, never an older entry) is popped.
 *
 * @param dir - Any directory inside the worktree
 * @param branch - Branch to switch back to
 * @returns `success: false` with the git error when the switch failed
 */
export function switchBackKeepingWork(
  dir: string,
  branch: string,
): { success: boolean; stashed: boolean; restored: boolean; error?: string } {
  const run = (cwd: string, args: string[]) =>
    spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const listing = listRealUntracked(dir);
  if (!listing.success) {
    return { success: false, stashed: false, restored: false, error: listing.error };
  }
  const { cwd, configArgs } = listing;
  if (run(cwd, [...configArgs, "checkout", branch]).status === 0) {
    return { success: true, stashed: false, restored: false };
  }

  const stashTop = () => run(cwd, ["rev-parse", "-q", "--verify", "refs/stash"]).stdout.trim();
  const before = stashTop();
  const stash = realWorkStashArgs(cwd, `devintern: switch back to ${branch}`);
  if (!stash.success) {
    return { success: false, stashed: false, restored: false, error: stash.error };
  }
  const pushed = run(stash.cwd, stash.args);
  if (pushed.status !== 0) {
    return { success: false, stashed: false, restored: false, error: pushed.stderr };
  }
  const stashed = stashTop() !== before;

  // Real work is in the stash now; what the sandbox excludes file still
  // hides is placeholder debris, which the checkout may replace.
  const retry = run(cwd, ["checkout", branch]);
  if (retry.status !== 0) {
    // Stay where we are and put the work back.
    if (!stashed) return { success: false, stashed, restored: false, error: retry.stderr };
    const popBack = run(cwd, [...configArgs, "stash", "pop"]);
    const restored = popBack.status === 0;
    return {
      success: false,
      stashed,
      restored,
      error: restored ? retry.stderr : `${retry.stderr}\n${popBack.stderr}`.trim(),
    };
  }
  if (!stashed) return { success: true, stashed, restored: false };
  const pop = run(cwd, [...configArgs, "stash", "pop"]);
  return {
    success: true,
    stashed,
    restored: pop.status === 0,
    error: pop.status === 0 ? undefined : pop.stderr,
  };
}
