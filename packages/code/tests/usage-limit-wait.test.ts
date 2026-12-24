/** `usage_limit_resume = "wait"`: a task a usage limit interrupted waits for its harness. */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";

import { collectQueuedWork } from "../src/lib/observability/queued-work";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { ScheduledRetryStore } from "../src/lib/state/run-retry";
import {
  listOpenUsageLimitWaits,
  pruneUnpolledUsageLimitWaits,
  readUsageLimitWait,
  recordUsageLimitWait,
} from "../src/lib/state/usage-limit-waits";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { renderQueue, renderStatus } from "../src/lib/worker/dashboard-read-render";
import {
  getWorkerFailover,
  resetWorkerFailover,
  startWorkerFailover,
} from "../src/lib/worker/failover";
import { runWithFailover } from "../src/lib/worker/failover-run";
import { USAGE_LIMIT_FILE_ENV } from "../src/lib/worker/usage-limit-protocol";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import { createFleetTaskExecutor, isRoutedAgentBlocked } from "../src/lib/workspace/fleet-executor";
import type {
  FleetExecutorDeps,
  WorkspaceTaskAcquirerDeps,
} from "../src/lib/workspace/fleet-executor";
import { InjectedTaskAcquirer } from "../src/lib/workspace/injected-acquirer";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { buildRetryQueueAcquirer } from "../src/lib/workspace/retry-queue-builder";
import { openWorkspaceState } from "../src/lib/workspace/state";
import {
  resolveUsageLimitResume,
  waitingHarnessFor,
} from "../src/lib/workspace/usage-limit-resume";

function config(
  options: { defaults?: string; repo?: string; team?: string } = {},
): WorkspaceConfig {
  return parseWorkspaceConfig(`
[defaults]
tracker = "jira"
task_query = "status = Todo"
${options.defaults ?? ""}

[[repos]]
name = "backend"
remote = "git@example.com:acme/backend.git"
${options.repo ?? ""}

${options.team === undefined ? "" : `[[teams]]\nname = "platform"\nrepo = "backend"\n${options.team}`}
`);
}

const WAIT = 'usage_limit_resume = "wait"';
const FAILOVER = 'usage_limit_resume = "failover"';

describe("usage_limit_resume config", () => {
  function resolved(parsed: WorkspaceConfig) {
    return resolveUsageLimitResume(parsed, parsed.repos[0], parsed.teams[0]);
  }

  test("defaults to failover", () => {
    expect(resolved(config())).toBe("failover");
  });

  test("[defaults] applies to repos without their own value", () => {
    expect(resolved(config({ defaults: WAIT }))).toBe("wait");
  });

  test("a [[repos]] value overrides [defaults]", () => {
    expect(resolved(config({ defaults: WAIT, repo: FAILOVER }))).toBe("failover");
    expect(resolved(config({ defaults: FAILOVER, repo: WAIT }))).toBe("wait");
  });

  test("a [[teams]] value overrides the repo's", () => {
    expect(resolved(config({ repo: FAILOVER, team: WAIT }))).toBe("wait");
    expect(resolved(config({ repo: WAIT, team: FAILOVER }))).toBe("failover");
    expect(resolved(config({ repo: WAIT, team: "" }))).toBe("wait");
  });

  test.each(["defaults", "repo", "team"] as const)("rejects an unknown value in %s", (table) => {
    expect(() => config({ [table]: 'usage_limit_resume = "later"' })).toThrow(
      "usage_limit_resume must be one of: failover, wait.",
    );
  });
});

describe("usage-limit waits", () => {
  let workspaceDir: string;
  let dbPath: string;
  let now: number;

  beforeEach(() => {
    resetWorkerFailover();
    workspaceDir = mkdtempSync(join(tmpdir(), "usage-limit-resume-"));
    dbPath = workspaceDbPath(workspaceDir);
    mkdirSync(dirname(dbPath), { recursive: true });
    now = Date.now();
  });

  afterEach(() => {
    resetWorkerFailover();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  async function startChain() {
    return startWorkerFailover({
      raw: "claude-code,opencode",
      checkInstalled: false,
      probeSandbox: () => ({ ok: true }),
      log: () => {},
      now: () => now,
    });
  }

  /** A child that hits a usage limit resetting in one hour. */
  function limitedChild(spawned: string[]) {
    return async (env: Record<string, string | undefined>) => {
      spawned.push(env.AGENT_HARNESS ?? "");
      writeFileSync(env[USAGE_LIMIT_FILE_ENV]!, JSON.stringify({ untilMs: now + 3_600_000 }));
      return 75;
    };
  }

  describe("runWithFailover", () => {
    test("failover (no option) re-runs on the next harness", async () => {
      await startChain();
      const spawned: string[] = [];
      let calls = 0;
      const result = await runWithFailover(async (env) => {
        if (calls++ === 0) return limitedChild(spawned)(env);
        spawned.push(env.AGENT_HARNESS ?? "");
        return 0;
      }, {});
      expect(result).toBe("ok");
      expect(spawned).toEqual(["claude-code", "opencode"]);
    });

    test("wait defers after the limit, and new tasks still use the fallback", async () => {
      await startChain();
      const spawned: string[] = [];
      const waits: string[] = [];
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        const result = await runWithFailover(
          limitedChild(spawned),
          {},
          { usageLimitWait: { onWait: (harness) => waits.push(harness) } },
        );
        expect(result).toBe("deferred");
      } finally {
        log.mockRestore();
      }
      expect(spawned).toEqual(["claude-code"]);
      expect(waits).toEqual(["claude-code"]);

      const fresh: string[] = [];
      await runWithFailover(
        async (env) => {
          fresh.push(env.AGENT_HARNESS ?? "");
          return 0;
        },
        {},
        { usageLimitWait: { onWait: () => {} } },
      );
      expect(fresh).toEqual(["opencode"]);
    });

    test("a waiting task is not run by the fallback, and runs on its harness after the window", async () => {
      const failover = await startChain();
      failover.recordLimit("claude-code", { untilMs: now + 3_600_000 });
      expect(failover.activeName).toBe("opencode");

      const spawned: string[] = [];
      const spawnOnce = async (env: Record<string, string | undefined>) => {
        spawned.push(env.AGENT_HARNESS ?? "");
        return 0;
      };
      const options = { usageLimitWait: { harness: "claude-code", onWait: () => {} } };
      expect(await runWithFailover(spawnOnce, {}, options)).toBe("deferred");
      expect(spawned).toEqual([]);

      // Past the window it runs on claude-code, even before the failback timer fired.
      now += 3_600_001;
      expect(failover.activeName).toBe("opencode");
      expect(await runWithFailover(spawnOnce, {}, options)).toBe("ok");
      expect(spawned).toEqual(["claude-code"]);
    });

    test("a resumed task that hits the limit again waits again", async () => {
      await startChain();
      const spawned: string[] = [];
      const waits: string[] = [];
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        const result = await runWithFailover(
          limitedChild(spawned),
          {},
          { usageLimitWait: { harness: "claude-code", onWait: (h) => waits.push(h) } },
        );
        expect(result).toBe("deferred");
      } finally {
        log.mockRestore();
      }
      expect(spawned).toEqual(["claude-code"]);
      expect(waits).toEqual(["claude-code"]);
    });

    test("a harness that left the chain is not waited for", async () => {
      await startChain();
      const spawned: string[] = [];
      const result = await runWithFailover(
        async (env) => {
          spawned.push(env.AGENT_HARNESS ?? "");
          return 0;
        },
        {},
        { usageLimitWait: { harness: "codex", onWait: () => {} } },
      );
      expect(result).toBe("ok");
      expect(spawned).toEqual(["claude-code"]);
    });
  });

  describe("fleet executor", () => {
    function deps(
      parsed: WorkspaceConfig,
      state: ReturnType<typeof openWorkspaceState>,
      runTask: NonNullable<WorkspaceTaskAcquirerDeps["runTask"]>,
      worktrees: string[],
    ): FleetExecutorDeps {
      return {
        config: parsed,
        workspaceDir,
        skips: state.skips,
        runTask,
        repoManager: {
          ensureBareClone: async () => workspaceDir,
          fetch: async () => {},
          ensureBaseWorktree: async () => workspaceDir,
          ensurePrJobWorktree: async () => workspaceDir,
          createTaskWorktree: async (_repo, taskKey) => {
            worktrees.push(taskKey);
            return workspaceDir;
          },
          removeTaskWorktree: async () => {},
          sweepStaleWorktrees: async () => [],
        },
      };
    }

    test("records the wait, holds the task until the window ends, and clears it on completion", async () => {
      await startChain();
      const state = openWorkspaceState(workspaceDir);
      const harnesses: (string | undefined)[] = [];
      const worktrees: string[] = [];
      let limited = true;
      const executorDeps = deps(
        config({ defaults: WAIT }),
        state,
        async (_task, _args, opts) => {
          harnesses.push(opts.usageLimitWait?.harness);
          if (!limited) return true;
          getWorkerFailover()!.recordLimit("claude-code", { untilMs: now + 3_600_000 });
          opts.usageLimitWait?.onWait("claude-code");
          return "deferred";
        },
        worktrees,
      );
      const execute = createFleetTaskExecutor(executorDeps, { repo: "backend" });
      const routable = { key: "T-1", labels: [], components: [] };
      const log = spyOn(console, "log").mockImplementation(() => {});
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await execute("T-1", routable)).toBe("deferred");
        expect(readUsageLimitWait(dbPath, "T-1")?.harness).toBe("claude-code");
        expect(isRoutedAgentBlocked(executorDeps, routable)).toBe(true);
        expect(isRoutedAgentBlocked(executorDeps, { ...routable, key: "T-2" })).toBe(false);

        // The fallback is free, but the task neither runs nor gets a worktree.
        expect(await execute("T-1", routable)).toBe("deferred");
        expect(harnesses).toEqual([undefined]);
        expect(worktrees).toEqual(["T-1"]);

        now += 3_600_001;
        limited = false;
        expect(await execute("T-1", routable)).toBe(true);
        expect(harnesses).toEqual([undefined, "claude-code"]);
        expect(readUsageLimitWait(dbPath, "T-1")).toBeUndefined();
      } finally {
        log.mockRestore();
        warn.mockRestore();
        state.close();
      }
    });

    test("a fresh wait-mode task whose preferred harness is quota-held defers before creating a worktree", async () => {
      const failover = await startChain();
      failover.recordQuota("claude-code", {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: now + 3_600_000 } },
      });
      const state = openWorkspaceState(workspaceDir);
      const worktrees: string[] = [];
      const runs: string[] = [];
      const execute = createFleetTaskExecutor(
        deps(
          config({ defaults: WAIT }),
          state,
          async (taskKey) => {
            runs.push(taskKey);
            return true;
          },
          worktrees,
        ),
        { repo: "backend" },
      );
      const routable = { key: "T-1", labels: [], components: [] };
      const log = spyOn(console, "log").mockImplementation(() => {});
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await execute("T-1", routable)).toBe("deferred");
        expect(runs).toEqual([]);
        expect(worktrees).toEqual([]);
        expect(readUsageLimitWait(dbPath, "T-1")?.harness).toBe("claude-code");

        now += 3_600_001;
        expect(await execute("T-1", routable)).toBe(true);
        expect(runs).toEqual(["T-1"]);
        expect(worktrees).toEqual(["T-1"]);
      } finally {
        log.mockRestore();
        warn.mockRestore();
        state.close();
      }
    });

    test.each(["fails to start", "is already cooling down"])(
      "a waited-for harness that %s ends the wait, and the task fails over",
      async (scenario) => {
        const failover = await startChain();
        if (scenario === "is already cooling down") failover.reportStartFailure("claude-code");
        recordUsageLimitWait(dbPath, {
          taskKey: "T-1",
          repo: "backend",
          harness: "claude-code",
          adHoc: false,
        });
        const state = openWorkspaceState(workspaceDir);
        const spawned: string[] = [];
        const execute = createFleetTaskExecutor(
          deps(
            config({ defaults: WAIT }),
            state,
            async (_task, _args, opts) => {
              const result = await runWithFailover(
                async (env) => {
                  spawned.push(env.AGENT_HARNESS ?? "");
                  return env.AGENT_HARNESS === "claude-code" ? 78 : 0;
                },
                {},
                opts,
              );
              return result === "ok" ? true : "deferred";
            },
            [],
          ),
          { repo: "backend" },
        );
        const routable = { key: "T-1", labels: [], components: [] };
        const log = spyOn(console, "log").mockImplementation(() => {});
        const warn = spyOn(console, "warn").mockImplementation(() => {});
        try {
          if (scenario === "fails to start") {
            expect(await execute("T-1", routable)).toBe("deferred");
            expect(spawned).toEqual(["claude-code"]);
            expect(readUsageLimitWait(dbPath, "T-1")).toBeUndefined();
          }
          expect(await execute("T-1", routable)).toBe(true);
          expect(spawned.at(-1)).toBe("opencode");
          expect(spawned).toHaveLength(scenario === "fails to start" ? 2 : 1);
          expect(readUsageLimitWait(dbPath, "T-1")).toBeUndefined();
        } finally {
          log.mockRestore();
          warn.mockRestore();
          state.close();
        }
      },
    );

    test("a scheduled retry is held while its harness is limited, without blocking later retries", async () => {
      const failover = await startChain();
      failover.recordLimit("claude-code", { untilMs: now + 3_600_000 });
      recordUsageLimitWait(dbPath, {
        taskKey: "T-1",
        repo: "backend",
        harness: "claude-code",
        adHoc: false,
      });
      const state = openWorkspaceState(workspaceDir);
      const store = new ScheduledRetryStore(dbPath);
      for (const [index, taskKey] of ["T-1", "T-2"].entries()) {
        store.schedule({ taskKey, runId: index + 1, repo: "backend", actor: "test" });
      }
      const ran: string[] = [];
      const acquirer = buildRetryQueueAcquirer(
        deps(
          config({ defaults: WAIT }),
          state,
          async (taskKey) => {
            ran.push(taskKey);
            return true;
          },
          [],
        ),
        store,
      );
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        // The fallback is free, so the later retry runs past the waiting one.
        await acquirer.tick();
        expect(ran).toEqual(["T-2"]);
        expect(store.listPending().map((retry) => retry.taskKey)).toEqual(["T-1"]);

        now += 3_600_001;
        await acquirer.tick();
        expect(ran).toEqual(["T-2", "T-1"]);
        expect(store.listPending()).toEqual([]);
      } finally {
        log.mockRestore();
        store.close();
        state.close();
      }
    });

    test("failover mode passes no wait and ignores a recorded one", async () => {
      const failover = await startChain();
      failover.recordLimit("claude-code", { untilMs: now + 3_600_000 });
      recordUsageLimitWait(dbPath, {
        taskKey: "T-1",
        repo: "backend",
        harness: "claude-code",
        adHoc: false,
      });
      const state = openWorkspaceState(workspaceDir);
      const waits: unknown[] = [];
      const execute = createFleetTaskExecutor(
        deps(
          config(),
          state,
          async (_task, _args, opts) => {
            waits.push(opts.usageLimitWait);
            return true;
          },
          [],
        ),
        { repo: "backend" },
      );
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await execute("T-1", { key: "T-1", labels: [], components: [] })).toBe(true);
      } finally {
        log.mockRestore();
        state.close();
      }
      expect(waits).toEqual([undefined]);
    });
  });

  describe("ad-hoc tasks", () => {
    function enqueue(store: InjectedTaskStore, taskKey: string) {
      store.enqueue({
        taskKey,
        repo: "backend",
        title: taskKey,
        body: "",
        taskFile: join(workspaceDir, `${taskKey}.md`),
      });
    }

    test("wait: not claimed while limited, never fails on the deferral budget, claimed after the window", async () => {
      const failover = await startChain();
      const store = new InjectedTaskStore(dbPath);
      const parsed = config({ defaults: WAIT });
      enqueue(store, "local-a");
      let limited = true;
      const calls: string[] = [];
      const acquirer = new InjectedTaskAcquirer({
        store,
        maxDeferrals: 1,
        deferBackoffMs: () => 0,
        intervalSeconds: 3600,
        waitingHarness: (task) =>
          waitingHarnessFor(parsed, workspaceDir, { taskKey: task.taskKey }),
        execute: async (task) => {
          calls.push(task.taskKey);
          if (!limited || task.taskKey !== "local-a") return true;
          failover.recordLimit("claude-code", { untilMs: now + 3_600_000 });
          recordUsageLimitWait(dbPath, {
            taskKey: task.taskKey,
            repo: "backend",
            harness: "claude-code",
            adHoc: true,
          });
          return "deferred";
        },
      });
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        await acquirer.tick();
        expect(store.getByTaskKey("local-a")).toMatchObject({ status: "pending", deferCount: 0 });

        enqueue(store, "local-new");
        for (let i = 0; i < 5; i++) await acquirer.tick();
        expect(calls).toEqual(["local-a", "local-new"]);
        expect(store.getByTaskKey("local-a")?.status).toBe("pending");

        now += 3_600_001;
        limited = false;
        await acquirer.tick();
        expect(calls).toEqual(["local-a", "local-new", "local-a"]);
        expect(store.getByTaskKey("local-a")?.status).toBe("done");
      } finally {
        log.mockRestore();
        store.close();
      }
    });

    test("switching back to failover releases a waiting row at once", async () => {
      const failover = await startChain();
      failover.recordLimit("claude-code", { untilMs: now + 3_600_000 });
      recordUsageLimitWait(dbPath, {
        taskKey: "local-a",
        repo: "backend",
        harness: "claude-code",
        adHoc: true,
      });
      const store = new InjectedTaskStore(dbPath);
      enqueue(store, "local-a");
      let parsed = config({ defaults: WAIT });
      const calls: string[] = [];
      const acquirer = new InjectedTaskAcquirer({
        store,
        intervalSeconds: 3600,
        waitingHarness: (task) =>
          waitingHarnessFor(parsed, workspaceDir, { taskKey: task.taskKey }),
        execute: async (task) => {
          calls.push(task.taskKey);
          return true;
        },
      });
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        await acquirer.tick();
        expect(calls).toEqual([]);
        parsed = config();
        await acquirer.tick();
        expect(calls).toEqual(["local-a"]);
      } finally {
        log.mockRestore();
        store.close();
      }
    });
  });

  describe("queue and status", () => {
    const until = Date.now() + 3_600_000;
    const message = `waiting for claude-code usage limit to reset at ${new Date(until).toISOString()}`;

    function setLimit(untilMs: number) {
      const queue = new WebhookQueue({ dbPath });
      queue.setRateLimit("claude-code", untilMs);
      queue.close();
    }

    test("marks a waiting ad-hoc row and lists a waiting tracker ticket", () => {
      setLimit(until);
      const store = new InjectedTaskStore(dbPath);
      store.enqueue({
        taskKey: "local-a",
        repo: "backend",
        title: "a",
        body: "",
        taskFile: join(workspaceDir, "local-a.md"),
      });
      const wait = { repo: "backend", harness: "claude-code" };
      recordUsageLimitWait(dbPath, { ...wait, taskKey: "local-a", adHoc: true });
      recordUsageLimitWait(dbPath, { ...wait, taskKey: "local-gone", adHoc: true });
      recordUsageLimitWait(dbPath, { ...wait, taskKey: "ACME-7", adHoc: false });

      const body = collectQueuedWork({
        dbPath,
        queueDbPath: dbPath,
        listInjected: (limit) => store.listPending(limit),
        lookupRun: () => null,
        pendingTotal: 1,
      });
      store.close();
      expect(body.total).toBe(2);
      expect(body.items.map((item) => [item.kind, item.taskKey, item.usageLimitWait])).toEqual(
        expect.arrayContaining([
          ["ad-hoc", "local-a", { harness: "claude-code", until }],
          ["usage-limit", "ACME-7", { harness: "claude-code", until }],
        ]),
      );
      expect(body.items).toHaveLength(2);
      const rendered = renderQueue(body);
      expect(rendered).toContain(`local-a  ${message}`);
      expect(rendered).toContain(`ACME-7  ${message}`);
    });

    test("an elapsed or cleared window is no longer a wait", () => {
      recordUsageLimitWait(dbPath, {
        taskKey: "ACME-7",
        repo: "backend",
        harness: "claude-code",
        adHoc: false,
      });
      expect(listOpenUsageLimitWaits(dbPath)).toEqual([]);
      setLimit(until);
      expect(listOpenUsageLimitWaits(dbPath)).toHaveLength(1);
      expect(listOpenUsageLimitWaits(dbPath, until + 1)).toEqual([]);
    });

    test("cancelling a waiting ad-hoc task deletes its wait", () => {
      setLimit(until);
      const store = new InjectedTaskStore(dbPath);
      try {
        store.enqueue({
          taskKey: "local-a",
          repo: "backend",
          title: "a",
          body: "",
          taskFile: join(workspaceDir, "local-a.md"),
        });
        recordUsageLimitWait(dbPath, {
          taskKey: "local-a",
          repo: "backend",
          harness: "claude-code",
          adHoc: true,
        });
        expect(listOpenUsageLimitWaits(dbPath)).toHaveLength(1);
        expect(store.cancel("local-a", { actor: "cli" }).outcome).toBe("cancelled");
        expect(readUsageLimitWait(dbPath, "local-a")).toBeUndefined();
        expect(listOpenUsageLimitWaits(dbPath)).toEqual([]);
      } finally {
        store.close();
      }
    });

    test("an ad-hoc task settled outside the executor is not listed as waiting", () => {
      setLimit(until);
      const store = new InjectedTaskStore(dbPath);
      try {
        store.enqueue({
          taskKey: "local-a",
          repo: "backend",
          title: "a",
          body: "",
          taskFile: join(workspaceDir, "local-a.md"),
        });
        recordUsageLimitWait(dbPath, {
          taskKey: "local-a",
          repo: "backend",
          harness: "claude-code",
          adHoc: true,
        });
        store.finish(store.claimNext([], Date.now())!.id, "failed", "recovered as failed");
        expect(listOpenUsageLimitWaits(dbPath)).toEqual([]);
      } finally {
        store.close();
      }
    });

    test("a polled ticket's wait is dropped once it leaves the poll results", () => {
      const wait = { repo: "backend", harness: "claude-code", adHoc: false };
      recordUsageLimitWait(dbPath, { ...wait, taskKey: "ACME-7" });
      recordUsageLimitWait(dbPath, { ...wait, taskKey: "DELEGATED-1" });
      recordUsageLimitWait(dbPath, { ...wait, taskKey: "ACME-7", team: "other" });
      const startedAt = Date.now() + 1;
      const poll = (keys: string[], options: { startedAt?: number; active?: boolean } = {}) =>
        pruneUnpolledUsageLimitWaits(dbPath, {
          keys: new Set(keys),
          startedAt: options.startedAt ?? startedAt,
          isActive: () => options.active ?? false,
        });

      poll(["ACME-7"]);
      poll([], { active: true });
      expect(readUsageLimitWait(dbPath, "ACME-7")).toBeDefined();
      // Recorded after the search began: its results say nothing about it.
      poll([], { startedAt: 0 });
      expect(readUsageLimitWait(dbPath, "ACME-7")).toBeDefined();

      poll([]);
      expect(readUsageLimitWait(dbPath, "ACME-7")).toBeUndefined();
      // Never returned by this search, and another team's ticket.
      expect(readUsageLimitWait(dbPath, "DELEGATED-1")).toBeDefined();
      expect(readUsageLimitWait(dbPath, "ACME-7", "other")).toBeDefined();
    });

    test("worker status lists the waits", () => {
      setLimit(until);
      recordUsageLimitWait(dbPath, {
        taskKey: "ACME-7",
        repo: "backend",
        harness: "claude-code",
        adHoc: false,
      });
      const rendered = renderStatus({
        worker: { status: "stopped" },
        queue: {
          pending: 0,
          processing: 0,
          failed: 0,
          injected: { pending: 0, running: 0 },
          retries: { pending: 0, running: 0 },
        },
        agentPrs: { open: 0, closed: 0 },
        cursors: [],
        dbPath,
        dbMissing: false,
        usageLimitWaits: listOpenUsageLimitWaits(dbPath),
      } as unknown as Parameters<typeof renderStatus>[0]);
      expect(rendered).toContain("Waiting for a usage limit to reset:");
      expect(rendered).toContain(`ACME-7  ${message}`);
    });
  });
});
