/**
 * Process-group reaper.
 *
 * Agent CLIs frequently spawn long-lived grandchildren — dev servers, watch
 * builds, `vite`, `uvicorn`, `docker compose up` — to verify their changes, and
 * routinely leave them running. Killing only the agent process orphans those
 * grandchildren: they keep running after the harness exits and, under scheduled
 * automation (systemd timers, cron), accumulate across every run.
 *
 * {@link spawnReapable} starts the child in its own process group (`detached`),
 * so the entire group can be torn down at once with {@link reapTree}. Every live
 * group is also tracked module-side and SIGTERM'd when the parent process exits,
 * so a normal finish, Ctrl-C, `systemctl stop`, or a closed terminal all clean
 * up whatever the agent left running. A caller that stops a run early uses
 * {@link stopTree}, which waits for the group and escalates to SIGKILL.
 *
 * Portable across Linux and macOS — `detached` issues `setsid(2)` on both. The
 * one gap is a grandchild that calls `setsid()` itself (true daemonization): it
 * escapes the group. On Linux a systemd unit's cgroup reaps those as a backstop
 * (see `KillMode=control-group`, the default); see the server-automation docs.
 */

import { spawn } from "child_process";
import type { ChildProcess, SpawnOptions } from "child_process";

/** PGIDs of process groups spawned via {@link spawnReapable} that are still alive. */
const trackedGroups = new Set<number>();
let handlersInstalled = false;

/** Default wait between SIGTERM and SIGKILL in {@link stopTree}. */
const STOP_GRACE_MS = 10_000;
/** How long {@link stopTree} waits for the kernel to clear a killed group. */
const KILL_WAIT_MS = 1_000;
const STOP_POLL_MS = 50;

/** Groups {@link stopTree} is still waiting on. */
const stoppingGroups = new Set<number>();
const stops = new WeakMap<ChildProcess, Promise<void>>();
/** Children whose group was seen empty, so its id may since have been reused. */
const emptiedGroups = new WeakSet<ChildProcess>();

/** SIGNAL every tracked, still-running group. Best-effort: a missing group is fine. */
function reapAllGroups(signal: NodeJS.Signals): void {
  for (const pgid of trackedGroups) {
    try {
      // Negative PID targets the whole process group.
      process.kill(-pgid, signal);
    } catch {
      // Group already exited; nothing to reap.
    }
  }
}

/**
 * Install the parent-process cleanup handlers exactly once.
 *
 * `exit` fires on every `process.exit()` path — normal completion, error exits,
 * and the SIGINT/SIGTERM handlers callers typically register that call
 * `process.exit()`. It is synchronous-only, so we send a single SIGTERM to each
 * surviving group (enough for dev servers; we don't get to wait and escalate).
 *
 * SIGHUP (e.g. a closed terminal) has no default handler that reaches `exit`, so
 * it gets its own listener. Adding any SIGHUP listener suppresses the OS default
 * (terminate), so we exit explicitly — but only while this listener is the sole
 * owner. A host that registers its own SIGHUP handler (for example the worker's
 * `WorkspaceConfigReloader`, where SIGHUP means "reload and keep running") must
 * keep control: reaping groups and exiting underneath it would kill in-flight
 * agent children on every reload, so a shared signal defers entirely.
 */
function installExitHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;

  process.on("exit", () => {
    reapAllGroups("SIGTERM");
    // Exiting in the middle of a stop: there is no later chance to escalate.
    for (const pgid of stoppingGroups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // Group already empty.
      }
    }
  });
  process.on("SIGHUP", () => {
    if (process.listenerCount("SIGHUP") > 1) return;
    reapAllGroups("SIGTERM");
    process.exit(129); // 128 + SIGHUP(1)
  });
}

/**
 * Spawn a child in its own process group so its descendants can be reaped together.
 *
 * Drop-in for `child_process.spawn`, with `detached: true` forced on. The child
 * becomes its process-group leader. Cleanup is automatic on two triggers: when
 * the child exits, its group is swept (SIGTERM) so any grandchildren it left
 * running are not orphaned; and if the parent process exits first, every tracked
 * group is SIGTERM'd. Do not call `.unref()` on the returned child — the parent
 * should keep waiting on it.
 *
 * @param command - Executable to run.
 * @param args - Arguments passed to the executable.
 * @param options - Standard spawn options; `detached` is overridden to `true`.
 * @returns The spawned {@link ChildProcess}.
 */
export function spawnReapable(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  installExitHandlers();

  const child = spawn(command, args as string[], { ...options, detached: true });

  const pgid = child.pid;
  if (pgid !== undefined) {
    trackedGroups.add(pgid);
    child.on("exit", () => {
      trackedGroups.delete(pgid);
      // Sweep anything the child left running in its group — orphaned dev
      // servers, watchers, etc. The child itself has already exited, so the
      // only remaining group members are leftovers we want gone. This is what
      // keeps a long-lived host (e.g. the webhook server) from accumulating
      // orphans between restarts, since its own "exit" handler never fires.
      try {
        process.kill(-pgid, "SIGTERM");
      } catch (error) {
        // Group already empty; nothing left to sweep.
        if ((error as NodeJS.ErrnoException).code === "ESRCH") emptiedGroups.add(child);
      }
    });
  }

  return child;
}

/**
 * Signal an entire process group spawned via {@link spawnReapable}.
 *
 * Kills the child *and everything it spawned* by signalling the negative PID
 * (the process group). Falls back to signalling just the child if the group is
 * already gone. Use this instead of `child.kill()` for timeout/cleanup paths so
 * grandchildren (dev servers, watchers) are not left orphaned.
 *
 * @param child - A child returned by {@link spawnReapable}.
 * @param signal - Signal to send (default `SIGTERM`).
 */
export function reapTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  const pgid = child.pid;
  if (pgid === undefined) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already dead.
    }
  }
}

/** Whether the group has no process left. `EPERM` means one we may not signal. */
function isGroupEmpty(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "EPERM";
  }
}

/** Poll until the group is empty; false when it still has a process after `ms`. */
async function waitForEmptyGroup(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!isGroupEmpty(pgid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
  }
  return true;
}

async function terminateGroup(child: ChildProcess, graceMs: number): Promise<void> {
  const pgid = child.pid;
  if (pgid === undefined || emptiedGroups.has(child)) return;
  reapTree(child, "SIGTERM");
  stoppingGroups.add(pgid);
  try {
    if (await waitForEmptyGroup(pgid, graceMs)) return;
    reapTree(child, "SIGKILL");
    await waitForEmptyGroup(pgid, KILL_WAIT_MS);
  } finally {
    // Never signalled again: an empty group's id can be reused.
    stoppingGroups.delete(pgid);
  }
}

/**
 * Stop a process group spawned via {@link spawnReapable}: SIGTERM, wait up to
 * `graceMs` for every member to exit, then SIGKILL whatever is left.
 *
 * Resolves as soon as the group is empty, so await it before reporting a run as
 * stopped: the leader exiting does not mean its children did. Further calls for
 * the same child return the first stop and send no further signals.
 *
 * @param child - A child returned by {@link spawnReapable}.
 * @param graceMs - How long SIGTERM may take (default 10 s).
 */
export function stopTree(child: ChildProcess, graceMs: number = STOP_GRACE_MS): Promise<void> {
  const stop = stops.get(child) ?? terminateGroup(child, graceMs);
  stops.set(child, stop);
  return stop;
}
