/**
 * Process liveness checks shared by dead-run settlement, the periodic sweep,
 * and orphan recovery.
 *
 * A recorded pid outlives the process it names: the OS recycles pids, and a
 * reboot restarts the table while the row survives in `queue.db`. Comparing
 * the pid's start time with the recorded time keeps a recycled pid from
 * looking like the run's owner. `ps` reports whole seconds, so a small
 * tolerance is applied.
 */

import { execFileSync } from "child_process";

/** How far a probed process's start time may differ from the recorded time. */
export const PROCESS_START_TOLERANCE_MS = 2_000;

/** Whether the process (or process group, when negative) exists. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Start time of a process in epoch milliseconds, or `undefined` when the host
 * cannot report it (no `ps`, permission denied, process already gone).
 */
export function readProcessStartTime(pid: number): number | undefined {
  try {
    const output = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
      // `ps` prints a zone-less, localized date: pin both so it parses anywhere.
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    }).trim();
    const startedAt = Date.parse(`${output} UTC`);
    return Number.isFinite(startedAt) ? startedAt : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `pid` is alive and is the same process recorded at `recordedAt`. */
export function processAliveWithStart(pid: number, recordedAt?: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!processExists(pid)) return false;
  if (recordedAt === undefined) return true;
  const startedAt = readProcessStartTime(pid);
  if (startedAt === undefined) return true;
  return Math.abs(startedAt - recordedAt) <= PROCESS_START_TOLERANCE_MS;
}

let ownStartTime: number | undefined;
let ownStartTimeRead = false;

/** Start time of this process in epoch milliseconds (best-effort, cached). */
export function currentProcessStartedAt(): number | undefined {
  if (!ownStartTimeRead) {
    ownStartTimeRead = true;
    ownStartTime = readProcessStartTime(process.pid);
  }
  return ownStartTime;
}
