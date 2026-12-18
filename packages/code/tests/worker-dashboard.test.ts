import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import { createWorkerRuntime } from "../src/lib/workspace/worker-runtime";
import type { WorkerRuntime } from "../src/lib/workspace/worker-runtime";
import { isAddressInUseError, startWorkerDashboard } from "../src/lib/workspace/worker-dashboard";
import type { WorkerDashboardOptions } from "../src/lib/workspace/worker-dashboard";
import { createPickupGate } from "../src/lib/worker/schedule";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import type { DashboardAutomationActions } from "../src/lib/automation/acquirer";

const AUTOMATION_ACTIONS: DashboardAutomationActions = {
  list: () => [],
  trigger: async () => ({ ok: true }),
};

function configForPort(port: number, dashboard = true): WorkspaceConfig {
  return parseWorkspaceConfig(`
[workspace]
dashboard = ${dashboard}
dashboard_port = ${port}

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`);
}

function optionsFor(
  config: WorkspaceConfig,
  runtime: WorkerRuntime,
  overrides: Partial<WorkerDashboardOptions> = {},
): WorkerDashboardOptions {
  return {
    runtime,
    config,
    automationActions: AUTOMATION_ACTIONS,
    pickupGate: createPickupGate(config.worker.schedule),
    supervisor: createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 }),
    ...overrides,
  };
}

function occupyEphemeralPort(): { blocker: ReturnType<typeof Bun.serve>; port: number } {
  const blocker = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("blocker"),
  });
  return { blocker, port: blocker.port! };
}

async function healthy(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(300),
    });
    return response.ok && (await response.text()).includes('"status":"ok"');
  } catch {
    return false;
  }
}

async function canBind(port: number): Promise<boolean> {
  try {
    const server = Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch: () => new Response("free"),
    });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

function captureConsole(): {
  logs: string[];
  warns: string[];
  restore(): void;
} {
  const logs: string[] = [];
  const warns: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => void warns.push(args.map(String).join(" "));
  return {
    logs,
    warns,
    restore() {
      console.log = originalLog;
      console.warn = originalWarn;
    },
  };
}

describe("worker dashboard bind retry", () => {
  let workspaceDir: string;
  let savedWorkspaceDir: string | undefined;
  let savedQueueDb: string | undefined;
  let consoleCapture: ReturnType<typeof captureConsole>;
  const activeBlockers: Array<ReturnType<typeof Bun.serve>> = [];
  const activeRuntimes: WorkerRuntime[] = [];

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "devintern-worker-dashboard-"));
    mkdirSync(join(workspaceDir, "state"), { recursive: true });
    savedWorkspaceDir = process.env.DEVINTERN_WORKSPACE_DIR;
    savedQueueDb = process.env.WEBHOOK_QUEUE_DB;
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    process.env.WEBHOOK_QUEUE_DB = join(workspaceDir, "state", "queue.db");
    consoleCapture = captureConsole();
  });

  afterEach(async () => {
    consoleCapture.restore();
    for (const runtime of activeRuntimes.splice(0)) await runtime.stop();
    for (const blocker of activeBlockers.splice(0)) blocker.stop(true);
    if (savedWorkspaceDir === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
    else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspaceDir;
    if (savedQueueDb === undefined) delete process.env.WEBHOOK_QUEUE_DB;
    else process.env.WEBHOOK_QUEUE_DB = savedQueueDb;
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  function track<T extends ReturnType<typeof Bun.serve>>(server: T): T {
    activeBlockers.push(server);
    return server;
  }

  function runtimeFor(config: WorkspaceConfig): WorkerRuntime {
    const runtime = createWorkerRuntime(config);
    activeRuntimes.push(runtime);
    return runtime;
  }

  test("port occupied at startup becomes reachable once released, and stop releases it", async () => {
    const { blocker, port } = occupyEphemeralPort();
    track(blocker);
    const config = configForPort(port);
    const runtime = runtimeFor(config);

    await startWorkerDashboard(
      optionsFor(config, runtime, {
        initialRetryDelayMs: 20,
        maxRetryDelayMs: 40,
        findPortHolder: async () => ({ pid: process.pid, name: "blocker" }),
      }),
    );

    await waitFor(() =>
      consoleCapture.warns.some(
        (line) => line.includes("Dashboard could not start") && line.includes("held by blocker"),
      ),
    );
    // Keep the port busy across a few failed attempts, then free it.
    await Bun.sleep(80);
    expect(await healthy(port)).toBe(false);

    blocker.stop(true);
    await waitFor(() => healthy(port));
    expect(
      consoleCapture.logs.some((line) => line.includes("Dashboard came up after retrying")),
    ).toBe(true);

    await runtime.stop();
    await waitFor(() => canBind(port));
  });

  test("worker stop cancels a pending retry so the port is never bound later", async () => {
    const { blocker, port } = occupyEphemeralPort();
    track(blocker);
    const config = configForPort(port);
    const runtime = runtimeFor(config);

    await startWorkerDashboard(
      optionsFor(config, runtime, {
        initialRetryDelayMs: 40,
        maxRetryDelayMs: 40,
        findPortHolder: async () => null,
      }),
    );

    await runtime.stop();
    blocker.stop(true);
    await Bun.sleep(120);

    expect(await healthy(port)).toBe(false);
    expect(await canBind(port)).toBe(true);
    expect(
      consoleCapture.logs.some((line) => line.includes("Dashboard came up after retrying")),
    ).toBe(false);
  });

  test("suspendRetries at shutdown start prevents a later bind without runtime.stop()", async () => {
    const { blocker, port } = occupyEphemeralPort();
    track(blocker);
    const config = configForPort(port);
    const runtime = runtimeFor(config);

    const handle = await startWorkerDashboard(
      optionsFor(config, runtime, {
        initialRetryDelayMs: 30,
        maxRetryDelayMs: 30,
        findPortHolder: async () => null,
      }),
    );

    handle.suspendRetries();
    blocker.stop(true);
    await Bun.sleep(120);

    expect(await healthy(port)).toBe(false);
    expect(await canBind(port)).toBe(true);
  });

  test("a slow holder lookup cannot warn after the retry succeeded", async () => {
    const { blocker, port } = occupyEphemeralPort();
    track(blocker);
    const config = configForPort(port);
    const runtime = runtimeFor(config);

    await startWorkerDashboard(
      optionsFor(config, runtime, {
        initialRetryDelayMs: 20,
        maxRetryDelayMs: 20,
        findPortHolder: async () => {
          await Bun.sleep(200);
          return { pid: 1, name: "slow" };
        },
      }),
    );
    blocker.stop(true);
    await waitFor(() => healthy(port));
    await Bun.sleep(300);

    expect(consoleCapture.warns.some((line) => line.includes("Dashboard could not start"))).toBe(
      false,
    );
  });

  test("repeated failures against the same holder log once, and a new holder logs again", async () => {
    const { blocker, port } = occupyEphemeralPort();
    track(blocker);
    const config = configForPort(port);
    const runtime = runtimeFor(config);
    let holder = { pid: 1111, name: "first-holder" };

    await startWorkerDashboard(
      optionsFor(config, runtime, {
        initialRetryDelayMs: 15,
        maxRetryDelayMs: 30,
        findPortHolder: async () => holder,
      }),
    );

    await waitFor(() => consoleCapture.warns.length >= 1);
    await Bun.sleep(100);
    const busyWarnings = () =>
      consoleCapture.warns.filter((line) => line.includes("Dashboard could not start"));
    expect(busyWarnings()).toHaveLength(1);
    expect(busyWarnings()[0]).toContain("first-holder (pid 1111)");

    holder = { pid: 2222, name: "second-holder" };
    await waitFor(() => busyWarnings().length >= 2);
    expect(busyWarnings()[1]).toContain("second-holder (pid 2222)");
    await Bun.sleep(60);
    expect(busyWarnings()).toHaveLength(2);

    blocker.stop(true);
    await waitFor(() => healthy(port));
  });

  test("holder lookup failure still logs the plain warning", async () => {
    const { blocker, port } = occupyEphemeralPort();
    track(blocker);
    const config = configForPort(port);
    const runtime = runtimeFor(config);

    await startWorkerDashboard(
      optionsFor(config, runtime, {
        initialRetryDelayMs: 60,
        maxRetryDelayMs: 60,
        findPortHolder: async () => {
          throw new Error("lsof unavailable");
        },
      }),
    );

    await waitFor(() =>
      consoleCapture.warns.some((line) => line.includes("Dashboard could not start")),
    );
    const warning = consoleCapture.warns.find((line) =>
      line.includes("Dashboard could not start"),
    )!;
    expect(warning).toBe(
      `⚠️  Dashboard could not start (Failed to start server. Is port ${port} in use?); ` +
        "the worker will continue.",
    );
    expect(warning).not.toContain("held by");
    expect(warning).not.toContain("pid");
  });

  test("a non-address-in-use failure logs the plain warning and does not retry", async () => {
    const config = configForPort(45000);
    const runtime = runtimeFor(config);
    let attempts = 0;
    let holderLookups = 0;

    await startWorkerDashboard(
      optionsFor(config, runtime, {
        initialRetryDelayMs: 15,
        maxRetryDelayMs: 15,
        startServer: () => {
          attempts++;
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
        findPortHolder: async () => {
          holderLookups++;
          return null;
        },
      }),
    );

    expect(attempts).toBe(1);
    expect(holderLookups).toBe(0);
    expect(consoleCapture.warns).toEqual([
      "⚠️  Dashboard could not start (permission denied); the worker will continue.",
    ]);
    await Bun.sleep(60);
    expect(attempts).toBe(1);
    expect(consoleCapture.warns).toHaveLength(1);
  });

  test("dashboard = false starts nothing and schedules no retry", async () => {
    const { blocker, port } = occupyEphemeralPort();
    track(blocker);
    const config = configForPort(port, false);
    const runtime = runtimeFor(config);
    let starts = 0;

    await startWorkerDashboard(
      optionsFor(config, runtime, {
        startServer: () => {
          starts++;
          throw new Error("must not start");
        },
      }),
    );
    await Bun.sleep(30);

    expect(starts).toBe(0);
    expect(consoleCapture.logs).toEqual([]);
    expect(consoleCapture.warns).toEqual([]);
  });

  test("recognizes Bun and Node address-in-use failures without retrying other errors", () => {
    expect(isAddressInUseError(Object.assign(new Error("x"), { code: "EADDRINUSE" }))).toBe(true);
    expect(isAddressInUseError(new Error("Failed to start server. Is port 4400 in use?"))).toBe(
      true,
    );
    expect(isAddressInUseError(new Error("listen EADDRINUSE: address already in use"))).toBe(true);
    expect(isAddressInUseError(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(false);
    expect(isAddressInUseError(null)).toBe(false);
  });
});
