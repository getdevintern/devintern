import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { DashboardData } from "../src/lib/observability/dashboard-api";
import {
  buildCapacity,
  buildHarnesses,
  buildOverview,
  lastSuccessByHarness,
  remoteSlug,
  UNCONFIRMED_LIMIT_LOOKBACK_MS,
} from "../src/lib/observability/dashboard-overview";
import { startDashboardServer } from "../src/dashboard-server";
import {
  AUTO_MERGE_CHECK_STEP,
  AUTO_MERGE_WAITING_STEP,
} from "../src/lib/acquirers/auto-merge-watcher";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunOrigin, RunRecord } from "../src/lib/state/run-recorder";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const WORKSPACE_TOML = `
[workspace.execution]
isolation = "best_effort_host"
max_concurrency = 4
max_concurrency_per_repo = 2

[defaults]
tracker = "jira"
task_query = "project = DEV"

[[teams]]
name = "platform"
tracker = "jira"
task_query = "project = PLAT"
repo = "api"

[[teams]]
name = "web"
tracker = "github"
task_query = "is:open label:intern"
repo = "web"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "web"
remote = "https://github.com/acme/web"
`;

describe("buildCapacity limits", () => {
  const WORKER = { status: "running" as const, pid: 500, startedAt: new Date(1_000).toISOString() };
  const config = parseWorkspaceConfig(
    WORKSPACE_TOML.replace("max_concurrency = 4", "max_concurrency = 16").replace(
      "max_concurrency_per_repo = 2",
      "max_concurrency_per_repo = 8",
    ),
  );
  let nextId = 1;
  const runs = (count: number, origin: RunOrigin, extra: Partial<RunRecord> = {}): RunRecord[] =>
    Array.from({ length: count }, () => ({
      id: nextId++,
      origin,
      repo: "api",
      status: "in_progress",
      startedAt: 2_000,
      ownerPid: 900,
      ...extra,
    }));
  const api = (list: RunRecord[], from: typeof config | null = config) =>
    buildCapacity(list, from, WORKER).perRepo.find((repo) => repo.repo === "api");

  test("tasks at the limit plus the exempt PR job are not over", () => {
    // The PR run is recorded under the slug, the tasks under the repo name.
    const list = [...runs(8, "task"), ...runs(1, "conflict_resolution", { repo: "acme/api" })];
    expect(api(list)).toMatchObject({
      running: 9,
      maxConcurrency: 8,
      budgetRuns: 8,
      exemptPrJobs: 1,
      overCapacity: false,
    });
  });

  test("a PR job within the budget is counted, not exempt", () => {
    expect(api([...runs(3, "task"), ...runs(1, "ci_fix")])).toMatchObject({
      budgetRuns: 4,
      exemptPrJobs: 0,
    });
  });

  test("tasks above the limit are over, with or without a PR job", () => {
    const tasks = [...runs(7, "task"), ...runs(1, "local"), ...runs(1, "error_monitor")];
    expect(api(tasks)).toMatchObject({ budgetRuns: 9, overCapacity: true });
    expect(api([...tasks, ...runs(1, "pr_mention")])).toMatchObject({
      budgetRuns: 9,
      exemptPrJobs: 1,
      overCapacity: true,
    });
  });

  test("two PR jobs on top of a full budget are over", () => {
    expect(api([...runs(8, "task"), ...runs(1, "ci_fix"), ...runs(1, "pr_mention")])).toMatchObject(
      { running: 10, budgetRuns: 10, exemptPrJobs: 0, overCapacity: true },
    );
  });

  test.each(["scheduled", "manual"] as const)("a %s automation is outside the budget", (origin) => {
    expect(api([...runs(8, "task"), ...runs(1, origin)])).toMatchObject({
      running: 9,
      budgetRuns: 8,
      outOfBudget: 1,
      overCapacity: false,
    });
  });

  test("a repo with no limit configured is never over", () => {
    const capacity = buildCapacity(runs(20, "task"), null, WORKER);
    expect(capacity).toMatchObject({ maxConcurrency: null, slotRuns: 20, overCapacity: false });
    expect(capacity.perRepo).toMatchObject([
      { running: 20, maxConcurrency: null, budgetRuns: 20, overCapacity: false },
    ]);
  });

  test("PR jobs recorded before the supervisor admits them wait outside both limits", () => {
    const list = [
      ...runs(8, "task"),
      ...runs(7, "task", { repo: "web" }),
      ...runs(1, "auto_merge", { step: AUTO_MERGE_CHECK_STEP, stepActive: true }),
      ...runs(1, "auto_merge", { step: AUTO_MERGE_WAITING_STEP, stepActive: true }),
      // Still owned by the worker: the resolver has not started.
      ...runs(1, "conflict_resolution", { ownerPid: WORKER.pid }),
    ];
    expect(api(list)).toMatchObject({
      running: 11,
      budgetRuns: 8,
      exemptPrJobs: 1,
      waiting: 2,
      overCapacity: false,
    });
    expect(buildCapacity(list, config, WORKER)).toMatchObject({
      running: 18,
      slotRuns: 16,
      waiting: 2,
      overCapacity: false,
    });
  });

  test("an orphaned conflict run is not mistaken for a waiting one", () => {
    // Left by an earlier worker whose pid the current one reused.
    const orphan = runs(1, "conflict_resolution", { ownerPid: WORKER.pid, startedAt: 500 });
    expect(api(orphan)).toMatchObject({ waiting: 0, budgetRuns: 1 });
  });

  test("the global limit counts every admitted job, automations included", () => {
    const full = [...runs(15, "task", { repo: "web" }), ...runs(1, "scheduled")];
    expect(buildCapacity(full, config, WORKER).overCapacity).toBe(false);
    const over = [...full, ...runs(1, "estimate", { repo: undefined })];
    expect(buildCapacity(over, config, WORKER)).toMatchObject({ slotRuns: 17, overCapacity: true });
  });
});

describe("GET /api/overview", () => {
  let workspaceDir: string;
  let dbPath: string;
  let data: DashboardData;
  let savedHarness: string | undefined;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "dash-overview-"));
    dbPath = join(workspaceDir, "queue.db");
    savedHarness = process.env.AGENT_HARNESS;
    delete process.env.AGENT_HARNESS;
    data = new DashboardData({
      dbPath,
      queueDbPath: dbPath,
      workingDir: workspaceDir,
      workspaceDir,
      logDirs: [],
    });
  });

  afterEach(() => {
    data.close();
    if (savedHarness === undefined) delete process.env.AGENT_HARNESS;
    else process.env.AGENT_HARNESS = savedHarness;
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("capacity counts running runs against the configured limits, per repo", () => {
    writeFileSync(join(workspaceDir, "workspace.toml"), WORKSPACE_TOML);
    const store = new RunStore(dbPath);
    try {
      store.createRun({ origin: "task", taskKey: "PLAT-1", repo: "api" });
      // Owner/repo slugs (PR-driven runs) are attributed by remote.
      store.createRun({ origin: "pr_mention", repo: "acme/web" });
      store.createRun({ origin: "task", taskKey: "X-1", repo: "elsewhere" });
      store.createRun({ origin: "scheduled" });
      const done = store.createRun({ origin: "task", taskKey: "PLAT-2", repo: "api" });
      store.finishRun(done, "succeeded");
    } finally {
      store.close();
    }

    const { capacity, config } = buildOverview(data);
    expect(config.status).toBe("ok");
    expect(capacity.running).toBe(4);
    expect(capacity.maxConcurrency).toBe(4);
    expect(capacity.unattributed).toBe(1);
    const oneRun = {
      running: 1,
      maxConcurrency: 2,
      budgetRuns: 1,
      exemptPrJobs: 0,
      outOfBudget: 0,
      waiting: 0,
      overCapacity: false,
    };
    expect(capacity.perRepo).toEqual([
      { repo: "api", configured: true, ...oneRun },
      { repo: "web", configured: true, ...oneRun },
      { repo: "elsewhere", configured: false, ...oneRun },
    ]);
    expect(capacity.runs.find((run) => run.repo === "acme/web")?.workspaceRepo).toBe("web");
  });

  test("harness entries report healthy, limited, and unconfirmed (expired) windows from persisted state", () => {
    writeFileSync(join(workspaceDir, ".env"), "AGENT_HARNESS=claude-code,codex,grok\n");
    const now = Date.now();
    const queue = new WebhookQueue({ dbPath });
    queue.setRateLimit("claude-code", now + 60_000);
    // Expired with no succeeded run since → unconfirmed, not healthy.
    queue.setRateLimit("codex", now - 60_000, now - 120_000);
    queue.setActiveHarness("codex");
    queue.close();

    const { harnesses } = buildOverview(data, now);
    expect(harnesses.source).toBe("workspace_env");
    expect(harnesses.stateAvailable).toBe(true);
    expect(harnesses.allExhausted).toBe(false);
    expect(harnesses.active).toBe("codex");
    expect(harnesses.persistedActive).toBe("codex");
    expect(harnesses.entries).toEqual([
      {
        name: "claude-code",
        priority: 0,
        known: true,
        active: false,
        state: "limited",
        limitedUntil: now + 60_000,
      },
      {
        name: "codex",
        priority: 1,
        known: true,
        active: true,
        state: "unconfirmed",
        lastLimitedAt: now - 120_000,
        limitEndedAt: now - 60_000,
      },
      { name: "grok", priority: 2, known: true, active: false, state: "healthy" },
    ]);
  });

  test("every entry limited is exhausted and parks on the primary", () => {
    const now = 1_000_000;
    const harnesses = buildHarnesses(
      ["claude-code", "codex"],
      {
        rateLimits: { "claude-code": now + 5_000, codex: now + 2_000 },
        activeHarness: null,
        lastLimits: {},
      },
      now,
      "process_env",
    );
    expect(harnesses.allExhausted).toBe(true);
    expect(harnesses.active).toBe("claude-code");
    expect(harnesses.resumesAt).toBe(now + 2_000);
    expect(harnesses.entries.every((entry) => entry.state === "limited")).toBe(true);
  });

  test("a usage window plus a live start cooldown is exhausted until the earliest end", () => {
    const now = 1_000_000;
    const state = (startCooldowns: Record<string, number>) => ({
      rateLimits: { "claude-code": now + 3_600_000 },
      activeHarness: "opencode",
      lastLimits: {},
      startCooldowns,
    });
    const chain = ["claude-code", "opencode"];
    const mixed = buildHarnesses(chain, state({ opencode: now + 60_000 }), now, "workspace_env");
    expect(mixed.allExhausted).toBe(true);
    expect(mixed.resumesAt).toBe(now + 60_000);
    expect(mixed.startFailurePause).toBe(true);

    // An entry both limited and cooling down is usable after the later end.
    const both = buildHarnesses(
      ["claude-code"],
      state({ "claude-code": now + 7_200_000 }),
      now,
      "workspace_env",
    );
    expect(both.resumesAt).toBe(now + 7_200_000);
    expect(both.startFailurePause).toBeUndefined();

    // Elapsed cooldowns (or none, as for a standalone dashboard) do not pause.
    const elapsed = buildHarnesses(chain, state({ opencode: now - 1 }), now, "workspace_env");
    expect(elapsed.allExhausted).toBe(false);
    expect(elapsed.startFailurePause).toBeUndefined();
  });

  test("an elapsed limit with no success since is unconfirmed, not healthy", () => {
    const now = 10_000_000;
    const hitAt = now - 3_600_000;
    const untilMs = now - 60_000;
    const state = {
      rateLimits: {},
      activeHarness: "opencode",
      lastLimits: { opencode: { hitAt, untilMs } },
    };

    const unchecked = buildHarnesses(["opencode"], state, now, "workspace_env");
    expect(unchecked.entries[0]).toMatchObject({
      state: "unconfirmed",
      lastLimitedAt: hitAt,
      limitEndedAt: untilMs,
    });
    expect(unchecked.allExhausted).toBe(false);

    // A run that failed or started before the hit proves nothing...
    const stale = buildHarnesses(["opencode"], state, now, "workspace_env", {
      opencode: hitAt - 1,
    });
    expect(stale.entries[0].state).toBe("unconfirmed");

    // ...a run that succeeded after the hit confirms the quota is back.
    const confirmed = buildHarnesses(["opencode"], state, now, "workspace_env", {
      opencode: untilMs + 1,
    });
    expect(confirmed.entries[0]).toMatchObject({ state: "healthy" });
    expect(confirmed.entries[0].lastLimitedAt).toBeUndefined();

    // Limits older than the lookback no longer cast doubt.
    const old = buildHarnesses(
      ["opencode"],
      { ...state, lastLimits: { opencode: { hitAt: 0, untilMs: 1 } } },
      now + UNCONFIRMED_LIMIT_LOOKBACK_MS,
      "workspace_env",
    );
    expect(old.entries[0].state).toBe("healthy");
  });

  test("lastSuccessByHarness keeps each harness's newest succeeded run", () => {
    expect(
      lastSuccessByHarness([
        { harness: "codex", status: "succeeded", startedAt: 5 },
        { harness: "codex", status: "succeeded", startedAt: 9 },
        { harness: "codex", status: "failed", startedAt: 20 },
        { harness: "grok", status: "in_progress", startedAt: 30 },
        { status: "succeeded", startedAt: 40 },
      ]),
    ).toEqual({ codex: 9 });
  });

  test("the last limit survives the window being cleared", () => {
    const dbPath = join(workspaceDir, "limits.db");
    const queue = new WebhookQueue({ dbPath });
    queue.setRateLimit("opencode", 2_000, 1_000);
    queue.clearRateLimit("opencode");
    expect(queue.getAllRateLimits()).toEqual({});
    expect(queue.getAllLastLimits()).toEqual({ opencode: { hitAt: 1_000, untilMs: 2_000 } });
    queue.close();
  });

  test("unreadable failover state reports unknown entries instead of healthy", () => {
    // No database file exists yet.
    const { harnesses, capacity, config, trackers } = buildOverview(data);
    expect(harnesses.stateAvailable).toBe(false);
    expect(harnesses.active).toBeNull();
    expect(harnesses.entries.map((entry) => entry.state)).toEqual(["unknown"]);
    expect(harnesses.source).toBe("default");
    // Missing config degrades every config-backed section instead of failing.
    expect(config.status).toBe("missing");
    expect(capacity).toMatchObject({ running: 0, maxConcurrency: null, perRepo: [] });
    expect(trackers).toEqual({ mode: "none", sources: [] });
  });

  test("team trackers carry their cursor's last poll time", () => {
    writeFileSync(join(workspaceDir, "workspace.toml"), WORKSPACE_TOML);
    const state = new WorkerState(dbPath);
    state.setCursor("jira:platform", "1700000000000");
    state.close();

    const { trackers } = buildOverview(data);
    expect(trackers.mode).toBe("teams");
    expect(trackers.pollIntervalSeconds).toBe(60);
    expect(trackers.sources[0]).toMatchObject({
      team: "platform",
      tracker: "jira",
      cursorSource: "jira:platform",
      cursorValue: "1700000000000",
    });
    expect(typeof trackers.sources[0]?.lastPolledAt).toBe("number");
    expect(trackers.sources[1]).toMatchObject({
      team: "web",
      repo: "web",
      cursorSource: "github:web",
    });
    expect(trackers.sources[1]?.lastPolledAt).toBeUndefined();
  });

  test("remote slugs normalize scp, https, and credentialed remotes", () => {
    expect(remoteSlug("git@github.com:Acme/API.git")).toBe("acme/api");
    expect(remoteSlug("https://token@github.com/acme/web/")).toBe("acme/web");
    expect(remoteSlug("ssh://git@gitlab.example.com/group/sub/proj.git")).toBe("sub/proj");
    expect(remoteSlug("not a url")).toBeNull();
  });

  test("the server routes /api/overview", async () => {
    const server = startDashboardServer({
      port: 0,
      dbPath,
      queueDbPath: dbPath,
      workingDir: workspaceDir,
      workspaceDir,
      logDirs: [],
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/overview`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { harnesses: { entries: unknown[] } };
      expect(body.harnesses.entries).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });
});
