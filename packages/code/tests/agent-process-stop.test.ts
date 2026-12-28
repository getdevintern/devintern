/**
 * A timed-out run with real processes: nothing in the agent's group survives it.
 * The cases that ignore SIGTERM wait out the real 10-second grace period.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runAgentProcess } from "../src/lib/agent/agent-process";

const LIMIT_MINUTES = 0.02; // 1.2 s, enough for the shells to install their traps
const IGNORE = "trap '' TERM";

let dir: string | undefined;
let pids: number[] = [];

/** Whether a process still runs; an exited one nobody has reaped yet does not. */
function isRunning(pid: number): boolean {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
    .stdout.toString()
    .trim();
  return state !== "" && !state.startsWith("Z");
}

afterEach(() => {
  for (const pid of pids.filter(isRunning)) process.kill(pid, "SIGKILL");
  pids = [];
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** Time out an agent that hangs with one child writing to its own output. */
async function timeOut(agentTrap: string, childTrap: string) {
  dir = mkdtempSync(join(tmpdir(), "agent-stop-"));
  const pidFile = join(dir, "pids");
  const script = `${agentTrap}
sh -c "${childTrap}
while :; do sleep 0.1; done" >/dev/null 2>&1 &
echo "$$ $!" > "${pidFile}"
while :; do sleep 0.1; done`;
  const startedAt = Date.now();
  const exit = await runAgentProcess(
    { resolvedPath: "/bin/sh", args: ["-c", script] },
    {
      harness: { name: "fake", displayName: "Fake Agent" },
      call: { step: "other" },
      timeoutMinutes: LIMIT_MINUTES,
    },
  );
  const elapsedMs = Date.now() - startedAt;
  expect(existsSync(pidFile)).toBe(true);
  pids = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
  expect(exit).toMatchObject({ kind: "timed_out", timeoutMinutes: LIMIT_MINUTES });
  return { elapsedMs, running: pids.filter(isRunning) };
}

describe.skipIf(process.platform === "win32")("runAgentProcess timeout", () => {
  test("kills a child that ignores SIGTERM after the agent exits on it", async () => {
    expect((await timeOut("", IGNORE)).running).toEqual([]);
  }, 30_000);

  test("returns without the grace period when the whole group exits on SIGTERM", async () => {
    const { elapsedMs, running } = await timeOut("", "");
    expect(running).toEqual([]);
    expect(elapsedMs).toBeLessThan(8_000);
  }, 30_000);

  test("kills a group that ignores SIGTERM", async () => {
    expect((await timeOut(IGNORE, IGNORE)).running).toEqual([]);
  }, 30_000);
});
