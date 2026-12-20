/**
 * Worker-embedded dashboard when its port is already taken, against the built CLI.
 *
 * Production behavior under test:
 * - `packages/code/src/lib/workspace/worker-dashboard.ts`: an address-in-use
 *   bind keeps the worker running, logs one warning per holder, retries in the
 *   background (3 s, doubling to a 30 s cap), logs
 *   `Dashboard came up after retrying on port <port>.` once the port frees, and
 *   cancels a pending retry on stop.
 * - `packages/code/src/lib/observability/dashboard-port-holder.ts`: the warning
 *   names the holder's process name and PID (`/proc/net/tcp{6}` on Linux).
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { dashboardBaseUrl, waitForDashboardHealth } from "../../helpers/dashboard";
import { ensureLoopbackBypassesProxy } from "../../helpers/loopback-proxy";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const builtCli = existsSync(cliPath);

const BUSY_WARNING = /Dashboard could not start \(/g;
const RECOVERED = /Dashboard came up after retrying on port \d+\./g;

/** A separate process that binds a loopback port and waits to be killed. */
interface PortBlocker {
  pid: number;
  release(): Promise<void>;
}

const blockers = new Set<PortBlocker>();
const workers = new Set<WorkerFixture>();

afterEachCleanup(async () => {
  const failures: unknown[] = [];
  for (const blocker of blockers) {
    await blocker.release().catch((error) => failures.push(error));
  }
  blockers.clear();
  for (const worker of workers) {
    await worker.stopLockHolder().catch((error) => failures.push(error));
    await worker.dispose().catch((error) => failures.push(error));
  }
  workers.clear();
  if (failures.length > 0) throw new AggregateError(failures, "port-retry cleanup failed");
});

/** Prepare the workspace; the markdown tracker needs a directory even with no ready task. */
async function prepareWorker(worker: WorkerFixture): Promise<void> {
  await worker.prepare();
  const tasksDir = join(worker.root, "markdown-tasks");
  mkdirSync(tasksDir, { recursive: true });
  worker.env.MARKDOWN_TASKS_DIR = tasksDir;
}

async function blockPort(port: number): Promise<PortBlocker> {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `Bun.serve({ hostname: "127.0.0.1", port: ${port}, fetch: () => new Response("blocked") });
       console.log("listening");
       setInterval(() => {}, 1 << 30);`,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const blocker: PortBlocker = {
    pid: child.pid,
    async release() {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    },
  };
  blockers.add(blocker);
  const reader = child.stdout.getReader();
  const deadline = Date.now() + 15_000;
  let seen = "";
  while (!seen.includes("listening")) {
    if (Date.now() > deadline) throw new Error("port blocker did not start listening");
    const { value, done } = await reader.read();
    if (done) throw new Error("port blocker exited before listening");
    seen += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return blocker;
}

function newWorker(port: number): WorkerFixture {
  const worker = new WorkerFixture({
    dashboard: { port },
    workspaceTomlExtra: 'task_query = "status=todo"',
  });
  workers.add(worker);
  return worker;
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/** True when nothing accepts connections on the loopback port. */
async function portIsFree(port: number): Promise<boolean> {
  try {
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("x") });
    await server.stop(true);
    return true;
  } catch {
    return false;
  }
}

test.skipIf(!builtCli)(
  "a worker whose dashboard port is busy keeps working, retries, and serves the dashboard once the port frees",
  async () => {
    ensureLoopbackBypassesProxy();
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const blocker = await blockPort(port);
    const worker = newWorker(port);
    await prepareWorker(worker);
    worker.start();
    await worker.waitForReady();
    await worker.waitForOutput(BUSY_WARNING, 30_000, "the dashboard busy warning");
    expect(count(worker.logs, RECOVERED)).toBe(0);

    // Queue work is not blocked by the missing dashboard.
    const task = await worker.addTask({
      title: "Run while the dashboard port is busy",
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    const settled = await worker.waitForSettled(task.id, 90_000);
    expect(settled.task.status, worker.tail()).toBe("done");
    expect(count(worker.logs, RECOVERED)).toBe(0);

    await blocker.release();
    await worker.waitForOutput(RECOVERED, 60_000, "the dashboard recovery line");
    await waitForDashboardHealth(baseUrl, {
      assertAlive: () => {
        if (!worker.running) throw new Error(`worker exited\n${worker.tail()}`);
      },
      describe: () => worker.tail(),
    });
    const runs = await fetch(`${baseUrl}/api/runs`);
    expect(runs.status).toBe(200);
    expect(count(worker.logs, RECOVERED)).toBe(1);
    expect(worker.running).toBe(true);
  },
  240_000,
);

test.skipIf(!builtCli)(
  "the busy-port warning names the holding process once, not on every retry",
  async () => {
    const port = await freePort();
    const blocker = await blockPort(port);
    const worker = newWorker(port);
    await prepareWorker(worker);
    worker.start();
    await worker.waitForReady();
    await worker.waitForOutput(BUSY_WARNING, 30_000, "the dashboard busy warning");

    // Retries run at about 3 s and 9 s; outlast both before counting. This is
    // a negative assertion, so the only way to observe it is to let time pass.
    await Bun.sleep(11_000);
    expect(count(worker.logs, BUSY_WARNING), worker.tail()).toBe(1);

    // Linux resolves the holder from /proc. Elsewhere the lookup falls back to
    // lsof, which this test does not require, so only the name is skipped.
    if (process.platform === "linux") {
      expect(worker.logs).toMatch(
        new RegExp(`Port ${port} is held by \\S+ \\(pid ${blocker.pid}\\)`),
      );
    } else {
      console.warn(
        `holder-name assertion skipped on ${process.platform}: /proc lookup is Linux-only`,
      );
    }

    await blocker.release();
    await worker.waitForOutput(RECOVERED, 60_000, "the dashboard recovery line");
    expect(count(worker.logs, BUSY_WARNING)).toBe(1);
    expect(worker.logs).not.toMatch(/ghp_|Bearer /);
  },
  120_000,
);

test.skipIf(!builtCli)(
  "stopping the worker while a dashboard retry is pending exits cleanly and never binds the port late",
  async () => {
    const port = await freePort();
    const blocker = await blockPort(port);
    const worker = newWorker(port);
    await prepareWorker(worker);
    worker.start();
    await worker.waitForReady();
    await worker.waitForOutput(BUSY_WARNING, 30_000, "the dashboard busy warning");

    await worker.stop();
    expect(worker.running).toBe(false);

    await blocker.release();
    // A cancelled retry never fires; give the next scheduled attempts time to
    // (wrongly) happen before checking that the port stayed free.
    await Bun.sleep(7_000);
    expect(await portIsFree(port)).toBe(true);
    expect(count(worker.logs, RECOVERED)).toBe(0);
  },
  120_000,
);
