/**
 * Dependency reinstalls during base-branch sync. Worktree preparation installs
 * from the PR branch's lockfile, so a merge that changes a manifest or
 * lockfile must reinstall before hooks or the agent run against it. These
 * helpers detect such changes, record what was installed (as blob ids), and
 * reinstall without letting installer rewrites alter the merge.
 */

import { isDependencyFile, Utils } from "../utils";

/**
 * Dependency manifests/lockfiles whose content differs between `fromRev` and
 * the working tree (index included). `null` when git cannot tell, which
 * callers treat as "changed" so a broken diff never skips a needed install.
 */
export async function changedDependencyFiles(
  workDir: string,
  fromRev: string,
): Promise<string[] | null> {
  const diff = await Utils.executeGitCommand(["diff", "--name-only", fromRev], { cwd: workDir });
  if (!diff.success) return null;
  return diff.output
    .split("\n")
    .map((line) => line.trim())
    .filter((path) => path !== "" && isDependencyFile(path));
}

/**
 * Blob ids of `paths` as currently staged (stage 0). Taken right before the
 * conflict agent runs so the worker can tell afterwards whether the agent's
 * resolution changed dependency files the pre-agent install already covered.
 */
export async function stagedBlobIds(
  workDir: string,
  paths: string[],
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  if (paths.length === 0) return ids;
  const listed = await Utils.executeGitCommand(["ls-files", "-s", "--", ...paths], {
    cwd: workDir,
  });
  for (const line of listed.output.split("\n")) {
    // "<mode> <sha> <stage>\t<path>"
    const match = /^\d+ ([0-9a-f]+) 0\t(.+)$/.exec(line.trim());
    if (match) ids.set(match[2], match[1]);
  }
  return ids;
}

/** Blob ids of `paths` in the HEAD commit. */
export async function headBlobIds(workDir: string, paths: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  if (paths.length === 0) return ids;
  const listed = await Utils.executeGitCommand(["ls-tree", "-r", "HEAD", "--", ...paths], {
    cwd: workDir,
  });
  for (const line of listed.output.split("\n")) {
    // "<mode> blob <sha>\t<path>"
    const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line.trim());
    if (match) ids.set(match[2], match[1]);
  }
  return ids;
}

/**
 * Reinstall dependencies after the base merge changed manifests/lockfiles,
 * reusing worktree preparation (hook isolation, submodules, install) so this
 * cannot drift from the initial install. Installers can rewrite tracked
 * files (e.g. `bun install` normalizing `bun.lock`); those rewrites are
 * restored from the index so the merge stays exactly what git produced.
 * Paths in `keep` (still-conflicted files the agent has yet to resolve) are
 * never touched.
 *
 * When `fatal` is set (the initial preparation install succeeded), a failure
 * here aborts the sync: no hook or agent may run against tooling older than
 * the merged lockfile. When the initial install had already failed (e.g. the
 * package manager is not on the worker's PATH), the sync never had installed
 * tooling to drift from, so a failure only warns, matching the non-fatal
 * contract of `prepareWorktreeForAgent`.
 */
export async function reinstallMergedDependencies(params: {
  workDir: string;
  verbose: boolean;
  changed: string[] | null;
  fatal: boolean;
  keep?: string[];
}): Promise<{ success: true } | { success: false; error: string }> {
  const summary =
    params.changed === null
      ? "could not diff dependency files"
      : params.changed.slice(0, 5).join(", ") + (params.changed.length > 5 ? ", …" : "");
  console.log(`📦 Base merge changed dependency files (${summary}); reinstalling dependencies`);
  const install = await Utils.prepareWorktreeForAgent(params.workDir, {
    verbose: params.verbose,
  });
  if (!install.success) {
    const error = install.error ?? "unknown install error";
    if (params.fatal) return { success: false, error };
    console.warn(
      `⚠️  Reinstall after the base merge failed, but the initial dependency install had already failed; continuing: ${error}`,
    );
  }
  const dirty = await Utils.executeGitCommand(["diff", "--name-only"], { cwd: params.workDir });
  const keep = new Set(params.keep ?? []);
  const rewritten = dirty.output
    .split("\n")
    .map((line) => line.trim())
    .filter((path) => path !== "" && !keep.has(path));
  if (rewritten.length > 0) {
    await Utils.executeGitCommand(["checkout", "--", ...rewritten], { cwd: params.workDir });
  }
  return { success: true };
}

/** Whether a dependency diff (or a failure to compute one) calls for an install. */
export function needsInstall(changed: string[] | null): boolean {
  return changed === null || changed.length > 0;
}

/** Reads blob ids of paths from one side of the commit (the index or HEAD). */
type BlobIdReader = (workDir: string, paths: string[]) => Promise<Map<string, string>>;

/**
 * Whether the installed dependencies differ from `changes` as recorded by
 * `blobIds` (the index before the worker's commit, HEAD after it).
 * `installedFor` is what the worker last installed, as blob ids; `null` means
 * nothing was installed since worktree preparation.
 * Compare against what was installed, not only against the pre-merge HEAD:
 * an agent that reverts a merged lockfile to the branch's version drops it
 * from the diff while the merged toolchain is still installed.
 */
export async function installIsStale(
  workDir: string,
  installedFor: Map<string, string> | null,
  changes: string[] | null,
  blobIds: BlobIdReader,
): Promise<boolean> {
  if (!installedFor || !changes) return needsInstall(changes);
  const paths = [...new Set([...installedFor.keys(), ...changes])];
  const current = await blobIds(workDir, paths);
  return paths.some((path) => current.get(path) !== installedFor.get(path));
}
