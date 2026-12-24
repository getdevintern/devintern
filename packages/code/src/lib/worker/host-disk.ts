/**
 * Host disk pressure for worker admission.
 *
 * Like the memory probe (`host-memory.ts`), {@link createHostDiskAdmission}
 * lets the supervisor defer new jobs while a filesystem the worker writes to
 * is nearly full, instead of starting jobs that each fail at once with
 * `ENOSPC`. Two filesystems are checked: the one holding the OS temp
 * directory and the one holding the workspace directory (task and review
 * worktrees live there). Each path is read until one blocks; when they share a
 * filesystem and read identically, the reading is evaluated once. Running jobs
 * are never interrupted.
 *
 * A filesystem is "nearly full" when its available bytes fall below
 * max(1 GiB, 2% of its size), or its free inodes fall below
 * max(10,000, 2% of its inodes). The absolute floors (1 GiB, 10,000) are capped
 * at 10% of the filesystem's total: on a small filesystem (a 512 MB tmpfs) they
 * could otherwise exceed what it holds even when empty, and block forever.
 * Filesystems that report no inode total (`files === 0`) give no inode signal.
 *
 * Every reader is best-effort: a failing `statfs` means no signal for that
 * path, and no error ever reaches the scheduler.
 */

import { existsSync, statfsSync } from "fs";
import { tmpdir } from "os";
import { dirname } from "path";

import { resolveWorkspaceDir } from "@devintern/workspace";

/** The `statfs` fields the probe uses. */
export interface DiskStats {
  /** Filesystem block size in bytes. */
  bsize: number;
  /** Total data blocks. */
  blocks: number;
  /** Blocks available to unprivileged users. */
  bavail: number;
  /** Total inodes; 0 when the filesystem has no inode accounting. */
  files: number;
  /** Free inodes. */
  ffree: number;
}

/** Injectable reader, paths, and environment (tests). */
export interface HostDiskDeps {
  statfs?: (path: string) => DiskStats;
  /** Paths to probe; defaults to the temp directory and the workspace directory. */
  paths?: () => string[];
  env?: NodeJS.ProcessEnv;
}

/** Thresholds for {@link diskAdmissionBlockReason}. */
export interface DiskAdmissionLimits {
  /** Available space must be at least this share of the filesystem. Default 2%. */
  minFreeShare?: number;
  /** Available space must be at least this many bytes. Default 1 GiB, at most 10% of the filesystem. */
  minFreeBytes?: number;
  /** Free inodes must be at least this share of the total. Default 2%. */
  minFreeInodeShare?: number;
  /** Free inodes must be at least this many. Default 10,000, at most 10% of the total. */
  minFreeInodes?: number;
}

const DEFAULT_MIN_FREE_SHARE = 0.02;
const DEFAULT_MIN_FREE_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MIN_FREE_INODE_SHARE = 0.02;
const DEFAULT_MIN_FREE_INODES = 10_000;
/**
 * Cap on the default absolute floors, as a share of the filesystem's total. 10%
 * free still means "nearly full", and the cap only applies below 10 GiB or
 * 100,000 inodes, so larger filesystems keep the plain floors.
 */
const MAX_DEFAULT_FLOOR_SHARE = 0.1;

/** Human size for reason strings. */
function size(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${Math.round((mb / 1024) * 10) / 10} GB`;
  return `${Math.round(mb)} MB`;
}

/** Nearest existing ancestor of `path`, so a not-yet-created directory still maps to its filesystem. */
function existingAncestor(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function defaultPaths(): string[] {
  return [tmpdir(), resolveWorkspaceDir()];
}

/**
 * Why the filesystem at `path` cannot take more jobs, or null when it can.
 *
 * @param path - The probed path, named in the reason
 * @param stats - A `statfs` reading
 * @param limits - Optional threshold overrides
 */
export function diskAdmissionBlockReason(
  path: string,
  stats: DiskStats,
  limits: DiskAdmissionLimits = {},
): string | null {
  const total = stats.blocks * stats.bsize;
  const available = stats.bavail * stats.bsize;
  const requiredBytes = Math.max(
    limits.minFreeBytes ?? Math.min(DEFAULT_MIN_FREE_BYTES, total * MAX_DEFAULT_FLOOR_SHARE),
    total * (limits.minFreeShare ?? DEFAULT_MIN_FREE_SHARE),
  );
  if (total > 0 && available < requiredBytes) {
    return `${path} is nearly full: ${size(available)} free (limit ${size(requiredBytes)})`;
  }
  if (stats.files > 0) {
    const requiredInodes = Math.max(
      limits.minFreeInodes ??
        Math.min(DEFAULT_MIN_FREE_INODES, stats.files * MAX_DEFAULT_FLOOR_SHARE),
      stats.files * (limits.minFreeInodeShare ?? DEFAULT_MIN_FREE_INODE_SHARE),
    );
    if (stats.ffree < requiredInodes) {
      return (
        `${path} is nearly out of inodes: ${stats.ffree.toLocaleString("en-US")} free ` +
        `(limit ${Math.ceil(requiredInodes).toLocaleString("en-US")})`
      );
    }
  }
  return null;
}

/**
 * Build the supervisor's disk admission probe. Each call reads the paths in order
 * until one blocks, and never throws. `DEVINTERN_DISK_ADMISSION=0` disables it.
 *
 * @param options - Threshold overrides plus injectable reader, paths, and environment (tests)
 * @returns A function returning a reason when new work should wait
 */
export function createHostDiskAdmission(
  options: DiskAdmissionLimits & HostDiskDeps = {},
): () => string | null {
  const env = options.env ?? process.env;
  if (env.DEVINTERN_DISK_ADMISSION === "0") return () => null;
  const statfs =
    options.statfs ?? ((path: string): DiskStats => statfsSync(existingAncestor(path)));
  return () => {
    const seen = new Set<string>();
    let paths: string[];
    try {
      paths = (options.paths ?? defaultPaths)();
    } catch {
      return null;
    }
    for (const path of paths) {
      try {
        const stats = statfs(path);
        // Paths on one filesystem read identically; evaluate each distinct reading once.
        const key = [stats.blocks, stats.bavail, stats.files, stats.ffree, stats.bsize].join(":");
        if (seen.has(key)) continue;
        seen.add(key);
        const reason = diskAdmissionBlockReason(path, stats, options);
        if (reason) return reason;
      } catch {
        // Fail open: no signal for this path.
      }
    }
    return null;
  };
}

/**
 * Worker-log line for the supervisor's `onDiskPressureChange`.
 *
 * @param reason - The probe's reason when admission pauses, null when it resumes
 */
export function logDiskAdmissionChange(reason: string | null): void {
  if (reason !== null) {
    console.warn(`⏸️  [worker] pausing new jobs: ${reason}; running jobs continue`);
  } else {
    console.log("▶️  [worker] no jobs are waiting on free disk space any more");
  }
}

/** The production supervisor options for the disk probe, shared by every worker supervisor. */
export function hostDiskSupervisorOptions(): {
  diskPressure: () => string | null;
  onDiskPressureChange: (reason: string | null) => void;
} {
  return {
    diskPressure: createHostDiskAdmission(),
    onDiskPressureChange: logDiskAdmissionChange,
  };
}
