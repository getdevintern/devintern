/**
 * Best-effort lookup of the process listening on a local TCP port: PID and
 * process name only, never the command line or environment. A missing tool,
 * permission denial, or unsupported platform returns null.
 */

import { readdir, readFile, readlink } from "fs/promises";

export interface DashboardPortHolder {
  pid: number;
  name: string;
}

/** Upper bound for the fallback `lsof` probe (the worker log line must not wait on it). */
const LSOF_TIMEOUT_MS = 500;

/** Run one lookup command with no stdin and a short timeout; null on any failure. */
export async function runLookupCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<string | null> {
  try {
    const child = Bun.spawn([command, ...args], {
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const kill = (signal: "SIGTERM" | "SIGKILL"): void => {
      try {
        child.kill(signal);
      } catch {
        // Already exited or unkillable.
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        kill("SIGTERM");
        // A child that ignores SIGTERM must not outlive the lookup.
        setTimeout(() => kill("SIGKILL"), 100).unref?.();
        resolve(null);
      }, timeoutMs);
    });
    const finished = Promise.all([new Response(child.stdout).text(), child.exited]).then(
      ([stdout, exitCode]) => (exitCode === 0 ? stdout : null),
      () => null,
    );
    try {
      return await Promise.race([finished, deadline]);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/** Parse `lsof -F pc` output (one `p<pid>` line per process, then `c<name>`). Exported for tests. */
export function parseLsofHolder(output: string): DashboardPortHolder | null {
  let pid: number | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
    } else if (line.startsWith("c") && pid !== undefined) {
      const name = cleanProcessName(line.slice(1));
      if (name) return { pid, name };
    }
  }
  return pid === undefined ? null : { pid, name: "unknown" };
}

/**
 * Process names are single-line, free of C0/C1 control characters (including
 * ESC and DEL), bounded, and never a full command line. Shared by every lookup
 * and the worker log line.
 */
export function cleanProcessName(raw: string): string {
  // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return name.length > 80 ? name.slice(0, 80) : name;
}

/** `lsof -nP -iTCP:<port> -sTCP:LISTEN -F pc`; `-F pc` asks for pid and name only. */
async function findHolderWithLsof(port: number): Promise<DashboardPortHolder | null> {
  const output = await runLookupCommand(
    "lsof",
    ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pc"],
    LSOF_TIMEOUT_MS,
  );
  return output === null ? null : parseLsofHolder(output);
}

/** Listening socket inodes for `port` from one `/proc/net/tcp{6}` table. Exported for tests. */
export async function listeningSocketInodes(tablePath: string, portHex: string): Promise<string[]> {
  let table: string;
  try {
    table = await readFile(tablePath, "utf8");
  } catch {
    return [];
  }
  const inodes: string[] = [];
  for (const line of table.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    // local_address is `IP:PORT` in hex; state 0A is LISTEN; field 9 is the inode.
    if (fields.length < 10 || fields[3] !== "0A") continue;
    if (!fields[1]?.endsWith(`:${portHex}`)) continue;
    const inode = fields[9];
    if (inode && inode !== "0" && /^\d+$/.test(inode)) inodes.push(inode);
  }
  return inodes;
}

/** Find the PID owning one of `targets` (`socket:[inode]`) by scanning `/proc/<pid>/fd`. */
async function findPidForSockets(targets: ReadonlySet<string>): Promise<number | null> {
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return null;
  }
  const pids = entries.filter((entry) => /^\d+$/.test(entry));
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = await readdir(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    const links = await Promise.all(
      fds.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => null)),
    );
    if (links.some((target) => target !== null && targets.has(target))) return Number(pid);
  }
  return null;
}

/** Linux `/proc` lookup: no external tool, no full command lines. */
async function findHolderViaProc(port: number): Promise<DashboardPortHolder | null> {
  if (process.platform !== "linux") return null;
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes = [
    ...(await listeningSocketInodes("/proc/net/tcp", portHex)),
    ...(await listeningSocketInodes("/proc/net/tcp6", portHex)),
  ];
  if (inodes.length === 0) return null;
  const pid = await findPidForSockets(new Set(inodes.map((inode) => `socket:[${inode}]`)));
  if (pid === null) return null;
  let name = "unknown";
  try {
    const comm = await readFile(`/proc/${pid}/comm`, "utf8");
    name = cleanProcessName(comm) || name;
  } catch {
    // The process exited or is hidden; the pid is still useful.
  }
  return { pid, name };
}

export interface PortHolderLookups {
  platform: NodeJS.Platform;
  viaProc: (port: number) => Promise<DashboardPortHolder | null>;
  viaLsof: (port: number) => Promise<DashboardPortHolder | null>;
}

/**
 * Platform fallback order: `/proc` first, then `lsof` on non-Windows, with
 * any lookup error treated as "not found". Exported for tests.
 */
export async function resolvePortHolder(
  port: number,
  lookups: PortHolderLookups,
): Promise<DashboardPortHolder | null> {
  let viaProc: DashboardPortHolder | null = null;
  try {
    viaProc = await lookups.viaProc(port);
  } catch {
    viaProc = null;
  }
  if (viaProc) return viaProc;
  if (lookups.platform === "win32") return null;
  try {
    return await lookups.viaLsof(port);
  } catch {
    return null;
  }
}

/**
 * Find the process listening on loopback `port`, best effort.
 *
 * Linux reads `/proc/net/tcp{6}` and `/proc/<pid>/fd`, falling back to `lsof`;
 * other Unixes use `lsof`; unsupported platforms return null. Never throws.
 */
export async function findDashboardPortHolder(port: number): Promise<DashboardPortHolder | null> {
  return resolvePortHolder(port, {
    platform: process.platform,
    viaProc: findHolderViaProc,
    viaLsof: findHolderWithLsof,
  });
}
