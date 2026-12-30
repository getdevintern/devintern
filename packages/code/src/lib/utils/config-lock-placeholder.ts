/**
 * Leftover `config.lock` placeholders of agent sandboxes.
 *
 * A bubblewrap sandbox (e.g. Claude Code's) that masks the config of a
 * repository creates an empty, read-only `config.lock` on the host as a mount
 * point. It normally goes away with the sandboxed command, but can be left
 * behind, and then blocks every config write in the clone.
 */

import { lstatSync, readdirSync, readFileSync, unlinkSync } from "fs";
import type { Stats } from "fs";
import { uptime } from "os";
import { basename, dirname, join } from "path";

/** Slack for clock drift between a file's timestamp and the computed boot time. */
const BOOT_TIME_MARGIN_MS = 60_000;

/** Stats of `lockPath` when it looks like a sandbox placeholder, not a git lock. */
export function configLockPlaceholderStats(lockPath: string): Stats | undefined {
  try {
    const stats = lstatSync(lockPath);
    const matches = stats.isFile() && stats.size === 0 && (stats.mode & 0o222) === 0;
    return matches ? stats : undefined;
  } catch {
    return undefined;
  }
}

/** Decode the octal escapes (`\040` for a space) in a mountinfo path. */
function decodeMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/**
 * Whether any process has something mounted on `path`.
 *
 * A sandbox reuses a placeholder that already exists, so even one older than
 * the last boot can be in use now. Such a mount exists only in the sandbox's
 * own mount namespace, so every process's table is read. Mount points are
 * compared by their last two path components, because a namespace may show
 * the clone under another root.
 *
 * @param procDir - Process filesystem; injectable for tests
 * @returns True also when a table cannot be read (unknown counts as in use)
 */
export function isMountedAnywhere(path: string, procDir = "/proc"): boolean {
  const suffix = `/${basename(dirname(path))}/${basename(path)}`;
  let pids: string[];
  try {
    pids = readdirSync(procDir).filter((entry) => /^\d+$/.test(entry));
  } catch {
    return true;
  }
  if (pids.length === 0) return true;
  for (const pid of pids) {
    let table: string;
    try {
      table = readFileSync(join(procDir, pid, "mountinfo"), "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // The process exited meanwhile, or is a zombie without a namespace.
      if (code === "ENOENT" || code === "ESRCH" || code === "EINVAL") continue;
      return true;
    }
    for (const line of table.split("\n")) {
      const mountPoint = line.split(" ")[4];
      if (mountPoint && decodeMountPath(mountPoint).endsWith(suffix)) return true;
    }
  }
  return false;
}

/** Whether a placeholder is certainly left over: made before this boot, mounted nowhere. */
function isAbandoned(lockPath: string, stats: Stats): boolean {
  const bootedAt = Date.now() - uptime() * 1000;
  if (stats.mtimeMs >= bootedAt - BOOT_TIME_MARGIN_MS) return false;
  // Only Linux sandboxes mount over files.
  return process.platform !== "linux" || !isMountedAnywhere(lockPath);
}

/**
 * Remove the clone's `config.lock` when it is certainly an abandoned sandbox
 * placeholder. Anything else is left alone: a lock with content or write
 * permission belongs to git, and a recent or mounted placeholder may belong
 * to a running sandbox.
 *
 * Call it only for the worker's shared clones, holding the repository's admin
 * lock.
 *
 * @returns Whether a placeholder was removed
 */
export function removeAbandonedConfigLock(clonePath: string): boolean {
  const lockPath = join(clonePath, "config.lock");
  const seen = configLockPlaceholderStats(lockPath);
  if (!seen || !isAbandoned(lockPath, seen)) return false;
  // Scanning the mounts takes a moment; the file must still be the same one.
  const current = configLockPlaceholderStats(lockPath);
  if (!current || current.ino !== seen.ino || current.mtimeMs !== seen.mtimeMs) return false;
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`⚠️  Could not remove abandoned ${lockPath}: ${(error as Error).message}`);
    }
    return false;
  }
  console.log(
    `🧹 Removed ${lockPath}, an empty placeholder an agent sandbox left on ${seen.mtime.toISOString()}`,
  );
  return true;
}

/** Explain a placeholder that blocks a config write, or undefined when there is none. */
export function explainConfigLockPlaceholder(lockPath: string): string | undefined {
  const stats = configLockPlaceholderStats(lockPath);
  if (!stats) return undefined;
  return (
    `${lockPath} is an empty read-only file from ${stats.mtime.toISOString()}, which is the ` +
    `mount point an agent sandbox creates for its commands (not a lock held by git). It ` +
    `normally clears when the sandboxed command exits, but one that was killed can leave it ` +
    `behind. In its own shared clones, DevIntern removes a leftover file once it is older than ` +
    `the last restart of this machine and no sandbox uses it. You can delete it yourself when ` +
    `no agent is running.`
  );
}
