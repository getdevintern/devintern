/**
 * Tells whether a hook-fix turn changed anything, so that a hook no agent can
 * satisfy does not use up the whole retry budget.
 */

import { spawnSync } from "child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { stageWorkTreeChanges } from "../utils/git-stage";

/** Why repair stops after a turn that left the same fingerprint. */
export const NOTHING_CHANGED =
  "The repair turn changed no files or commits, so another one would fail the same way";

/**
 * Identify the work in a worktree: the HEAD commit without its dates and
 * committer, and the content of the tree with every uncommitted change.
 * `git commit --amend --no-edit` with nothing to add makes a new commit but
 * keeps the fingerprint. Reads through a copy of the index, so the worktree's
 * own index stays as it is.
 *
 * @param cwd - Any directory inside the worktree
 * @returns `undefined` when git cannot tell; callers must then assume a change
 */
export function repairFingerprint(cwd: string): string | undefined {
  const git = (args: string[], env = process.env) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  let scratch: string | undefined;
  try {
    const head = git(["log", "-1", "--no-show-signature", "--format=%T %P%n%an <%ae>%n%B"]);
    const index = git(["rev-parse", "--git-path", "index"]);
    if (head === undefined || index === undefined) return undefined;

    scratch = mkdtempSync(join(tmpdir(), "devintern-repair-"));
    const indexFile = join(scratch, "index");
    const source = resolve(cwd, index);
    if (existsSync(source)) copyFileSync(source, indexFile);
    if (!stageWorkTreeChanges(cwd, { indexFile, skip: () => false }).success) return undefined;
    const tree = git(["write-tree"], { ...process.env, GIT_INDEX_FILE: indexFile });
    return tree === undefined ? undefined : `${tree}\n${head}`;
  } catch {
    return undefined;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
