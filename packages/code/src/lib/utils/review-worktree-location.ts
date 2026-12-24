/**
 * Where review worktrees live, and the ownership checks that keep another
 * user's files out of them.
 *
 * By default the worktrees sit in `<workspace>/review-worktrees` (mode 0700),
 * next to the task worktrees. They are kept for reuse with dependencies
 * installed, tens of thousands of files each, so they must not live in the
 * temp directory: that is usually a tmpfs, and a handful of them exhausts its
 * inodes. The agent sandbox grants each run its working directory, so the
 * location needs no extra grant.
 * `DEVINTERN_REVIEW_WORKTREE_PATH` overrides the base path outright.
 */

import type { Stats } from "fs";
import { chmodSync, lstatSync, mkdirSync } from "fs";
import { tmpdir, userInfo } from "os";
import { join } from "path";

import { resolveWorkspaceDir } from "@devintern/workspace";

/** Directory name prefix of review worktrees (`<name>-<branch>-<repo-hash>`). */
const REVIEW_WORKTREE_DIR_NAME = "devintern-review-worktree";

/**
 * Base paths older versions used: directly in the shared `/tmp`, then in a
 * per-user directory under the temp dir. Worktrees left there are cleaned up
 * only when they belong to the current user.
 */
export function legacyReviewWorktreeBases(): string[] {
  return [
    `/tmp/${REVIEW_WORKTREE_DIR_NAME}`,
    join(tmpdir(), `devintern-review-${userKey()}`, REVIEW_WORKTREE_DIR_NAME),
  ];
}

/** Directory holding the lease files of the review worktrees at `base`. */
export function reviewWorktreeLeaseDirFor(base: string): string {
  return `${base}.leases`;
}

const PRIVATE_DIR_MODE = 0o700;

/** Thrown when a review worktree path is a symlink or belongs to another user. */
export class UnsafeReviewWorktreePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeReviewWorktreePathError";
  }
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function userKey(): string {
  const uid = currentUid();
  if (uid !== undefined) return String(uid);
  return userInfo().username.replace(/[^a-zA-Z0-9._-]+/g, "-") || "user";
}

/** Whether `DEVINTERN_REVIEW_WORKTREE_PATH` sets the base path explicitly. */
export function hasReviewWorktreePathOverride(): boolean {
  return Boolean(process.env.DEVINTERN_REVIEW_WORKTREE_PATH);
}

/** Private parent of the default review worktree base. */
export function privateReviewWorktreeRoot(): string {
  return join(resolveWorkspaceDir(), "review-worktrees");
}

/**
 * Base review worktree path: `DEVINTERN_REVIEW_WORKTREE_PATH` when set,
 * otherwise `<workspace>/review-worktrees/devintern-review-worktree`.
 */
export function reviewWorktreeBasePath(): string {
  return (
    process.env.DEVINTERN_REVIEW_WORKTREE_PATH ||
    join(privateReviewWorktreeRoot(), REVIEW_WORKTREE_DIR_NAME)
  );
}

function ownerProblem(path: string, stat: Stats): string | null {
  if (stat.isSymbolicLink()) return `${path} is a symlink`;
  const uid = currentUid();
  if (uid !== undefined && stat.uid !== uid) {
    return `${path} is owned by uid ${stat.uid}, not the current user (uid ${uid})`;
  }
  return null;
}

/**
 * Create the private parent (mode 0700) when the default base path
 * is in use; a no-op under `DEVINTERN_REVIEW_WORKTREE_PATH`.
 *
 * @throws {UnsafeReviewWorktreePathError} See {@link ensurePrivateDirectory}.
 */
export function ensurePrivateReviewWorktreeRoot(): void {
  if (!hasReviewWorktreePathOverride()) ensurePrivateDirectory(privateReviewWorktreeRoot());
}

/**
 * Create `dir` with mode 0700 when missing. An existing `dir` must be a real
 * directory owned by the current user; a looser mode is tightened to 0700.
 *
 * @throws {UnsafeReviewWorktreePathError} When `dir` is a symlink, not a
 *   directory, or owned by another user.
 */
export function ensurePrivateDirectory(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch (error) {
    // A file in the way: reported below as "not a directory".
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(dir);
  const problem =
    ownerProblem(dir, stat) ?? (stat.isDirectory() ? null : `${dir} is not a directory`);
  if (problem) {
    throw new UnsafeReviewWorktreePathError(
      `Refusing to use review worktree directory: ${problem}. Remove it or set DEVINTERN_REVIEW_WORKTREE_PATH.`,
    );
  }
  if ((stat.mode & 0o777) !== PRIVATE_DIR_MODE) chmodSync(dir, PRIVATE_DIR_MODE);
}

/**
 * Check an existing review worktree path before reusing or removing it.
 *
 * @returns Whether something exists at `path` (a missing path is safe)
 * @throws {UnsafeReviewWorktreePathError} When `path` is a symlink or owned
 *   by another user.
 */
export function assertOwnedReviewWorktreePath(path: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const problem = ownerProblem(path, stat);
  if (problem) {
    throw new UnsafeReviewWorktreePathError(
      `Refusing to reuse or remove review worktree: ${problem}.`,
    );
  }
  return true;
}

/**
 * The `lstat` of `path` when it is a real directory owned by the current
 * user; null otherwise (missing, symlink, file, or someone else's).
 */
export function ownedDirectoryStat(path: string): Stats | null {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && ownerProblem(path, stat) === null ? stat : null;
  } catch {
    return null;
  }
}
