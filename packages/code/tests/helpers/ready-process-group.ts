import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

/** A detached process group whose signal handling was in place before the test got it. */
export interface ReadyProcessGroup {
  /** Pid of the group leader, which is also the process-group id. */
  pid: number;
  /** How the leader ended: an exit code, or the signal that killed it. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Close the group's stdin; ends a group from {@link spawnHeldGroup}. */
  release(): void;
}

/**
 * Spawn `sh -c script` as a detached group and wait until it prints a line.
 * Print it after installing the traps: a SIGTERM that arrives earlier would
 * kill the shell, which on a busy host reverses the order a test asserts.
 */
async function spawnReadyGroup(script: string): Promise<ReadyProcessGroup> {
  const child: ChildProcess = spawn("sh", ["-c", script], {
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited: ReadyProcessGroup["exited"] = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", () => reject(new Error("the process group exited before it was ready")));
  });
  return { pid: child.pid!, exited, release: () => void child.stdin!.end() };
}

/**
 * A group that ignores SIGTERM and stays alive until the test calls
 * `release()` (or something sends SIGKILL). It also ends when the test process
 * dies, because that closes its stdin.
 */
export function spawnHeldGroup(): Promise<ReadyProcessGroup> {
  return spawnReadyGroup('trap "" TERM; echo ready; read -r _; exit 0');
}

/** A group that exits 0 on its own, `seconds` after SIGTERM. */
export function spawnSlowTerminatingGroup(seconds: number): Promise<ReadyProcessGroup> {
  return spawnReadyGroup(
    `trap "sleep ${seconds}; exit 0" TERM; echo ready; while :; do sleep 0.2; done`,
  );
}
