/**
 * Whether a retry may run in the worktree of the deferred run it continues,
 * with that run's uncommitted work in place. Agent CLIs scope their sessions to
 * a directory, so this is what lets a retry resume the interrupted session when
 * a Git hook rejected the run's WIP commit.
 */

import { existsSync, lstatSync } from "fs";
import { basename, join } from "path";

import { LockManager } from "../lock-manager";
import { checkoutLockFileName, checkoutLocksDir } from "../task/ticket-lock";
import { executeGitCommand } from "../utils/git-exec";
import { DEFERRED_KEEP_PREFIX, worktreeKeepReason } from "../utils/worktree-keep";

/** Whether `name` is exactly `<taskPrefix>-<ms>-<uuid>`, not another task's longer key. */
function isTaskWorktreeName(name: string, taskPrefix: string): boolean {
  return (
    name.startsWith(`${taskPrefix}-`) &&
    /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      name.slice(taskPrefix.length + 1),
    )
  );
}

/**
 * Whether a live run holds `path`'s checkout lock. A run holds it for its
 * lifetime; "unknown" may be alive, so only a confirmed-dead lock is free.
 */
export function isWorktreeInUse(path: string, workspaceDir: string): boolean {
  const lock = LockManager.readLockStatus(
    checkoutLocksDir(workspaceDir),
    checkoutLockFileName(path),
  );
  return lock !== null && lock.running !== false;
}

/**
 * @param path - Existing or recorded path inside the repo's worktrees directory
 * @param input.taskPrefix - Directory-name prefix of the retried task's worktrees
 * @param input.branch - Branch the deferred run was on
 */
export async function canTakeOverDeferredWorktree(
  path: string,
  input: { workspaceDir: string; taskPrefix: string; branch: string },
): Promise<boolean> {
  if (!isTaskWorktreeName(basename(path), input.taskPrefix) || !existsSync(path)) return false;
  try {
    // A linked worktree has a `.git` file; without it git would answer for a parent repo.
    if (!lstatSync(path).isDirectory() || !lstatSync(join(path, ".git")).isFile()) return false;
  } catch {
    return false;
  }
  // Any other reason (withheld secret-looking files in particular) is not ours to take.
  const reason = await worktreeKeepReason(path);
  if (!reason?.startsWith(DEFERRED_KEEP_PREFIX)) return false;
  const head = await executeGitCommand(["symbolic-ref", "--quiet", "HEAD"], { cwd: path });
  if (!head.success || head.output.trim() !== `refs/heads/${input.branch}`) return false;
  return !isWorktreeInUse(path, input.workspaceDir);
}
