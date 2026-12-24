/**
 * "Do not delete" marker for a task worktree that holds work the run could
 * not push. The task subprocess writes it; the fleet executor checks it before
 * removing the worktree after a clean exit (an escalated run exits 0), and the
 * stale-worktree sweep (`RepoManager.sweepStaleWorktrees`) never removes a
 * marked worktree.
 *
 * The marker lives in the worktree's own git directory (`git rev-parse
 * --git-path`), so it never shows up as an untracked file and disappears with
 * the worktree once someone removes it.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { isAbsolute, join } from "path";
import { executeGitCommand } from "./git-exec";
import { hasUncommittedWork } from "./git-stage";

const MARKER = "devintern-keep-worktree";

/**
 * Marker reason prefix for work a deferred run could not commit. Only such a
 * worktree can be taken over by the task's retry, and only its marker is
 * dropped once the work is committed.
 */
export const DEFERRED_KEEP_PREFIX = "deferred run, uncommitted work: ";

async function markerPath(worktree: string): Promise<string | undefined> {
  const result = await executeGitCommand(["rev-parse", "--git-path", MARKER], {
    cwd: worktree,
  });
  const path = result.output.trim();
  if (!result.success || !path) return undefined;
  return isAbsolute(path) ? path : join(worktree, path);
}

/** Ask the worker to keep `worktree`; `reason` is logged when it does. */
export async function markWorktreeKept(worktree: string, reason: string): Promise<boolean> {
  const path = await markerPath(worktree);
  if (!path) return false;
  try {
    writeFileSync(path, `${reason}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

/** The reason `worktree` must be kept, or `undefined` when it may be removed. */
export async function worktreeKeepReason(worktree: string): Promise<string | undefined> {
  if (!existsSync(worktree)) return undefined;
  const path = await markerPath(worktree);
  if (!path || !existsSync(path)) return undefined;
  try {
    return readFileSync(path, "utf8").trim() || "unsaved work";
  } catch {
    return "unsaved work";
  }
}

/**
 * Drop `worktree`'s keep marker when its reason starts with `reasonPrefix`, for
 * a run that has taken over the work the marker protected. Best-effort.
 */
export async function clearWorktreeKept(worktree: string, reasonPrefix: string): Promise<void> {
  const reason = await worktreeKeepReason(worktree);
  if (!reason?.startsWith(reasonPrefix)) return;
  const path = await markerPath(worktree);
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {
    // A marker left behind only means the worktree is kept longer.
  }
}

/**
 * Drop a deferred run's keep marker once nothing is left for it to protect:
 * the tree is clean and `HEAD` is on a branch, whose commits outlive the
 * worktree. Until then the marker stays, through a retry that took the work
 * over and was stopped or crashed before committing it.
 */
export async function releaseSavedDeferredKeep(worktree: string): Promise<void> {
  const reason = await worktreeKeepReason(worktree);
  if (!reason?.startsWith(DEFERRED_KEEP_PREFIX)) return;
  const work = hasUncommittedWork(worktree);
  if (!work.success || work.dirty) return;
  const head = await executeGitCommand(["symbolic-ref", "--quiet", "HEAD"], { cwd: worktree });
  if (!head.success) return;
  await clearWorktreeKept(worktree, DEFERRED_KEEP_PREFIX);
}

/**
 * Whether a worktree directory name is a persistent base checkout: `base`, or
 * a sibling (`base-alt`, `base-alt-<n>`) standing in for a `base` that holds
 * unsaved work. An automation may be running in any of them, so they are never
 * swept or freed for another run. Set-aside `base-kept-*` worktrees do not match.
 */
export function isPersistentBaseCheckout(name: string): boolean {
  return /^base(-alt(-\d+)?)?$/.test(name);
}
