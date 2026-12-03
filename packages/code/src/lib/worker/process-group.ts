/**
 * Stop a detached task child together with everything it spawned.
 *
 * Task children are spawned `detached` on non-Windows, so the child pid is also
 * its process-group id. That group does not contain the agent: the harness
 * (and its sandbox wrapper, e.g. nono → harness → agent) is started with
 * `spawnReapable`, which calls `setsid`, so it runs in its own session and
 * process group, and an agent may start further sessions of its own. A signal
 * to the child's group alone never reaches them, and once the child dies they
 * are reparented and can no longer be found from it.
 *
 * {@link stopProcessTree} therefore snapshots the child's descendant tree
 * before signalling and keeps re-reading it during the grace period, so every
 * process group found under the child (the child's own, each harness group,
 * and any group a grandchild created with `setsid`) gets SIGTERM, and SIGKILL
 * once the grace period ends. A group discovered while the child is alive is
 * remembered even after the child exits, so it is still killed.
 *
 * Used by the owning worker's abort (normal cancellation and shutdown drain)
 * and by the stale-pid path when no worker owns the child any more.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const DEFAULT_STOP_GRACE_MS = 30_000;
const POLL_INTERVAL_MS = 100;

interface ProcessEntry {
  ppid: number;
  pgid: number;
}

/** Whether a pid (positive) or process group (negative) has a live member. */
function probe(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the pid or its process group still has a live process. */
export function processGroupAlive(pid: number): boolean {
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

/** Linux: read pid → (ppid, pgid) from `/proc/<pid>/stat`. */
function readProcTable(): Map<number, ProcessEntry> | null {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  const table = new Map<number, ProcessEntry>();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      // `pid (comm) state ppid pgrp ...`; comm may contain spaces and parens.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      table.set(Number(name), { ppid: Number(fields[1]), pgid: Number(fields[2]) });
    } catch {
      // The process exited while the table was read.
    }
  }
  return table;
}

/** Other Unix (macOS): read pid → (ppid, pgid) from `ps`. */
function readPsTable(): Map<number, ProcessEntry> | null {
  try {
    const output = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    const table = new Map<number, ProcessEntry>();
    for (const line of output.split("\n")) {
      const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
      if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) {
        table.set(pid!, { ppid: ppid!, pgid: pgid! });
      }
    }
    return table;
  } catch {
    return null;
  }
}

function readProcessTable(): Map<number, ProcessEntry> | null {
  if (process.platform === "win32") return null;
  return process.platform === "linux" ? (readProcTable() ?? readPsTable()) : readPsTable();
}

/**
 * Process groups of `rootPid` and every live descendant, read from the process
 * table. The caller's own group is never included. Empty when the host cannot
 * list processes.
 */
export function descendantProcessGroups(rootPid: number): number[] {
  const table = readProcessTable();
  if (!table) return [];
  const children = new Map<number, number[]>();
  for (const [pid, entry] of table) {
    const list = children.get(entry.ppid);
    if (list) list.push(pid);
    else children.set(entry.ppid, [pid]);
  }
  const ownGroup = table.get(process.pid)?.pgid;
  const groups = new Set<number>();
  const queue = [rootPid];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const pgid = table.get(pid)?.pgid;
    if (pgid !== undefined && pgid > 1 && pgid !== ownGroup) groups.add(pgid);
    queue.push(...(children.get(pid) ?? []));
  }
  return [...groups];
}

export interface StopProcessTreeOptions {
  /** How long SIGTERM may take before SIGKILL (default 30 s). */
  graceMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * TERM the child's process group and every process group under it, wait for
 * them to exit (re-reading the tree for groups started meanwhile), then KILL
 * whatever is still alive. Never throws; returns whether every group is gone.
 */
export async function stopProcessTree(
  pid: number,
  options: StopProcessTreeOptions = {},
): Promise<boolean> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const graceMs = options.graceMs ?? DEFAULT_STOP_GRACE_MS;
  const groups = new Set<number>([pid]);
  const terminated = new Set<number>();
  const alive = (): number[] => [...groups].filter((group) => processGroupAlive(group));
  /** Remember new groups under the child and TERM the ones not yet signalled. */
  const sweep = (): void => {
    if (probe(pid) || probe(-pid)) {
      for (const group of descendantProcessGroups(pid)) groups.add(group);
    }
    for (const group of groups) {
      if (terminated.has(group)) continue;
      terminated.add(group);
      signalProcessGroup(group, "SIGTERM");
    }
  };
  if (process.platform !== "win32") {
    for (const group of descendantProcessGroups(pid)) groups.add(group);
  }
  if (alive().length === 0) return true;
  sweep();
  const deadline = now() + graceMs;
  while (alive().length > 0) {
    if (now() >= deadline) {
      for (const group of alive()) signalProcessGroup(group, "SIGKILL");
      // Give the kernel a moment to reap the groups, without an unbounded wait.
      for (let i = 0; i < 10 && alive().length > 0; i++) await sleep(POLL_INTERVAL_MS);
      return alive().length === 0;
    }
    await sleep(POLL_INTERVAL_MS);
    if (process.platform !== "win32") sweep();
  }
  return true;
}
