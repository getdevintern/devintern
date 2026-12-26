import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedHarnessChain } from "@devintern/agent-harness";

import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerFailover } from "../src/lib/worker/failover";
import {
  listWorkerControlRequests,
  pruneWorkerControlStatuses,
  readWorkerControlStatus,
  writeWorkerControlRequest,
  writeWorkerControlStatus,
} from "../src/lib/worker/control-request";
import type { ClearHarnessLimitControlRequest } from "../src/lib/worker/control-request";
import { startWorkerControlWatcher } from "../src/lib/worker/control-watcher";
import { clearHarnessLimitAction } from "../src/lib/worker/harness-limit";
import { runWorkerHarnessCommand } from "../src/lib/workspace/harness-command";
import { readProcessStartTime } from "../src/lib/workspace/injected-recovery";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";
import { spawnHeldGroup } from "./helpers/ready-process-group";

const WORKSPACE_TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-clear-limit-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  dbPath = workspaceDbPath(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function chain(entries: Array<[string, string]>): ResolvedHarnessChain {
  return {
    entries: entries.map(([name, path]) => ({ name, harness: name, path })),
    parsed: entries.map(([name]) => name),
    multiHarness: entries.length > 1,
    issues: [],
  } as unknown as ResolvedHarnessChain;
}

function withQueue<T>(fn: (queue: WebhookQueue) => T): T {
  const queue = new WebhookQueue({ dbPath });
  try {
    return fn(queue);
  } finally {
    queue.close();
  }
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    options: {
      log: (message: string) => out.push(message),
      error: (message: string) => err.push(message),
    },
  };
}

test("setting an earlier limit shortens the running worker's window", () => {
  withQueue((queue) => {
    const failover = new WorkerFailover({
      chain: chain([["codex", "/bin/true"]]),
      queue,
      log: () => {},
    });
    const later = Date.now() + 7_200_000;
    const earlier = later - 3_600_000;
    failover.setLimit("codex", later);
    failover.setLimit("codex", earlier);
    expect(failover.limitedUntil("codex")).toBe(earlier);
    expect(queue.getAllRateLimits().codex).toBe(earlier);
    failover.stop();
  });
});

describe("harness clear-limit without a worker", () => {
  test("clears only the persisted window and reports the next-start behavior", async () => {
    const until = Date.now() + 60_000;
    withQueue((queue) => queue.setRateLimit("codex", until));
    const result = await clearHarnessLimitAction({
      workspaceDir: dir,
      dbPath,
      harness: "codex",
      actor: "cli",
      waitMs: 50,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result).toMatchObject({
        harness: "codex",
        cleared: true,
        workerRunning: false,
      });
      expect(result.result.message).toContain("next worker start");
    }
    expect(withQueue((queue) => queue.getAllRateLimits()).codex).toBeUndefined();
  });

  test("--until sets a window instead of clearing", async () => {
    const untilMs = Date.now() + 120_000;
    const cap = capture();
    const code = await runWorkerHarnessCommand(
      [
        "clear-limit",
        "codex",
        "--until",
        new Date(untilMs).toISOString(),
        "--json",
        "--workspace",
        workspaceConfigPath(dir),
      ],
      { ...cap.options, waitMs: 50 },
    );
    expect(code, cap.err.join("\n")).toBe(0);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      harness: "codex",
      cleared: false,
      untilMs,
      workerRunning: false,
    });
    expect(withQueue((queue) => queue.getAllRateLimits()).codex).toBe(untilMs);
  });

  test("an unknown harness is refused", async () => {
    const cap = capture();
    const code = await runWorkerHarnessCommand(
      ["clear-limit", "not-a-harness", "--workspace", workspaceConfigPath(dir)],
      cap.options,
    );
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("unknown harness");
  });
});

describe("harness clear-limit through the worker", () => {
  test("the running worker clears its in-memory window and fails back by priority", async () => {
    const queue = new WebhookQueue({ dbPath });
    const failover = new WorkerFailover({
      queue,
      chain: chain([
        ["claude-code", "/bin/true"],
        ["codex", "/bin/true"],
      ]),
      checkInstalled: false,
    });
    const store = new InjectedTaskStore(dbPath);
    const watcher = startWorkerControlWatcher({
      workspaceDir: dir,
      intervalMs: 10,
      handler: {
        dbPath,
        store,
        requestCancel: () => false,
        failover: () => failover,
        clearPersistedLimit: (harness) => queue.clearRateLimit(harness),
        persistLimit: (harness, untilMs) => queue.setRateLimit(harness, untilMs),
      },
    });
    try {
      // Limit the primary so the worker fails over to codex, as a real report would.
      queue.setRateLimit("claude-code", Date.now() + 60_000);
      failover.manager.reportUsageLimit(Date.now() + 60_000, "claude-code");
      expect(failover.activeName).toBe("codex");

      const request: ClearHarnessLimitControlRequest = {
        id: "req-1",
        pid: process.pid,
        requestedAt: Date.now(),
        kind: "clear-harness-limit",
        harness: "claude-code",
        actor: "dashboard",
      };
      expect(writeWorkerControlRequest(dir, request)).toBe(true);
      await watcher.check();

      expect(listWorkerControlRequests(dir)).toEqual([]);
      const status = readWorkerControlStatus(dir, request.id);
      expect(status).toMatchObject({
        state: "done",
        outcome: "cleared",
        activeHarness: "claude-code",
      });
      expect(failover.activeName).toBe("claude-code");
      expect(failover.limitedUntil("claude-code")).toBeNull();
      expect(queue.getAllRateLimits()["claude-code"]).toBeUndefined();
    } finally {
      watcher.stop();
      store.close();
      queue.close();
      failover.stop();
    }
  });

  test("a request addressed to another worker pid is discarded, not applied", async () => {
    const queue = new WebhookQueue({ dbPath });
    const failover = new WorkerFailover({
      queue,
      chain: chain([["claude-code", "/bin/true"]]),
      checkInstalled: false,
    });
    const store = new InjectedTaskStore(dbPath);
    const watcher = startWorkerControlWatcher({
      workspaceDir: dir,
      intervalMs: 10,
      handler: {
        dbPath,
        store,
        requestCancel: () => false,
        failover: () => failover,
        clearPersistedLimit: (harness) => queue.clearRateLimit(harness),
        persistLimit: (harness, untilMs) => queue.setRateLimit(harness, untilMs),
      },
    });
    try {
      queue.setRateLimit("claude-code", Date.now() + 60_000);
      const request: ClearHarnessLimitControlRequest = {
        id: "req-stale",
        pid: process.pid + 1,
        requestedAt: Date.now(),
        kind: "clear-harness-limit",
        harness: "claude-code",
        actor: "cli",
      };
      writeWorkerControlRequest(dir, request);
      await watcher.check();
      expect(existsSync(join(dir, ".worker.control", `request-${request.id}.json`))).toBe(false);
      expect(queue.getAllRateLimits()["claude-code"]).toBeGreaterThan(Date.now());
    } finally {
      watcher.stop();
      store.close();
      queue.close();
      failover.stop();
    }
  });

  test("the CLI waits for the worker and reports the new active harness", async () => {
    const queue = new WebhookQueue({ dbPath });
    const failover = new WorkerFailover({
      queue,
      chain: chain([
        ["claude-code", "/bin/true"],
        ["codex", "/bin/true"],
      ]),
      checkInstalled: false,
    });
    const store = new InjectedTaskStore(dbPath);
    const watcher = startWorkerControlWatcher({
      workspaceDir: dir,
      intervalMs: 10,
      handler: {
        dbPath,
        store,
        requestCancel: () => false,
        failover: () => failover,
        clearPersistedLimit: (harness) => queue.clearRateLimit(harness),
        persistLimit: (harness, untilMs) => queue.setRateLimit(harness, untilMs),
      },
    });
    // The CLI only asks the worker when the lock names a live pid.
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    try {
      queue.setRateLimit("claude-code", Date.now() + 60_000);
      failover.manager.reportUsageLimit(Date.now() + 60_000, "claude-code");
      const cap = capture();
      const pending = runWorkerHarnessCommand(
        ["clear-limit", "claude-code", "--json", "--workspace", workspaceConfigPath(dir)],
        { ...cap.options, waitMs: 5_000 },
      );
      // The watcher is not on a timer here: one check picks up the request.
      for (
        let attempt = 0;
        attempt < 100 && listWorkerControlRequests(dir).length === 0;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await watcher.check();
      const code = await pending;
      expect(code, cap.err.join("\n")).toBe(0);
      expect(JSON.parse(cap.out[0]!)).toMatchObject({
        harness: "claude-code",
        cleared: true,
        workerRunning: true,
        activeHarness: "claude-code",
      });
    } finally {
      watcher.stop();
      store.close();
      queue.close();
      failover.stop();
    }
  });

  test("a slow stale-child cancel does not hold a clear-limit request behind it", async () => {
    const taskFile = join(dir, "local-a.md");
    writeFileSync(taskFile, "prompt");
    // A previous worker's child that ignores SIGTERM: its cancel stays pending
    // until this test releases it (or the 15 s grace period ends).
    const stubborn = await spawnHeldGroup();
    const store = new InjectedTaskStore(dbPath);
    const queue = new WebhookQueue({ dbPath });
    store.enqueue({ taskKey: "local-a", repo: "backend", title: "A", body: "B", taskFile });
    const claimed = store.claimNext()!;
    store.setChildPid(claimed.id, stubborn.pid, readProcessStartTime(stubborn.pid) ?? Date.now());
    const watcher = startWorkerControlWatcher({
      workspaceDir: dir,
      intervalMs: 3_600_000,
      log: () => undefined,
      handler: {
        dbPath,
        store,
        requestCancel: () => false,
        failover: () => null,
        clearPersistedLimit: (harness) => queue.clearRateLimit(harness),
        persistLimit: (harness, untilMs) => queue.setRateLimit(harness, untilMs),
        log: () => undefined,
      },
    });
    let checking: Promise<void> | undefined;
    try {
      queue.setRateLimit("claude-code", Date.now() + 60_000);
      writeWorkerControlRequest(dir, {
        id: "req-cancel",
        pid: process.pid,
        requestedAt: Date.now() - 10,
        kind: "cancel-task",
        taskKey: "local-a",
        actor: "cli",
        graceMs: 15_000,
      });
      writeWorkerControlRequest(dir, {
        id: "req-clear",
        pid: process.pid,
        requestedAt: Date.now(),
        kind: "clear-harness-limit",
        harness: "claude-code",
        actor: "cli",
      });
      checking = watcher.check();
      // Wait for whichever request is answered first. Handled one by one, the
      // cancel is answered before (or together with) the clear-limit.
      const deadline = Date.now() + 25_000;
      while (
        !readWorkerControlStatus(dir, "req-clear") &&
        !readWorkerControlStatus(dir, "req-cancel") &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // The cancel is still waiting for the stubborn child.
      expect(readWorkerControlStatus(dir, "req-cancel")).toBeNull();
      expect(store.getByTaskKey("local-a")!.status).toBe("running");
      expect(readWorkerControlStatus(dir, "req-clear")?.state).toBe("done");
      stubborn.release();
      await checking;
      expect(readWorkerControlStatus(dir, "req-cancel")?.outcome).toBe("cancelled");
      expect(store.getByTaskKey("local-a")!.status).toBe("cancelled");
    } finally {
      watcher.stop();
      try {
        process.kill(-stubborn.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      // The pending cancel writes to the store and `dir`; let it finish before
      // they are closed and removed, also when an assertion above failed.
      await checking;
      store.close();
      queue.close();
    }
  });

  test("old uncollected status files are pruned; fresh ones and requests are kept", () => {
    const status = (id: string) => ({
      id,
      pid: process.pid,
      kind: "cancel-task" as const,
      state: "done" as const,
      updatedAt: Date.now(),
    });
    writeWorkerControlStatus(dir, status("old"));
    writeWorkerControlStatus(dir, status("fresh"));
    writeWorkerControlRequest(dir, {
      id: "queued",
      pid: process.pid,
      requestedAt: Date.now(),
      kind: "clear-harness-limit",
      harness: "claude-code",
      actor: "cli",
    });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    utimesSync(join(dir, ".worker.control", "status-old.json"), twoDaysAgo, twoDaysAgo);
    utimesSync(join(dir, ".worker.control", "request-queued.json"), twoDaysAgo, twoDaysAgo);
    expect(pruneWorkerControlStatuses(dir)).toBe(1);
    expect(readWorkerControlStatus(dir, "old")).toBeNull();
    expect(readWorkerControlStatus(dir, "fresh")).not.toBeNull();
    expect(listWorkerControlRequests(dir).map((request) => request.id)).toEqual(["queued"]);
  });
});
