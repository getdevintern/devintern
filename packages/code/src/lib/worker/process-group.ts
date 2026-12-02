/**
 * Stop a detached task child together with everything it spawned.
 *
 * Task children are spawned `detached` on non-Windows, so the child pid is also
 * its process-group id. A plain SIGTERM to the pid would leave sandbox wrappers
 * (nono → harness → agent) and their descendants running, so signals always go
 * to the group. SIGKILL follows after a grace period so a harness that ignores
 * SIGTERM cannot hold a cancelled task's worktree forever.
 *
 * This is only used when the owning worker is not available to abort the child
 * itself (a stale pid after a hard-killed worker). Normal cancellation goes
 * through the worker's AbortController so the pipeline records its own stop.
 */

const DEFAULT_STOP_GRACE_MS = 30_000;
const POLL_INTERVAL_MS = 100;

/** Whether the pid or its process group still has a live process. */
export function processGroupAlive(pid: number): boolean {
  const probe = (target: number): boolean => {
    try {
      process.kill(target, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  if (process.platform !== "win32" && probe(-pid)) return true;
  return probe(pid);
}

/** Send one signal to the child's process group (falling back to the pid). */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

export interface StopProcessGroupOptions {
  /** How long SIGTERM may take before SIGKILL (default 30 s). */
  graceMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * TERM the process group, wait for it to exit, then KILL it if it is still
 * alive. Never throws; returns whether the process group is gone.
 */
export async function stopProcessGroup(
  pid: number,
  options: StopProcessGroupOptions = {},
): Promise<boolean> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const graceMs = options.graceMs ?? DEFAULT_STOP_GRACE_MS;
  if (!processGroupAlive(pid)) return true;
  signalProcessGroup(pid, "SIGTERM");
  const deadline = now() + graceMs;
  while (processGroupAlive(pid)) {
    if (now() >= deadline) {
      signalProcessGroup(pid, "SIGKILL");
      // Give the kernel a moment to reap the group, without an unbounded wait.
      for (let i = 0; i < 10 && processGroupAlive(pid); i++) await sleep(POLL_INTERVAL_MS);
      return !processGroupAlive(pid);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return true;
}
