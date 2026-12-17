import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTaskSupervisor, JobNotStartedError } from "../src/lib/worker/supervisor";
import type { TaskSupervisor } from "../src/lib/worker/supervisor";
import { WORKER_READY_FILE_ENV_VAR } from "../src/lib/worker/handover";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import { toRoutableTask } from "../src/lib/workspace/router";
import type { RoutingSkipStore } from "../src/lib/workspace/state";
import {
  createIdleWorkerAutoUpdater,
  runningUnderServiceManager,
  spawnWorkerSuccessor,
  WORKER_AUTO_UPDATE_TICK_MS,
} from "../src/lib/workspace/worker-auto-update";
import type { IdleAutoUpdaterOptions } from "../src/lib/workspace/worker-auto-update";
import { createFleetTaskExecutor } from "../src/lib/workspace/fleet-executor";
import type { RepoManagerLike } from "../src/lib/workspace/fleet-executor";

type SpawnFn = typeof import("node:child_process").spawn;

const GLOBAL_ARGV = [
  "bun",
  "/usr/local/lib/node_modules/@getdevintern/code/dist/index.js",
  "worker",
];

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
  const dir = mkdtempSync(join(tmpdir(), "worker-auto-update-"));
  tempDirs.push(dir);
  return dir;
}

function stubFetch(version: string | Error): typeof fetch {
  return (async () => {
    if (version instanceof Error) throw version;
    return new Response(JSON.stringify({ version }), { status: 200 });
  }) as unknown as typeof fetch;
}

function configWith(workerOverrides: Record<string, unknown> = {}): WorkspaceConfig {
  const lines: string[] = [
    '[defaults]\ntracker = "markdown"\ntask_query = "status=todo"',
    '[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"',
    '[[routing.rules]]\nrepo = "backend"\nlabels = ["backend"]',
  ];
  if (Object.keys(workerOverrides).length > 0) {
    lines.push(
      `[worker]\n${Object.entries(workerOverrides)
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
        .join("\n")}`,
    );
  }
  return parseWorkspaceConfig(lines.join("\n\n"));
}

function optionsWith(
  overrides: Partial<IdleAutoUpdaterOptions> & { config: WorkspaceConfig },
): IdleAutoUpdaterOptions {
  return {
    supervisor: createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 }),
    cliVersion: "2.10.0",
    requestShutdown: () => undefined,
    argv: GLOBAL_ARGV,
    env: {},
    isDue: () => true,
    runCheck: async () => "skipped",
    underServiceManager: () => true,
    log: () => undefined,
    warn: () => undefined,
    ...overrides,
  };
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

describe("createIdleWorkerAutoUpdater", () => {
  test("skips silently when a check is not due", async () => {
    let checks = 0;
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        isDue: () => false,
        runCheck: async () => {
          checks++;
          return "skipped";
        },
      }),
    );
    await updater.tick();
    await updater.tick();
    expect(checks).toBe(0);
    expect(updater.isRestartPending()).toBe(false);
    expect(await updater.finalExitCode()).toBeUndefined();
  });

  test("skips when [worker] auto_update is false, and resumes when re-enabled", async () => {
    const config = configWith({ auto_update: false });
    let checks = 0;
    const logs: string[] = [];
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config,
        runCheck: async () => {
          checks++;
          return "skipped";
        },
        log: (message) => logs.push(message),
      }),
    );
    await updater.tick();
    await updater.tick();
    expect(checks).toBe(0);
    expect(logs.filter((line) => line.includes("auto_update = false")).length).toBe(1);

    config.worker.autoUpdate = true;
    await updater.tick();
    expect(checks).toBe(1);
  });

  test("skips when DEVINTERN_NO_UPDATE is set", async () => {
    let checks = 0;
    const logs: string[] = [];
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        env: { DEVINTERN_NO_UPDATE: "1" },
        runCheck: async () => {
          checks++;
          return "skipped";
        },
        log: (message) => logs.push(message),
      }),
    );
    await updater.tick();
    expect(checks).toBe(0);
    expect(logs.filter((line) => line.includes("DEVINTERN_NO_UPDATE")).length).toBe(1);
  });

  test("skips non-global installs", async () => {
    let checks = 0;
    const logs: string[] = [];
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        argv: ["bun", "/repo/packages/code/src/index.ts", "worker"],
        runCheck: async () => {
          checks++;
          return "skipped";
        },
        log: (message) => logs.push(message),
      }),
    );
    await updater.tick();
    expect(checks).toBe(0);
    expect(logs.filter((line) => line.includes("not a global npm/bun install")).length).toBe(1);
  });

  test("skips dev versions without a check", async () => {
    let checks = 0;
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        cliVersion: "0.0.0",
        runCheck: async () => {
          checks++;
          return "skipped";
        },
      }),
    );
    await updater.tick();
    expect(checks).toBe(0);
  });

  test("defers the due check while agent jobs are in flight, then runs it once idle", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    let checks = 0;
    const logs: string[] = [];
    let clock = 1_000;
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        supervisor,
        now: () => clock,
        runCheck: async () => {
          checks++;
          return "skipped";
        },
        log: (message) => logs.push(message),
      }),
    );

    let release!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled gate for the busy job.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // oxlint-disable-next-line promise/prefer-await-to-then -- the job rejects only if the test tears down early.
    const job = scheduleJob(supervisor, "job", gate).catch(() => undefined);
    await Promise.resolve();
    expect(supervisor.inFlightCount()).toBe(1);

    await updater.tick();
    // An immediate second tick stays inside the rate-limit window.
    await updater.tick();
    expect(checks).toBe(0);
    expect(logs.filter((line) => line.includes("waiting for idle")).length).toBe(1);

    // An hour later the notice may repeat, but still no check.
    clock += 60 * 60 * 1000;
    await updater.tick();
    expect(checks).toBe(0);
    expect(logs.filter((line) => line.includes("waiting for idle")).length).toBe(2);

    release();
    await job;
    await updater.tick();
    expect(checks).toBe(1);
  });

  test("holds admissions during the attempt and resumes after a skip", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        supervisor,
        runCheck: async () => {
          // While the check runs, no new work may start.
          let rejected = false;
          try {
            await supervisor.schedule({
              id: "late",
              source: "test",
              repo: "backend",
              kind: "task",
              checkoutClass: "task_worktree",
              run: async () => true,
            });
          } catch (error) {
            rejected = error instanceof JobNotStartedError;
          }
          expect(rejected).toBe(true);
          return "skipped";
        },
      }),
    );

    await updater.tick();

    // The hold is released after a skip: work is admitted again.
    const result = await supervisor.schedule({
      id: "after",
      source: "test",
      repo: "backend",
      kind: "task",
      checkoutClass: "task_worktree",
      run: async () => "ran",
    });
    expect(result).toBe("ran");
  });

  test("a held-off task is deferred during the check and re-offered to completion after the skip", async () => {
    // Production-path integration: the real supervisor + updater hold, the
    // real fleet task executor's JobNotStartedError → "deferred" mapping,
    // and the poll-cycle re-offer that runs the task once the hold lifts.
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    const root = tempDir();
    const config = configWith();
    const runs: string[] = [];
    const executor = createFleetTaskExecutor({
      config,
      workspaceDir: root,
      skips: { record() {} } as unknown as RoutingSkipStore,
      repoManager: {
        async ensureBareClone() {
          return root;
        },
        async fetch() {},
        async ensureBaseWorktree() {
          return root;
        },
        async createTaskWorktree(_repo: unknown, taskKey: string) {
          return join(root, "worktrees", taskKey.toLowerCase());
        },
        async removeTaskWorktree() {},
        async sweepStaleWorktrees() {
          return [];
        },
      } as unknown as RepoManagerLike,
      supervisor,
      runTask: async (taskKey) => {
        runs.push(taskKey);
        return true;
      },
    });
    let releaseCheck!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- controlled gate for the update window.
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config,
        supervisor,
        runCheck: async () => {
          await checkGate;
          return "skipped";
        },
      }),
    );

    // The daily check holds admissions; the task poll's offer during the
    // update window comes back deferred — rejected, but never failed.
    const tick = updater.tick();
    const routable = toRoutableTask({ key: "PROJ-7", components: [], labels: ["backend"] });
    expect(await executor("PROJ-7", routable)).toBe("deferred");
    expect(runs).toEqual([]);

    // The skip releases the hold; the next poll re-offers the same task
    // and it completes.
    releaseCheck();
    await tick;
    expect(await executor("PROJ-7", routable)).toBe(true);
    expect(runs).toEqual(["PROJ-7"]);
  });

  test("a mid-check opt-out flips the install into a skip", async () => {
    const config = configWith();
    const cachePath = join(tempDir(), "update-check.json");
    let installs = 0;
    const logs: string[] = [];
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config,
        cachePath,
        checkIntervalMs: 60_000,
        runCheck: undefined,
        now: () => 1_000,
        fetchFn: stubFetch("9.9.9"),
        installFn: async () => {
          installs++;
          return true;
        },
        log: (message) => logs.push(message),
      }),
    );

    // Simulate the opt-out landing while the check is in flight (between the
    // registry fetch and the install).
    const tick = updater.tick();
    config.worker.autoUpdate = false;
    await tick;

    expect(installs).toBe(0);
    expect(updater.isRestartPending()).toBe(false);
    expect(logs.some((line) => line.includes("disabled while the check ran"))).toBe(true);
  });

  test("installs a fetched update through the default check and requests handover", async () => {
    const config = configWith();
    const cachePath = join(tempDir(), "update-check.json");
    const installed: Array<{ manager: string; version: string }> = [];
    let shutdowns = 0;
    const logs: string[] = [];
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config,
        cachePath,
        checkIntervalMs: 60_000,
        runCheck: undefined,
        now: () => 1_000,
        fetchFn: stubFetch("9.9.9"),
        installFn: async ({ packageManager, version }) => {
          installed.push({ manager: packageManager, version });
          return true;
        },
        requestShutdown: () => {
          shutdowns++;
        },
        log: (message) => logs.push(message),
      }),
    );

    await updater.tick();

    expect(installed).toEqual([{ manager: "npm", version: "9.9.9" }]);
    expect(shutdowns).toBe(1);
    expect(updater.isRestartPending()).toBe(true);
    expect(logs.some((line) => line.includes("checking npm"))).toBe(true);
  });

  test("a successful install keeps the hold so no work starts before the handover", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        supervisor,
        runCheck: async () => "updated",
      }),
    );
    await updater.tick();
    expect(updater.isRestartPending()).toBe(true);

    let rejected = false;
    try {
      await supervisor.schedule({
        id: "during-restart",
        source: "test",
        repo: "backend",
        kind: "task",
        checkoutClass: "task_worktree",
        run: async () => true,
      });
    } catch (error) {
      rejected = error instanceof JobNotStartedError;
    }
    expect(rejected).toBe(true);
  });

  test("a failed install backs off for the daily check interval", async () => {
    const config = configWith();
    const cachePath = join(tempDir(), "update-check.json");
    let fetches = 0;
    let installs = 0;
    let clock = 1_000;
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config,
        cachePath,
        checkIntervalMs: 60_000,
        runCheck: undefined,
        isDue: undefined,
        now: () => clock,
        fetchFn: (() => {
          fetches++;
          return Promise.resolve(
            new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 }),
          );
        }) as unknown as typeof fetch,
        installFn: async () => {
          installs++;
          return false;
        },
      }),
    );

    await updater.tick();
    expect(fetches).toBe(1);
    expect(installs).toBe(1);

    // Within the interval: no retries despite the cached newer version.
    clock += 30_000;
    await updater.tick();
    await updater.tick();
    expect(fetches).toBe(1);

    // After the interval: one retry.
    clock += 31_000;
    await updater.tick();
    expect(fetches).toBe(2);
    expect(installs).toBe(2);
  });

  test("a cached newer version from a previous busy window installs on the first idle tick", async () => {
    const config = configWith();
    const cachePath = join(tempDir(), "update-check.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        "@getdevintern/code": { checkedAt: 1_000, latestVersion: "9.9.9" },
      }),
    );
    let installs = 0;
    let shutdowns = 0;
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config,
        cachePath,
        checkIntervalMs: 60_000,
        runCheck: undefined,
        now: () => 31_000,
        fetchFn: stubFetch(new Error("must not fetch while the cache holds a newer version")),
        installFn: async () => {
          installs++;
          return true;
        },
        requestShutdown: () => {
          shutdowns++;
        },
      }),
    );

    await updater.tick();
    expect(installs).toBe(1);
    expect(shutdowns).toBe(1);
  });

  test("finalExitCode asks the service manager to restart with a non-zero status", async () => {
    const logs: string[] = [];
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        runCheck: async () => "updated",
        underServiceManager: () => true,
        log: (line) => logs.push(line),
      }),
    );
    expect(await updater.finalExitCode()).toBeUndefined();
    await updater.tick();
    expect(await updater.finalExitCode()).toBe(1);
    // The shared handoff keeps the auto-update path's [update] log prefix.
    expect(
      logs.some((line) => line.includes("[update] exiting with a restart-requested status")),
    ).toBe(true);
    expect(logs.some((line) => line.includes("[restart]"))).toBe(false);
  });

  test("finalExitCode spawns a successor when no service manager is involved", async () => {
    let spawned = 0;
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        runCheck: async () => "updated",
        underServiceManager: () => false,
        spawnSuccessor: () => {
          spawned++;
          return true;
        },
      }),
    );
    await updater.tick();
    expect(await updater.finalExitCode()).toBe(0);
    expect(spawned).toBe(1);
  });

  test("finalExitCode falls back to the restart-requested status when the spawn fails", async () => {
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        runCheck: async () => "updated",
        underServiceManager: () => false,
        spawnSuccessor: async () => false,
      }),
    );
    await updater.tick();
    expect(await updater.finalExitCode()).toBe(1);
  });

  test("the second update cycle of a handover chain hands over again instead of exiting non-zero", async () => {
    // Cycle 1: a plain-terminal worker installs an update and spawns its
    // successor; the real spawnWorkerSuccessor tags it DEVINTERN_HANDOVER=1.
    let successorEnv: NodeJS.ProcessEnv | undefined;
    const handedOver = await spawnWorkerSuccessor({
      execPath: "/runtime/bun",
      argv: GLOBAL_ARGV,
      env: {},
      spawnFn: ((_path: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        successorEnv = opts.env;
        writeFileSync(opts.env?.[WORKER_READY_FILE_ENV_VAR] ?? "", "4242");
        return {
          pid: 4242,
          unref: () => undefined,
          once: () => undefined,
        } as unknown as ChildProcess;
      }) as unknown as SpawnFn,
      signalFn: (() => true) as typeof process.kill,
    });
    expect(handedOver).toBe(true);
    expect(successorEnv?.DEVINTERN_HANDOVER).toBe("1");

    // Cycle 2: once the parent exited, macOS reparented the detached
    // successor to launchd (ppid 1). Without the tag the ppid heuristic
    // would read that as service-manager supervision and exit 1 for a
    // restart that never comes, leaving the daemon down. With it, the
    // worker must take the self-spawn path again.
    let successorsSpawned = 0;
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        env: successorEnv,
        runCheck: async () => "updated",
        underServiceManager: () => runningUnderServiceManager(successorEnv ?? {}, "darwin", 1),
        spawnSuccessor: () => {
          successorsSpawned++;
          return true;
        },
      }),
    );
    await updater.tick();
    expect(updater.isRestartPending()).toBe(true);
    expect(await updater.finalExitCode()).toBe(0);
    expect(successorsSpawned).toBe(1);
  });

  test("a queued-but-unstarted job counts as busy for a custom supervisor", async () => {
    let checks = 0;
    let held = false;
    const supervisor: TaskSupervisor = {
      schedule: () => Promise.reject(new JobNotStartedError()),
      updateLimits: () => undefined,
      stats: () => ({ running: 0, queued: 2, maxConcurrency: 2, available: 2 }),
      drain: async () => undefined,
      holdAdmissions: () => {
        held = true;
      },
      resume: () => undefined,
      isDraining: () => false,
      admissionsBlocked: () => false,
      inFlightCount: () => 0,
      queuedCount: () => 2,
    };
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        supervisor,
        runCheck: async () => {
          checks++;
          return "skipped";
        },
      }),
    );

    await updater.tick();
    expect(checks).toBe(0);
    expect(held).toBe(false);
  });

  test("start/stop are idempotent and the tick timer never blocks exit", () => {
    const updater = createIdleWorkerAutoUpdater(optionsWith({ config: configWith() }));
    updater.start();
    updater.start();
    updater.stop();
    updater.stop();
    updater.start();
    updater.stop();
    expect(WORKER_AUTO_UPDATE_TICK_MS).toBeGreaterThan(0);
    expect(updater.isRestartPending()).toBe(false);
  });

  test("a thrown check failure never takes the tick down and releases the hold", async () => {
    const supervisor = createTaskSupervisor({ maxConcurrency: 2, maxConcurrencyPerRepo: 2 });
    const warns: string[] = [];
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        supervisor,
        runCheck: async () => {
          throw new Error("registry exploded");
        },
        warn: (message) => warns.push(message),
      }),
    );
    await updater.tick();
    expect(warns.some((line) => line.includes("registry exploded"))).toBe(true);
    const result = await supervisor.schedule({
      id: "after-failure",
      source: "test",
      repo: "backend",
      kind: "task",
      checkoutClass: "task_worktree",
      run: async () => "ran",
    });
    expect(result).toBe("ran");
  });
});

describe("runningUnderServiceManager", () => {
  test("detects systemd and generated-service markers", () => {
    expect(runningUnderServiceManager({})).toBe(false);
    expect(runningUnderServiceManager({ INVOCATION_ID: "abc" })).toBe(true);
    expect(runningUnderServiceManager({ SYSTEMD_EXEC_PID: "1234" })).toBe(true);
    expect(runningUnderServiceManager({ DEVINTERN_SERVICE: "1" })).toBe(true);
  });

  test("detects a launchd parent on darwin", () => {
    expect(runningUnderServiceManager({}, "darwin", 1)).toBe(true);
    expect(runningUnderServiceManager({}, "darwin", 4298)).toBe(false);
    expect(runningUnderServiceManager({}, "linux", 1)).toBe(false);
  });

  test("a handover successor is never manager-supervised, even when reparented to pid 1", () => {
    // A detached successor is reparented to launchd (pid 1) on macOS once its
    // parent exits; the handover tag must suppress the ppid heuristic so the
    // successor self-spawns instead of exiting for a restart that never comes.
    expect(runningUnderServiceManager({ DEVINTERN_HANDOVER: "1" }, "darwin", 1)).toBe(false);
    expect(runningUnderServiceManager({ DEVINTERN_HANDOVER: "1" }, "darwin", 4298)).toBe(false);
    // Explicit manager markers stay authoritative for tagged processes too.
    expect(
      runningUnderServiceManager({ DEVINTERN_HANDOVER: "1", DEVINTERN_SERVICE: "1" }, "darwin", 1),
    ).toBe(true);
    expect(
      runningUnderServiceManager({ DEVINTERN_HANDOVER: "1", INVOCATION_ID: "abc" }, "darwin", 1),
    ).toBe(true);
  });
});

describe("spawnWorkerSuccessor", () => {
  const originalLog = console.log;
  const originalWarn = console.warn;

  beforeEach(() => {
    console.log = () => undefined;
    console.warn = () => undefined;
  });

  afterEach(() => {
    console.log = originalLog;
    console.warn = originalWarn;
  });

  test("waits for a real replacement process to acknowledge readiness", async () => {
    const script = join(tempDir(), "replacement.ts");
    const handoverModule = join(import.meta.dir, "../src/lib/worker/handover.ts");
    writeFileSync(
      script,
      `import { acknowledgeWorkerHandover } from ${JSON.stringify(handoverModule)};\n` +
        "acknowledgeWorkerHandover();\nsetInterval(() => undefined, 1000);\n",
    );
    let child: ChildProcess | undefined;
    try {
      const ok = await spawnWorkerSuccessor({
        execPath: process.execPath,
        argv: [process.execPath, script],
        verifyTimeoutMs: 5_000,
        spawnFn: ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
          child = spawn(command, args, options);
          return child;
        }) as typeof spawn,
      });
      expect(ok).toBe(true);
    } finally {
      child?.kill("SIGTERM");
    }
  });

  test("rejects a replacement process that exits during startup", async () => {
    const script = join(tempDir(), "broken-replacement.ts");
    writeFileSync(script, "process.exit(3);\n");
    const ok = await spawnWorkerSuccessor({
      execPath: process.execPath,
      argv: [process.execPath, script],
      verifyTimeoutMs: 5_000,
    });
    expect(ok).toBe(false);
  });

  interface FakeChild {
    pid: number;
    unref: () => undefined;
    once: (event: string, handler: (error?: Error) => void) => void;
  }

  /**
   * Build a spawnFn returning a fake child whose listeners are registered
   * synchronously; `emit` then fires one of them from a microtask.
   */
  const fakeChildSpawn =
    (emit: (fire: (event: string, error?: Error) => void) => void, ready = false) =>
    (
      path: string,
      args: string[],
      opts: { detached: boolean; env?: NodeJS.ProcessEnv },
    ): ChildProcess => {
      void path;
      void args;
      const handlers = new Map<string, (error?: Error) => void>();
      const child: FakeChild = {
        pid: 4321,
        unref: () => undefined,
        once: (event, handler) => {
          handlers.set(event, handler);
        },
      };
      queueMicrotask(() => {
        if (ready) writeFileSync(opts.env?.[WORKER_READY_FILE_ENV_VAR] ?? "", "4321");
        emit((event, error) => {
          const handler = handlers.get(event);
          if (event === "spawn") handler?.();
          else handler?.(error);
        });
      });
      return child as unknown as ChildProcess;
    };

  test("spawns the runtime with the original script args, detached and unref'd", async () => {
    const spawned: Array<{ execPath: string; args: string[]; detached: boolean }> = [];
    const ok = await spawnWorkerSuccessor({
      execPath: "/runtime/bun",
      argv: ["bun", "/global/dist/index.js", "worker", "--workspace", "/tmp/ws/workspace.toml"],
      env: {},
      spawnFn: ((path: string, args: string[], opts: { detached: boolean }) => {
        spawned.push({ execPath: path, args, detached: opts.detached });
        return fakeChildSpawn(() => undefined, true)(path, args, opts);
      }) as unknown as SpawnFn,
      signalFn: (() => true) as typeof process.kill,
    });
    expect(ok).toBe(true);
    expect(spawned).toEqual([
      {
        execPath: "/runtime/bun",
        args: ["/global/dist/index.js", "worker", "--workspace", "/tmp/ws/workspace.toml"],
        detached: true,
      },
    ]);
  });

  test("tags the successor env with DEVINTERN_HANDOVER=1, preserving the parent env", async () => {
    let childEnv: NodeJS.ProcessEnv | undefined;
    const ok = await spawnWorkerSuccessor({
      execPath: "/runtime/bun",
      argv: GLOBAL_ARGV,
      env: { DEVINTERN_NO_UPDATE: "1" },
      spawnFn: ((_path: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        childEnv = opts.env;
        writeFileSync(opts.env?.[WORKER_READY_FILE_ENV_VAR] ?? "", "4242");
        return {
          pid: 4242,
          unref: () => undefined,
          once: () => undefined,
        } as unknown as ChildProcess;
      }) as unknown as SpawnFn,
      signalFn: (() => true) as typeof process.kill,
    });
    expect(ok).toBe(true);
    expect(childEnv?.DEVINTERN_HANDOVER).toBe("1");
    expect(childEnv?.DEVINTERN_NO_UPDATE).toBe("1");
  });

  test("spawn alone does not count as a successful handover", async () => {
    const ok = await spawnWorkerSuccessor({
      argv: GLOBAL_ARGV,
      verifyTimeoutMs: 80,
      spawnFn: fakeChildSpawn((fire) => fire("spawn")) as unknown as SpawnFn,
    });
    expect(ok).toBe(false);
  });

  test("resolves false when the child reports an async spawn error", async () => {
    const warns: string[] = [];
    const ok = await spawnWorkerSuccessor({
      argv: GLOBAL_ARGV,
      spawnFn: fakeChildSpawn((fire) => fire("error", new Error("EAGAIN"))) as unknown as SpawnFn,
      warn: (message) => warns.push(message),
    });
    expect(ok).toBe(false);
    expect(warns.some((line) => line.includes("failed to start"))).toBe(true);
  });

  test("a live child without a readiness marker is not a successful handover", async () => {
    const ok = await spawnWorkerSuccessor({
      argv: GLOBAL_ARGV,
      verifyTimeoutMs: 1,
      spawnFn: (() =>
        ({
          pid: process.pid,
          unref: () => undefined,
          once: () => undefined,
        }) as unknown as ChildProcess) as unknown as SpawnFn,
    });
    expect(ok).toBe(false);
  });

  test("resolves false when the successor process is dead at the verdict wait", async () => {
    const warns: string[] = [];
    const esrch = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    const ok = await spawnWorkerSuccessor({
      argv: GLOBAL_ARGV,
      verifyTimeoutMs: 80,
      spawnFn: ((_path: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        writeFileSync(opts.env?.[WORKER_READY_FILE_ENV_VAR] ?? "", "4242");
        return {
          pid: 4242,
          unref: () => undefined,
          once: () => undefined,
        } as unknown as ChildProcess;
      }) as unknown as SpawnFn,
      signalFn: (() => {
        throw esrch;
      }) as typeof process.kill,
      warn: (message) => warns.push(message),
    });
    expect(ok).toBe(false);
    expect(warns.some((line) => line.includes("exited before it became ready"))).toBe(true);
  });

  test("resolves false when the successor never received a pid", async () => {
    const ok = await spawnWorkerSuccessor({
      argv: GLOBAL_ARGV,
      verifyTimeoutMs: 1,
      spawnFn: (() =>
        ({
          unref: () => undefined,
          once: () => undefined,
        }) as unknown as ChildProcess) as unknown as SpawnFn,
    });
    expect(ok).toBe(false);
  });

  test("returns false when spawning throws", async () => {
    const warns: string[] = [];
    const ok = await spawnWorkerSuccessor({
      argv: GLOBAL_ARGV,
      spawnFn: (() => {
        throw new Error("spawn failed");
      }) as unknown as SpawnFn,
      warn: (message) => warns.push(message),
    });
    expect(ok).toBe(false);
    expect(warns.some((line) => line.includes("spawn failed"))).toBe(true);
  });
});

describe("worker-auto-update cache wiring", () => {
  test("the updater reuses the shared update-check cache file format", async () => {
    const cachePath = join(tempDir(), "update-check.json");
    const updater = createIdleWorkerAutoUpdater(
      optionsWith({
        config: configWith(),
        cachePath,
        checkIntervalMs: 60_000,
        runCheck: undefined,
        now: () => 1_000,
        fetchFn: stubFetch("9.9.9"),
        installFn: async () => true,
        requestShutdown: () => undefined,
      }),
    );
    await updater.tick();
    const cache = JSON.parse(readFileSync(cachePath, "utf8")) as {
      "@getdevintern/code": { latestVersion: string };
    };
    expect(cache["@getdevintern/code"].latestVersion).toBe("9.9.9");
  });
});
