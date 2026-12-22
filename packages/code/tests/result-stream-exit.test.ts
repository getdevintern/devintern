/**
 * While a runner waits for a child's fd-3 stream, the child has already exited:
 * a cancel or timeout arriving then must not relabel how it ended.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runAutoMergeViaCli } from "../src/lib/acquirers/auto-merge-cli";
import { runResolveConflictsViaCli } from "../src/lib/acquirers/review-cli";
import { taskProcessDeathReason } from "../src/lib/worker/dead-run";
import type { AutoMergePolicy } from "../src/lib/review/auto-merge";

// Exits 1 without a record, leaving a grandchild that keeps fd 3 open for
// longer than the runner waits for it.
const STUB = `
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";

spawn("sleep", ["3"], { stdio: ["ignore", "ignore", "ignore", 3] }).unref();
writeFileSync(process.env.STUB_PID_FILE + ".tmp", String(process.pid));
renameSync(process.env.STUB_PID_FILE + ".tmp", process.env.STUB_PID_FILE);
process.exit(1);
`;

interface RunOptions {
  entrypoint: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const RUNNERS = [
  {
    name: "auto-merge",
    exitMessage: taskProcessDeathReason({ signal: null, code: 1 }),
    start: (opts: RunOptions) =>
      runAutoMergeViaCli("acme/widgets", 7, {
        ...opts,
        expectedHeadSha: "abc123",
        policy: { method: "squash", review: true, safePaths: [], denyPaths: [] } as AutoMergePolicy,
      }),
  },
  {
    name: "resolve-conflicts",
    exitMessage: "resolver exited with code 1",
    start: (opts: RunOptions) =>
      runResolveConflictsViaCli("acme/widgets", 7, { ...opts, outputStdio: "ignore" }),
  },
];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === "win32")("a child that exited before its stream ended", () => {
  let dir: string;
  let entrypoint: string;
  let pidFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "result-stream-exit-"));
    entrypoint = join(dir, "child.ts");
    pidFile = join(dir, "stub.pid");
    writeFileSync(entrypoint, STUB);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function options(): RunOptions {
    return { entrypoint, env: { ...process.env, STUB_PID_FILE: pidFile } };
  }

  /** Resolves once the stub has exited and been reaped by this process. */
  async function stubExited(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidFile) || alive(Number(readFileSync(pidFile, "utf8")))) {
      if (Date.now() > deadline) throw new Error("the stub never exited");
      await Bun.sleep(10);
    }
  }

  for (const { name, exitMessage, start } of RUNNERS) {
    test(`${name}: a cancel during the wait keeps the exit result`, async () => {
      const controller = new AbortController();
      let settled = false;
      const run = start({ ...options(), signal: controller.signal }).finally(() => {
        settled = true;
      });
      await stubExited();
      await Bun.sleep(100);
      expect(settled).toBe(false);
      controller.abort();
      expect(await run).toMatchObject({ outcome: "failed", message: exitMessage });
    });

    test(`${name}: a timeout elapsing during the wait keeps the exit result`, async () => {
      // Long enough for the stub to exit, shorter than the wait that follows.
      const timeoutMs = 1_200;
      const startedAt = Date.now();
      const run = start({ ...options(), timeoutMs });
      await stubExited();
      expect(Date.now() - startedAt).toBeLessThan(timeoutMs);
      expect(await run).toMatchObject({ outcome: "failed", message: exitMessage });
      expect(Date.now() - startedAt).toBeGreaterThan(timeoutMs);
    });
  }
});
