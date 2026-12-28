/**
 * Offline plan tests with scripted supervisor turns on a local bare remote (no
 * pull requests), behind a refusing proxy. The pull request counterpart is
 * `supervised-pr-plans.ts`. {@link installShiftedClock} moves the worker's
 * clock past long waits.
 */

import { expect, test } from "bun:test";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpStdioClient } from "./mcp-client";
import { withPlanFixture } from "./plans";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import { UNSANDBOXED_ASSISTANT_TOML } from "./supervisor-script";
import { unixSocketSkipReason } from "./unix-socket";
import { cliPath } from "./worker";
import type { WorkerFixture } from "./worker";

const cliMissing = !existsSync(cliPath);
// A running turn reaches its plan tools over the MCP bridge's Unix socket.
const noSockets = await unixSocketSkipReason();
if (noSockets && !cliMissing) {
  console.warn(`Skipping the supervised local plan tests: ${noSockets}`);
}
const socketNote = noSockets ? ` [skipped: ${noSockets}]` : "";

/**
 * A plan fixture with these `[orchestrator]` keys; skipped without a CLI build,
 * and, when `runsTurns`, where the sandbox refuses Unix sockets.
 */
export function supervisedLocalTest(
  name: string,
  { orchestrator = "", runsTurns }: { orchestrator?: string; runsTurns: boolean },
  fn: (worker: WorkerFixture, client: McpStdioClient) => Promise<void>,
): void {
  const run = async () => {
    const proxy = await startRecordingProxy();
    try {
      // The plan fixture ends on its own `[orchestrator]` table, so the extra keys go first.
      const workspaceTomlExtra = `${orchestrator}\n\n${UNSANDBOXED_ASSISTANT_TOML}`;
      await withPlanFixture({ workspaceTomlExtra }, async (worker, client) => {
        Object.assign(worker.env, proxyEnvironment(proxy.url));
        await fn(worker, client);
        expect(proxy.requests()).toEqual([]);
      });
    } finally {
      await proxy.close();
    }
  };
  const blocked = runsTurns && noSockets !== undefined;
  test.skipIf(cliMissing || blocked)(`${name}${blocked ? socketNote : ""}`, run, 300_000);
}

/**
 * Give the worker, its task processes and later CLI commands a movable wall
 * clock (`shifted-clock-preload.cjs`). Call before `start`. Unlike a
 * daemon-only shift, run records and queue rows stay on one clock. Move it only
 * while no task is running.
 *
 * @returns Moves the clock to `target` (epoch ms).
 */
export function installShiftedClock(worker: WorkerFixture): (target: number) => void {
  const offsetPath = join(worker.root, "clock-offset");
  const write = (offset: number) => {
    writeFileSync(`${offsetPath}.next`, String(offset));
    renameSync(`${offsetPath}.next`, offsetPath);
  };
  write(0);
  worker.env.E2E_CLOCK_OFFSET_FILE = offsetPath;
  worker.env.BUN_OPTIONS = `--preload ${join(import.meta.dir, "shifted-clock-preload.cjs")}`;
  return (target) => write(target - Date.now());
}
