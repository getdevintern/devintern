import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { DashboardData } from "../src/lib/observability/dashboard-api";
import { handleQueuedWork } from "../src/lib/observability/queued-work";
import type { QueuedWorkResponse } from "../src/lib/observability/queued-work";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import type { SupervisorOptions, TaskSupervisor } from "../src/lib/worker/supervisor";

describe("held tasks in the queued work list", () => {
  let dir: string;
  let store: InjectedTaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "queued-held-tasks-"));
    store = new InjectedTaskStore(join(dir, "queue.db"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const enqueue = (taskKey: string) =>
    store.enqueue({
      taskKey,
      repo: "web",
      title: `Title of ${taskKey}`,
      body: "Do the thing.",
      taskFile: join(dir, `${taskKey}.md`),
      actor: "local:add",
    }).task;

  const queue = (supervisor: TaskSupervisor): QueuedWorkResponse => {
    const dbPath = join(dir, "queue.db");
    const data = new DashboardData({
      dbPath,
      queueDbPath: dbPath,
      workingDir: dir,
      workspaceDir: dir,
      logDirs: [],
      configuredSources: () => [],
      supervisorQueuedJobs: () => supervisor.queuedJobs?.() ?? [],
    });
    return handleQueuedWork(data).body as QueuedWorkResponse;
  };

  /** A supervisor whose `release` lets every admitted job finish. */
  const harness = (options: SupervisorOptions = {}, maxConcurrency = 4) => {
    const supervisor = createTaskSupervisor(
      { maxConcurrency, maxConcurrencyPerRepo: maxConcurrency },
      options,
    );
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const schedule = (id: string, label: string, source = "local:add", repo = "web") =>
      supervisor.schedule({
        id,
        source,
        repo,
        kind: "task",
        label,
        checkoutClass: "task_worktree",
        run: () => gate,
      });
    return { supervisor, schedule, release };
  };

  const holds = [
    {
      name: "the daily cap",
      options: { dailyCap: () => "daily cap reached: 1/1 runs" },
      waitingOn: "daily-cap",
      message:
        "Waiting for the daily cap to reset at local midnight (max_runs_per_day / max_agent_minutes_per_day)",
      blockReason: "daily cap reached: 1/1 runs",
    },
    {
      name: "host memory",
      options: { backpressure: () => "only 0.4 GB of host memory is available" },
      waitingOn: "memory",
      message: "Waiting for the host to have enough free memory",
      blockReason: "only 0.4 GB of host memory is available",
    },
  ] as const;

  for (const { name, options, waitingOn, message, blockReason } of holds) {
    test(`lists an ad-hoc task held by ${name} as its pending row was`, () => {
      enqueue("local-held");
      const { supervisor, schedule } = harness(options);
      const pending = queue(supervisor).items[0]!;
      store.claimNext();
      void schedule("job-1", "local-held").catch(() => undefined);

      const body = queue(supervisor);
      expect(body.items).toEqual([{ ...pending, waitingOn, message, blockReason }]);
      expect(body.total).toBe(1);
      supervisor.holdAdmissions();
    });
  }

  test("lists a task held by the concurrency limit and drops it once admitted", async () => {
    enqueue("local-held");
    enqueue("local-pending");
    store.claimNext();
    const { supervisor, schedule, release } = harness({}, 1);
    const blocker = schedule("blocker", "DEV-1", "poll:jira", "api");
    const held = schedule("job-1", "local-held");

    const body = queue(supervisor);
    const listed = body.items.find((item) => item.taskKey === "local-held");
    expect(body.items.map((item) => item.taskKey).sort()).toEqual(["local-held", "local-pending"]);
    expect(listed?.waitingOn).toBe("global");
    expect(listed?.message).toBe("Waiting for a free worker slot (max_concurrency)");
    expect(listed?.blockReason).toBeUndefined();
    expect(body.total).toBe(2);

    release();
    await Promise.all([blocker, held]);
    const after = queue(supervisor);
    expect(after.items.map((item) => item.taskKey)).toEqual(["local-pending"]);
    expect(after.total).toBe(1);
  });

  test("lists a cancelling held task once, with the reason", () => {
    enqueue("local-held");
    store.claimNext();
    store.markCancelRequested("local-held", "dashboard");
    const { supervisor, schedule } = harness({ dailyCap: () => "daily cap reached" });
    void schedule("job-1", "local-held").catch(() => undefined);

    const body = queue(supervisor);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ cancelling: true, waitingOn: "daily-cap" });
    expect(body.total).toBe(1);
    supervisor.holdAdmissions();
  });

  test("lists held tickets and retries that have no ad-hoc row", () => {
    const { supervisor, schedule } = harness({ diskPressure: () => "/tmp is nearly full" });
    void schedule("job-1", "DEV-1", "poll:jira").catch(() => undefined);
    void schedule("job-2", "DEV-2", "retry").catch(() => undefined);
    void schedule("job-3", "/ws/error-tasks/sentry-42.md", "error_monitor:sentry").catch(
      () => undefined,
    );

    const body = queue(supervisor);
    expect(
      body.items.map(({ id, kind, title, taskKey, repo, actor, waitingOn, blockReason }) => ({
        id,
        kind,
        title,
        taskKey,
        repo,
        actor,
        waitingOn,
        blockReason,
      })),
    ).toEqual(
      (
        [
          ["tracker:job-1", "tracker", "DEV-1", "poll:jira"],
          ["retry:job-2", "retry", "DEV-2", "retry"],
          ["tracker:job-3", "tracker", "sentry-42", "error_monitor:sentry"],
        ] as const
      ).map(([id, kind, key, actor]) => ({
        id,
        kind,
        title: key,
        taskKey: key,
        repo: "web",
        actor,
        waitingOn: "disk",
        blockReason: "/tmp is nearly full",
      })),
    );
    expect(body.total).toBe(3);
    supervisor.holdAdmissions();
  });
});
