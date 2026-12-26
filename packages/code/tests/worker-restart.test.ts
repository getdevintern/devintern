import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LockStatus } from "../src/lib/lock-manager";
import { createWorkerRestartHandoff } from "../src/lib/worker/restart-handoff";
import {
  readWorkerRestartRequest,
  readWorkerRestartStatus,
} from "../src/lib/worker/restart-request";
import type { WorkerRestartStatus } from "../src/lib/worker/restart-request";
import {
  parseWorkerRestartArgs,
  runWorkerRestartCommand,
  WORKER_RESTART_JSON_SCHEMA,
  WORKER_RESTART_JSON_VERSION,
  workerRestartExitCode,
} from "../src/lib/worker/restart-command";
import { startWorkerRestartWatcher } from "../src/lib/worker/restart-watcher";
import { createTaskSupervisor, JobNotStartedError } from "../src/lib/worker/supervisor";
import type { TaskSupervisor } from "../src/lib/worker/supervisor";
import { createConfigRestartScheduler } from "../src/lib/workspace/worker-config-restart";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "worker-restart-"));
  tempDirs.push(dir);
  return dir;
}

function scheduleJob(supervisor: TaskSupervisor, id: string, gate: Promise<void>): Promise<void> {
  return supervisor.schedule({
    id,
    source: "test",
    repo: "backend",
    kind: "task",
    checkoutClass: "task_worktree",
    run: async () => {
      await gate;
    },
  });
}

function gatedJob(): { gate: Promise<void>; release: () => void } {
  let release!: () => void;
  // oxlint-disable-next-line promise/avoid-new -- controlled gate for the running job.
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

async function rejectsAdmission(supervisor: TaskSupervisor): Promise<boolean> {
  try {
    await supervisor.schedule({
      id: crypto.randomUUID(),
      source: "test",
      repo: "backend",
      kind: "task",
      checkoutClass: "task_worktree",
      run: async () => true,
    });
    return false;
  } catch (error) {
    return error instanceof JobNotStartedError;
  }
}

function lock(pid: number, startedAt = "2026-01-01T00:00:00.000Z"): LockStatus {
  return { running: true, pid, startedAt };
}

describe("createWorkerRestartHandoff", () => {
  test("holds admissions until running jobs finish, then keeps holding for the handover", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(supervisor, "running", gate);
    await Promise.resolve();
    let shutdowns = 0;
    const handoff = createWorkerRestartHandoff({
      supervisor,
      requestShutdown: () => {
        shutdowns++;
      },
      underServiceManager: () => true,
    });

    const progress: number[] = [];
    const waiting = handoff.holdAndWaitForIdle({
      timeoutMs: 5_000,
      intervalMs: 5,
      onProgress: (snapshot) => progress.push(snapshot.running),
    });
    expect(await rejectsAdmission(supervisor)).toBe(true);

    release();
    await job;
    expect(await waiting).toBe("idle");
    // Idle keeps the hold: no job may start before the shutdown hands over.
    expect(await rejectsAdmission(supervisor)).toBe(true);
    expect(progress[0]).toBe(1);
    expect(progress.at(-1)).toBe(0);
    expect(handoff.isRestartPending()).toBe(false);
    expect(shutdowns).toBe(0);

    handoff.releaseAdmissions();
    await supervisor.schedule({
      id: "after",
      source: "test",
      repo: "backend",
      kind: "task",
      checkoutClass: "task_worktree",
      run: async () => true,
    });
  });

  test("releases the hold when the idle timeout expires", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(supervisor, "slow", gate);
    await Promise.resolve();
    const handoff = createWorkerRestartHandoff({
      supervisor,
      requestShutdown: () => undefined,
    });

    expect(await handoff.holdAndWaitForIdle({ timeoutMs: 20, intervalMs: 5 })).toBe("timeout");
    // The worker is not left paused.
    await supervisor.schedule({
      id: "after-timeout",
      source: "test",
      repo: "backend",
      kind: "task",
      checkoutClass: "task_worktree",
      run: async () => true,
    });
    release();
    await job;
  });

  test("requests the restart once and reports the service-manager exit code", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    let shutdowns = 0;
    const handoff = createWorkerRestartHandoff({
      supervisor,
      requestShutdown: () => {
        shutdowns++;
      },
      underServiceManager: () => true,
    });

    expect(handoff.isRestartPending()).toBe(false);
    expect(await handoff.finalExitCode()).toBeUndefined();
    expect(handoff.requestRestart()).toBe(true);
    expect(handoff.requestRestart()).toBe(false);
    expect(shutdowns).toBe(1);
    expect(handoff.isRestartPending()).toBe(true);
    expect(await handoff.finalExitCode()).toBe(1);
  });

  test("spawns a successor when no service manager runs the worker", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    let spawned = 0;
    const handoff = createWorkerRestartHandoff({
      supervisor,
      requestShutdown: () => undefined,
      underServiceManager: () => false,
      spawnSuccessor: () => {
        spawned++;
        return true;
      },
    });
    handoff.requestRestart();
    expect(await handoff.finalExitCode()).toBe(0);
    expect(spawned).toBe(1);
  });

  test("falls back to the restart-requested status when the successor spawn fails", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const handoff = createWorkerRestartHandoff({
      supervisor,
      requestShutdown: () => undefined,
      underServiceManager: () => false,
      spawnSuccessor: async () => false,
    });
    handoff.requestRestart();
    expect(await handoff.finalExitCode()).toBe(1);
  });
});

describe("startWorkerRestartWatcher", () => {
  function watcherFixture(
    pid = 4242,
    options: { intervalMs?: number } = {},
  ): {
    dir: string;
    supervisor: TaskSupervisor;
    handoff: ReturnType<typeof createWorkerRestartHandoff>;
    shutdowns: () => number;
    watcher: ReturnType<typeof startWorkerRestartWatcher>;
  } {
    const dir = tempDir();
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    let shutdowns = 0;
    const handoff = createWorkerRestartHandoff({
      supervisor,
      requestShutdown: () => {
        shutdowns++;
      },
      underServiceManager: () => true,
    });
    const watcher = startWorkerRestartWatcher({
      workspaceDir: dir,
      pid,
      handoff,
      ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
      log: () => undefined,
      warn: () => undefined,
    });
    return { dir, supervisor, handoff, shutdowns: () => shutdowns, watcher };
  }

  function request(pid: number, timeoutMs = 5_000): void {
    const dir = [...tempDirs].at(-1);
    if (!dir) throw new Error("no fixture directory");
    writeFileSync(
      join(dir, ".worker.restart-request.json"),
      JSON.stringify({ id: "req-1", pid, requestedAt: Date.now(), timeoutMs }),
    );
  }

  test("an idle worker restarts immediately and clears the request", async () => {
    const fixture = watcherFixture();
    request(4242);

    await fixture.watcher.check();

    expect(fixture.shutdowns()).toBe(1);
    expect(fixture.handoff.isRestartPending()).toBe(true);
    expect(readWorkerRestartRequest(fixture.dir)).toBeNull();
    const status = readWorkerRestartStatus(fixture.dir);
    expect(status?.state).toBe("restarting");
    expect(status?.pid).toBe(4242);
  });

  test("carries the request reason into the status for the dashboard", async () => {
    const fixture = watcherFixture();
    writeFileSync(
      join(fixture.dir, ".worker.restart-request.json"),
      JSON.stringify({
        id: "req-reason",
        pid: 4242,
        requestedAt: Date.now(),
        timeoutMs: 5_000,
        reason: "config change ([[teams]])",
      }),
    );
    await fixture.watcher.check();
    expect(readWorkerRestartStatus(fixture.dir)?.reason).toBe("config change ([[teams]])");
  });

  test("ignores and deletes a request for another worker pid", async () => {
    const fixture = watcherFixture();
    request(9999);

    await fixture.watcher.check();

    expect(fixture.shutdowns()).toBe(0);
    expect(fixture.handoff.isRestartPending()).toBe(false);
    expect(readWorkerRestartRequest(fixture.dir)).toBeNull();
  });

  test("a second request while one is pending is a no-op", async () => {
    const fixture = watcherFixture();
    request(4242);
    await fixture.watcher.check();
    fixture.handoff.requestRestart();

    writeFileSync(
      join(fixture.dir, ".worker.restart-request.json"),
      JSON.stringify({
        id: "req-2",
        pid: 4242,
        requestedAt: Date.now(),
        timeoutMs: 5_000,
      }),
    );
    await fixture.watcher.check();

    expect(fixture.shutdowns()).toBe(1);
    expect(readWorkerRestartRequest(fixture.dir)).toBeNull();
  });

  test("releases admissions and reports the timeout when jobs do not finish", async () => {
    const fixture = watcherFixture();
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    request(4242, 20);

    await fixture.watcher.check();

    expect(fixture.shutdowns()).toBe(0);
    expect(fixture.handoff.isRestartPending()).toBe(false);
    const status = readWorkerRestartStatus(fixture.dir);
    expect(status?.state).toBe("released");
    expect(status?.message).toBe("jobs did not finish");
    // The worker keeps accepting work after the timeout.
    await fixture.supervisor.schedule({
      id: "after-timeout",
      source: "test",
      repo: "backend",
      kind: "task",
      checkoutClass: "task_worktree",
      run: async () => true,
    });
    release();
    await job;
  });

  test("cancels an accepted wait and releases the hold when the config is reverted", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 5_000,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[[teams]]"])).toBe(true);

    const pending = fixture.watcher.check();
    // The watcher consumed the request (status waiting) and is holding admissions.
    expect(readWorkerRestartRequest(fixture.dir)).toBeNull();
    expect(readWorkerRestartStatus(fixture.dir)?.state).toBe("waiting");
    expect(await rejectsAdmission(fixture.supervisor)).toBe(true);

    expect(scheduler.cancelIfQueued()).toBe(true);
    await pending;

    expect(fixture.shutdowns()).toBe(0);
    expect(fixture.handoff.isRestartPending()).toBe(false);
    expect(readWorkerRestartStatus(fixture.dir)?.message).toBe("cancelled");
    // Admissions reopen while the running job is untouched.
    await fixture.supervisor.schedule({
      id: "after-cancel",
      source: "test",
      repo: "backend",
      kind: "task",
      checkoutClass: "task_worktree",
      run: async () => true,
    });
    release();
    await job;
  });

  test("a config restart that timed out restarts the worker once it becomes idle", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 20,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[defaults].tracker"])).toBe(true);

    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(0);
    expect(fixture.handoff.isRestartPending()).toBe(false);
    expect(readWorkerRestartStatus(fixture.dir)?.state).toBe("released");

    // Still busy on the next poll: the follow-up does not restart yet.
    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(0);

    release();
    await job;
    await fixture.watcher.check();

    expect(fixture.shutdowns()).toBe(1);
    expect(fixture.handoff.isRestartPending()).toBe(true);
    expect(readWorkerRestartStatus(fixture.dir)?.state).toBe("restarting");
  });

  test("a later config reload keeps an armed post-timeout follow-up instead of scheduling a duplicate", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 20,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[defaults].tracker"])).toBe(true);

    await fixture.watcher.check();
    const timedOut = readWorkerRestartStatus(fixture.dir);
    expect(timedOut).toMatchObject({ state: "released", retryAfterTimeout: true });

    expect(scheduler.schedule(["[defaults].tracker"])).toBe(false);
    expect(readWorkerRestartRequest(fixture.dir)).toBeNull();
    expect(readWorkerRestartStatus(fixture.dir)).toEqual(timedOut);

    release();
    await job;
    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(1);
    expect(fixture.handoff.isRestartPending()).toBe(true);
    expect(readWorkerRestartStatus(fixture.dir)?.state).toBe("restarting");
  });

  test("cancels a post-timeout config follow-up before the worker becomes idle", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 20,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[defaults].tracker"])).toBe(true);

    await fixture.watcher.check();
    expect(readWorkerRestartStatus(fixture.dir)?.state).toBe("released");
    expect(scheduler.cancelIfQueued()).toBe(true);

    release();
    await job;
    await fixture.watcher.check();

    expect(fixture.shutdowns()).toBe(0);
    expect(fixture.handoff.isRestartPending()).toBe(false);
    expect(readWorkerRestartStatus(fixture.dir)?.message).toBe("cancelled");
    expect(readWorkerRestartStatus(fixture.dir)?.retryAfterTimeout).toBeUndefined();
    // With the follow-up cancelled, a later config reload arms a fresh request.
    expect(scheduler.schedule(["[defaults].tracker"])).toBe(true);
    expect(readWorkerRestartRequest(fixture.dir)?.retryAfterTimeout).toBe(true);
  });

  test("schedules a new config restart while a cancelled request's waiting status is stale", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 5_000,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[defaults].tracker"])).toBe(true);
    const firstId = readWorkerRestartRequest(fixture.dir)?.id;

    const pending = fixture.watcher.check();
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: firstId,
      state: "waiting",
      retryAfterTimeout: true,
    });

    expect(scheduler.cancelIfQueued()).toBe(true);
    // The watcher has not polled yet, so its waiting status is still on disk
    // with the cancellation marker beside it.
    expect(readWorkerRestartStatus(fixture.dir)?.state).toBe("waiting");
    expect(scheduler.schedule(["[dashboard]"])).toBe(true);
    const second = readWorkerRestartRequest(fixture.dir);
    expect(second).not.toBeNull();
    expect(second!.id).not.toBe(firstId);

    release();
    await job;
    await pending;
    expect(fixture.shutdowns()).toBe(0);

    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(1);
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: second!.id,
      state: "restarting",
      reason: "config change ([dashboard])",
    });
  });

  test("a config edit during an accepted CLI --when-idle wait is queued and restarts after its timeout", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    writeFileSync(
      join(fixture.dir, ".worker.restart-request.json"),
      JSON.stringify({
        id: "cli-request",
        pid: 4242,
        requestedAt: Date.now(),
        timeoutMs: 20,
      }),
    );

    const cliWait = fixture.watcher.check();
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: "cli-request",
      state: "waiting",
    });
    expect(readWorkerRestartStatus(fixture.dir)?.retryAfterTimeout).toBeUndefined();

    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 5_000,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[dashboard]"])).toBe(true);
    const queued = readWorkerRestartRequest(fixture.dir);
    expect(queued).toMatchObject({
      pid: 4242,
      retryAfterTimeout: true,
      reason: "config change ([dashboard])",
    });
    expect(queued!.id).not.toBe("cli-request");

    await cliWait;
    expect(fixture.shutdowns()).toBe(0);
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: "cli-request",
      state: "released",
    });
    // The CLI wait timed out without restarting; the config request survived.
    expect(readWorkerRestartRequest(fixture.dir)).toEqual(queued);

    release();
    await job;
    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(1);
    expect(readWorkerRestartStatus(fixture.dir)?.id).toBe(queued!.id);
    expect(fixture.handoff.isRestartPending()).toBe(true);
  });

  test("a config edit upgrades a queued CLI request so the restart still happens after its timeout", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    writeFileSync(
      join(fixture.dir, ".worker.restart-request.json"),
      JSON.stringify({
        id: "cli-queued",
        pid: 4242,
        requestedAt: Date.now(),
        timeoutMs: 20,
      }),
    );

    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 5_000,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[defaults].tracker"])).toBe(true);
    expect(readWorkerRestartRequest(fixture.dir)).toMatchObject({
      id: "cli-queued",
      pid: 4242,
      retryAfterTimeout: true,
      reason: "config change ([defaults].tracker)",
    });

    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(0);
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: "cli-queued",
      state: "released",
      retryAfterTimeout: true,
    });

    release();
    await job;
    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(1);
    expect(fixture.handoff.isRestartPending()).toBe(true);
  });

  test("cancelling a config upgrade of a queued CLI request restores the CLI request", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    const original = {
      id: "cli-original",
      pid: 4242,
      requestedAt: Date.now(),
      timeoutMs: 20,
    };
    writeFileSync(join(fixture.dir, ".worker.restart-request.json"), JSON.stringify(original));

    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 5_000,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[defaults].tracker"])).toBe(true);
    expect(readWorkerRestartRequest(fixture.dir)?.retryAfterTimeout).toBe(true);
    expect(scheduler.cancelIfQueued()).toBe(true);
    expect(readWorkerRestartRequest(fixture.dir)).toEqual(original);

    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(0);
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: "cli-original",
      state: "released",
    });
    expect(readWorkerRestartStatus(fixture.dir)?.retryAfterTimeout).toBeUndefined();
    release();
    await job;
    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(0);
  });

  test("cancelling a config upgrade of an accepted CLI wait leaves the CLI wait running", async () => {
    const fixture = watcherFixture(4242, { intervalMs: 5 });
    const { gate, release } = gatedJob();
    const job = scheduleJob(fixture.supervisor, "slow", gate);
    await Promise.resolve();
    writeFileSync(
      join(fixture.dir, ".worker.restart-request.json"),
      JSON.stringify({
        id: "cli-accepted",
        pid: 4242,
        requestedAt: Date.now(),
        timeoutMs: 20,
      }),
    );

    const scheduler = createConfigRestartScheduler({
      workspaceDir: fixture.dir,
      pid: 4242,
      timeoutMs: 5_000,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(scheduler.schedule(["[dashboard]"])).toBe(true);

    const cliWait = fixture.watcher.check();
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: "cli-accepted",
      state: "waiting",
      retryAfterTimeout: true,
    });
    expect(scheduler.cancelIfQueued()).toBe(true);

    await cliWait;
    // The CLI's own timeout still releases normally instead of being aborted.
    expect(fixture.shutdowns()).toBe(0);
    expect(readWorkerRestartStatus(fixture.dir)).toMatchObject({
      id: "cli-accepted",
      state: "released",
    });
    expect(readWorkerRestartStatus(fixture.dir)?.message).toBe("jobs did not finish");
    expect(readWorkerRestartStatus(fixture.dir)?.retryAfterTimeout).toBeUndefined();

    release();
    await job;
    await fixture.watcher.check();
    expect(fixture.shutdowns()).toBe(0);
    expect(fixture.handoff.isRestartPending()).toBe(false);
  });
});

describe("worker restart command", () => {
  function workspace(): string {
    const dir = tempDir();
    writeFileSync(join(dir, "workspace.toml"), "[defaults]\n");
    return dir;
  }

  test("parses --when-idle, --timeout, --json, and --workspace", () => {
    const parsed = parseWorkerRestartArgs([
      "--when-idle",
      "--timeout",
      "30",
      "--json",
      "--workspace",
      "/tmp/ws/workspace.toml",
    ]);
    expect(parsed).toEqual({
      ok: true,
      help: false,
      args: {
        whenIdle: true,
        timeoutSeconds: 30,
        json: true,
        workspacePath: "/tmp/ws/workspace.toml",
      },
    });
  });

  test("requires --when-idle and validates --timeout", () => {
    expect(parseWorkerRestartArgs([])).toMatchObject({
      ok: false,
      error: expect.stringContaining("--when-idle"),
    });
    expect(parseWorkerRestartArgs(["--when-idle", "--timeout", "soon"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("whole number"),
    });
    // A huge digit string becomes Infinity; it must not create an endless wait.
    expect(parseWorkerRestartArgs(["--when-idle", "--timeout", "9".repeat(400)])).toMatchObject({
      ok: false,
      error: expect.stringContaining("whole number"),
    });
    expect(parseWorkerRestartArgs(["--when-idle", "--timeout", "86401"])).toMatchObject({
      ok: false,
    });
    expect(parseWorkerRestartArgs(["--when-idle", "--timeout", "86400"])).toMatchObject({
      ok: true,
      args: { timeoutSeconds: 86_400 },
    });
    expect(parseWorkerRestartArgs(["--when-idle", "--nope"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("Unknown option"),
    });
  });

  test("refuses when no worker is running and never writes a request", async () => {
    const dir = workspace();
    let wrote = false;
    let stderr = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle"], {
      workspaceDir: dir,
      readLock: () => null,
      writeRequest: () => {
        wrote = true;
        return true;
      },
      error: (line) => {
        stderr += `${line}\n`;
      },
    });
    expect(exitCode).toBe(1);
    expect(wrote).toBe(false);
    expect(stderr).toContain("No worker is running");
  });

  test("refuses a stale lock", async () => {
    const dir = workspace();
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => ({ running: false, pid: 7 }),
      write: () => undefined,
      error: () => undefined,
    });
    expect(exitCode).toBe(1);
  });

  test("reports a clear error when the worker is in another PID namespace", async () => {
    const dir = workspace();
    let stderr = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle"], {
      workspaceDir: dir,
      readLock: () => ({ running: "unknown", pid: 7 }),
      error: (line) => {
        stderr += `${line}\n`;
      },
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("another PID namespace");
  });

  test("a pending request is a no-op that reports the waiting counts", async () => {
    const dir = workspace();
    let wrote = false;
    const status: WorkerRestartStatus = {
      id: "pending",
      pid: 42,
      state: "waiting",
      requestedAt: 1_000,
      updatedAt: 2_000,
      running: 2,
      queued: 1,
      timeoutAt: 61_000,
    };
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () => status,
      writeRequest: () => {
        wrote = true;
        return true;
      },
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(0);
    expect(wrote).toBe(false);
    const report = JSON.parse(out) as { result: string; running: number };
    expect(report.result).toBe("already_pending");
    expect(report.running).toBe(2);
  });

  test("treats an unexpired request as pending before the worker writes status", async () => {
    const dir = workspace();
    const requestedAt = Date.now();
    writeFileSync(
      join(dir, ".worker.restart-request.json"),
      JSON.stringify({ id: "first", pid: 42, requestedAt, timeoutMs: 5_000 }),
    );
    let wrote = false;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () => null,
      writeRequest: () => {
        wrote = true;
        return true;
      },
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(0);
    expect(wrote).toBe(false);
    const report = JSON.parse(out) as {
      result: string;
      previousPid: number;
      requestedAt: number;
    };
    expect(report.result).toBe("already_pending");
    expect(report.previousPid).toBe(42);
    expect(report.requestedAt).toBe(requestedAt);
  });

  test("fails promptly when the worker never acknowledges the request", async () => {
    const dir = workspace();
    let clock = 1_000_000;
    const now = (): number => {
      const value = clock;
      clock += 1_000;
      return value;
    };
    let statusReads = 0;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () => {
        statusReads++;
        return null;
      },
      writeRequest: () => true,
      clearRequest: () => undefined,
      now,
      sleep: async () => undefined,
      ackTimeoutMs: 5_000,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(1);
    const report = JSON.parse(out) as { result: string; code?: string };
    expect(report.result).toBe("error");
    expect(report.code).toBe("no_response");
    // The short acknowledgement deadline applies, not the 1h job-idle timeout.
    expect(statusReads).toBeLessThanOrEqual(10);
  });

  test("stops waiting when the worker's lock disappears after acknowledging", async () => {
    const dir = workspace();
    let writtenId: string | undefined;
    let statusReads = 0;
    const locks: Array<LockStatus | null> = [lock(42), lock(42), null];
    let lockReads = 0;
    let clock = 1_000_000;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => locks[Math.min(lockReads++, locks.length - 1)] ?? null,
      readStatus: () => {
        statusReads++;
        return writtenId === undefined
          ? null
          : {
              id: writtenId,
              pid: 42,
              state: "waiting",
              requestedAt: 1_000,
              updatedAt: 2_000,
              running: 1,
              queued: 0,
              timeoutAt: 3_000,
            };
      },
      writeRequest: (_dir, request) => {
        writtenId = request.id;
        return true;
      },
      clearRequest: () => undefined,
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
      },
      // Only the vanished lock may end the wait: the acknowledgement deadline
      // is an hour away, as is the job-idle timeout.
      ackTimeoutMs: 3_600_000,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(1);
    expect(statusReads).toBeLessThan(5);
    const report = JSON.parse(out) as { result: string; code?: string; error?: string };
    expect(report.result).toBe("error");
    expect(report.code).toBe("worker_gone");
    expect(report.error).toContain("stopped before it restarted");
  });

  test("treats a replacement already holding the lock as restarted", async () => {
    const dir = workspace();
    let writtenId: string | undefined;
    const locks: Array<LockStatus | null> = [lock(42), lock(42), lock(43)];
    let lockReads = 0;
    let clock = 1_000_000;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => locks[Math.min(lockReads++, locks.length - 1)] ?? lock(42),
      readStatus: () =>
        writtenId === undefined
          ? null
          : {
              id: writtenId,
              pid: 42,
              state: "waiting",
              requestedAt: 1_000,
              updatedAt: 2_000,
              running: 1,
              queued: 0,
              timeoutAt: 3_000,
            },
      writeRequest: (_dir, request) => {
        writtenId = request.id;
        return true;
      },
      clearRequest: () => undefined,
      clearStatus: () => undefined,
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
      },
      ackTimeoutMs: 3_600_000,
      successorTimeoutMs: 3_600_000,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(0);
    const report = JSON.parse(out) as { result: string; previousPid: number; pid: number };
    expect(report.result).toBe("restarted");
    expect(report.previousPid).toBe(42);
    expect(report.pid).toBe(43);
  });

  test("replaces an abandoned request instead of reporting it as pending", async () => {
    const dir = workspace();
    writeFileSync(
      join(dir, ".worker.restart-request.json"),
      JSON.stringify({
        id: "abandoned",
        pid: 42,
        requestedAt: Date.now() - 60_000,
        timeoutMs: 3_600_000,
      }),
    );
    let wrote = false;
    let clock = Date.now();
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--timeout", "3600", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () => null,
      writeRequest: () => {
        wrote = true;
        return true;
      },
      clearRequest: () => undefined,
      now: () => clock,
      sleep: async () => {
        clock += 10_000;
      },
      write: (text) => {
        out += text;
      },
    });
    expect(wrote).toBe(true);
    expect(exitCode).toBe(1);
    const report = JSON.parse(out) as { result: string; code?: string };
    expect(report.result).not.toBe("already_pending");
    // The command ran the request instead: the worker simply never answered.
    expect(report.code).toBe("no_response");
  });

  test("waits for the worker status and reports the replacement pid", async () => {
    const dir = workspace();
    const written: { id?: string; timeoutMs?: number } = {};
    let statusReads = 0;
    let restarting = false;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--timeout", "5", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(restarting ? 43 : 42),
      readStatus: () => {
        statusReads++;
        const id = written.id;
        if (id === undefined) return null;
        const state = statusReads < 3 ? "waiting" : "restarting";
        if (state === "restarting") restarting = true;
        return {
          id,
          pid: 42,
          state,
          requestedAt: 1_000,
          updatedAt: 1_000,
          running: state === "waiting" ? 2 : 0,
          queued: 0,
          timeoutAt: 6_000,
        } as WorkerRestartStatus;
      },
      writeRequest: (_dir, request) => {
        written.id = request.id;
        written.timeoutMs = request.timeoutMs;
        return true;
      },
      clearRequest: () => undefined,
      clearStatus: () => undefined,
      sleep: async () => undefined,
      write: (text) => {
        out += text;
      },
    });

    expect(exitCode).toBe(0);
    expect(written.timeoutMs).toBe(5_000);
    const report = JSON.parse(out) as { result: string; previousPid: number; pid: number };
    expect(report.result).toBe("restarted");
    expect(report.previousPid).toBe(42);
    expect(report.pid).toBe(43);
  });

  test("reports a replacement that has not come back as starting and exits 3", async () => {
    const dir = workspace();
    let writtenId: string | undefined;
    let clearedStatus = false;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--timeout", "5", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () =>
        writtenId === undefined
          ? null
          : {
              id: writtenId,
              pid: 42,
              state: "restarting",
              requestedAt: 1_000,
              updatedAt: 2_000,
              running: 0,
              queued: 0,
              timeoutAt: 3_000,
            },
      writeRequest: (_dir, request) => {
        writtenId = request.id;
        return true;
      },
      clearRequest: () => undefined,
      clearStatus: () => {
        clearedStatus = true;
      },
      sleep: async () => undefined,
      successorTimeoutMs: 0,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(3);
    // The status stays on disk so `worker status` can report the handover.
    expect(clearedStatus).toBe(false);
    const report = JSON.parse(out) as {
      result: string;
      previousPid: number;
      requestedAt?: number;
      timeoutSeconds: number;
    };
    expect(report.result).toBe("starting");
    expect(report.previousPid).toBe(42);
    expect(typeof report.requestedAt).toBe("number");
    // The successor wait, not the job-idle timeout, is what timed out.
    expect(report.timeoutSeconds).toBe(0);
  });

  test("prints the still-starting hint in text mode", async () => {
    const dir = workspace();
    let writtenId: string | undefined;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--timeout", "5"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () =>
        writtenId === undefined
          ? null
          : {
              id: writtenId,
              pid: 42,
              state: "restarting",
              requestedAt: 1_000,
              updatedAt: 2_000,
              running: 0,
              queued: 0,
              timeoutAt: 3_000,
            },
      writeRequest: (_dir, request) => {
        writtenId = request.id;
        return true;
      },
      clearRequest: () => undefined,
      clearStatus: () => undefined,
      sleep: async () => undefined,
      successorTimeoutMs: 0,
      log: (line) => {
        out += `${line}\n`;
      },
      error: (line) => {
        out += `${line}\n`;
      },
    });
    expect(exitCode).toBe(3);
    expect(out).toContain("a worker had not come back within 0s");
    expect(out).toContain("devintern worker status");
  });

  test("reports not_writable when the workspace rejects the request", async () => {
    const dir = workspace();
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () => null,
      writeRequest: () => false,
      clearRequest: () => undefined,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(1);
    const report = JSON.parse(out) as { result: string; code?: string; error?: string };
    expect(report.result).toBe("error");
    expect(report.code).toBe("not_writable");
    expect(report.error).toContain(".worker.restart-request.json");
  });

  test("refuses a workspace config path that is a directory", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "workspace.toml"));
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(1);
    const report = JSON.parse(out) as { result: string; code?: string; error?: string };
    expect(report.result).toBe("error");
    expect(report.code).toBe("no_workspace");
    expect(report.error).toContain("is a directory");
  });

  test("refuses when the workspace config is missing", async () => {
    const dir = tempDir();
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(1);
    const report = JSON.parse(out) as { result: string; code?: string; error?: string };
    expect(report.result).toBe("error");
    expect(report.code).toBe("no_workspace");
    expect(report.error).toContain("No workspace.toml");
  });

  test("prints invalid arguments as a JSON document", async () => {
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--json"], {
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(1);
    const report = JSON.parse(out) as {
      schema: string;
      version: number;
      result: string;
      code?: string;
      error?: string;
    };
    expect(report.schema).toBe(WORKER_RESTART_JSON_SCHEMA);
    expect(report.version).toBe(WORKER_RESTART_JSON_VERSION);
    expect(report.result).toBe("error");
    expect(report.code).toBe("invalid_arguments");
    expect(report.error).toContain("--when-idle");
  });

  test("maps each result to its documented exit code", () => {
    const base = {
      schema: WORKER_RESTART_JSON_SCHEMA,
      version: WORKER_RESTART_JSON_VERSION,
      workspaceDir: "/tmp/ws",
    } as const;
    const cases = [
      ["restarted", 0],
      ["already_pending", 0],
      ["starting", 3],
      ["released", 1],
      ["error", 1],
    ] as const;
    for (const [result, expected] of cases) {
      expect(workerRestartExitCode({ ...base, result }), result).toBe(expected);
    }
  });

  test("reports a released hold as a non-zero result", async () => {
    const dir = workspace();
    let writtenId: string | undefined;
    let out = "";
    const exitCode = await runWorkerRestartCommand(["--when-idle", "--json"], {
      workspaceDir: dir,
      readLock: () => lock(42),
      readStatus: () =>
        writtenId === undefined
          ? null
          : {
              id: writtenId,
              pid: 42,
              state: "released",
              requestedAt: 1_000,
              updatedAt: 2_000,
              running: 3,
              queued: 0,
              timeoutAt: 3_000,
              message: "still busy after 60s",
            },
      writeRequest: (_dir, request) => {
        writtenId = request.id;
        return true;
      },
      clearRequest: () => undefined,
      sleep: async () => undefined,
      write: (text) => {
        out += text;
      },
    });
    expect(exitCode).toBe(1);
    const report = JSON.parse(out) as { result: string; running: number };
    expect(report.result).toBe("released");
    expect(report.running).toBe(3);
  });
});
