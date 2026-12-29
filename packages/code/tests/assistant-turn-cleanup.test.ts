/**
 * When an assistant turn releases its temp directory and sandbox resources,
 * with real processes. The stopped cases wait out the 5-second grace period.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  getHarness,
  spawnAgent,
  UsageLimitError,
  USAGE_LIMIT_IDLE_MS,
} from "@devintern/agent-harness";
import type { AgentStreamEvent } from "@devintern/agent-harness";

import { createHarnessTurnLauncher } from "../src/lib/assistant/harness-turn";

const ENV_KEYS = ["CLAUDE_CODE_CLI_PATH", "AGENT_CLI_PATH"];

let dir: string;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "turn-cleanup-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  if (existsSync(join(dir, "pid"))) {
    try {
      process.kill(childPid(), "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const childPid = (): number => Number(readFileSync(join(dir, "pid"), "utf8"));

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts a child that ignores SIGTERM and holds none of the agent's pipes, so
 * the turn's `close` fires while it still runs.
 */
const STUBBORN_CHILD = () =>
  `sh -c 'trap "" TERM; echo $$ > "${dir}/pid.tmp"; mv "${dir}/pid.tmp" "${dir}/pid"; ` +
  `exec sleep 60' >/dev/null 2>&1 &\nwhile [ ! -f "${dir}/pid" ]; do sleep 0.05; done`;

/** Start a turn of a shell CLI running `body`, recording every cleanup. */
async function startTurn(
  body: string,
  options: { timeoutMs?: number; hangsAfterUsageLimit?: boolean; breakSpawn?: boolean } = {},
) {
  const cli = join(dir, "cli");
  writeFileSync(cli, `#!/bin/sh\n[ "$1" = "--version" ] && { echo 2.1.351; exit 0; }\n${body}\n`);
  chmodSync(cli, 0o755);
  process.env.CLAUDE_CODE_CLI_PATH = cli;

  /** One entry per cleanup: whether the stubborn child was still running then. */
  const cleanups: boolean[] = [];
  const launch = createHarnessTurnLauncher({
    getSandbox: async () => null,
    configuredSandbox: () => "none",
    // Not USAGE_LIMIT_IDLE_MS, which the idle test shortens.
    timeoutMs: () => options.timeoutMs ?? 120_000,
    spawnAgent: async (spawnOptions) => {
      if (options.breakSpawn) rmSync(cli);
      const spawned = await spawnAgent(spawnOptions);
      return {
        ...spawned,
        cleanup: () => {
          cleanups.push(existsSync(join(dir, "pid")) && isRunning(childPid()));
          return spawned.cleanup();
        },
      };
    },
  });
  const events: AgentStreamEvent[] = [];
  const harness = getHarness("claude-code")!;
  const running = await launch({
    harness: options.hangsAfterUsageLimit
      ? Object.create(harness, { hangsAfterUsageLimit: { value: true } })
      : harness,
    prompt: "hi",
    workspaceDir: dir,
    cwd: dir,
    policy: {},
    allowUnsandboxed: true,
    onEvent: (event) => events.push(event),
  });
  const outcome = running.done.then(
    () => ({ error: undefined, cleanupsAtSettle: cleanups.length }),
    (error: Error) => ({ error, cleanupsAtSettle: cleanups.length }),
  );
  return { running, outcome, cleanups };
}

async function waitForChild(): Promise<void> {
  while (!existsSync(join(dir, "pid"))) await Bun.sleep(20);
}

describe.skipIf(process.platform === "win32")("assistant turn cleanup", () => {
  test("a stopped turn cleans up only after a child that ignores SIGTERM is gone", async () => {
    const { running, outcome, cleanups } = await startTurn(`${STUBBORN_CHILD()}\nexec sleep 60`);
    await waitForChild();
    running.kill();
    running.kill();
    expect(await outcome).toEqual({ error: undefined, cleanupsAtSettle: 1 });
    expect(cleanups).toEqual([false]);
  }, 30_000);

  test("so does a timed-out turn", async () => {
    const { outcome, cleanups } = await startTurn(`${STUBBORN_CHILD()}\nexec sleep 60`, {
      timeoutMs: 2_000,
    });
    const { error, cleanupsAtSettle } = await outcome;
    expect(error?.message).toBe("Claude Code timed out after 2 seconds");
    expect(cleanupsAtSettle).toBe(1);
    expect(cleanups).toEqual([false]);
  }, 30_000);

  test("so does a turn stopped for sitting idle after a usage limit", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      ms?: number,
    ) => realSetTimeout(callback, ms === USAGE_LIMIT_IDLE_MS ? 500 : ms)) as typeof setTimeout);
    try {
      const { outcome, cleanups } = await startTurn(
        `${STUBBORN_CHILD()}\necho "You've hit your session limit · resets 3pm" >&2\nexec sleep 60`,
        { hangsAfterUsageLimit: true },
      );
      const { error, cleanupsAtSettle } = await outcome;
      expect(error).toBeInstanceOf(UsageLimitError);
      expect(cleanupsAtSettle).toBe(1);
      expect(cleanups).toEqual([false]);
    } finally {
      timers.mockRestore();
    }
  }, 30_000);

  test("a normal exit cleans up once, before the turn settles", async () => {
    const { outcome, cleanups } = await startTurn("exit 0");
    expect(await outcome).toEqual({ error: undefined, cleanupsAtSettle: 1 });
    expect(cleanups).toHaveLength(1);
  });

  test("a spawn failure cleans up once, before the turn rejects", async () => {
    const { outcome, cleanups } = await startTurn("exit 0", { breakSpawn: true });
    const { error, cleanupsAtSettle } = await outcome;
    expect(error?.message).toStartWith("Failed to run Claude Code: ");
    expect(cleanupsAtSettle).toBe(1);
    // A late `close` must not clean up again.
    await Bun.sleep(100);
    expect(cleanups).toHaveLength(1);
  });
});
