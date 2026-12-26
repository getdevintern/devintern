/**
 * Stats by automation: which runs count, how PRs and delegated tasks are
 * counted once, and the fields of the stats body.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DashboardData, handleStats } from "../src/lib/observability/dashboard-api";
import type { AutomationStats } from "../src/lib/observability/dashboard-automation-stats";
import type { DashboardStats } from "../src/lib/observability/dashboard-stats";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-store";
import type { RunMeta, RunStatus } from "../src/lib/state/run-types";
import { WorkerState } from "../src/lib/state/worker-state";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const REPO = "acme/web";

let dir: string;
let dbPath: string;
let runs: RunStore;
let state: WorkerState;
let queue: InjectedTaskStore;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "automation-stats-"));
  dbPath = join(dir, "queue.db");
  runs = new RunStore(dbPath);
  state = new WorkerState(dbPath);
  queue = new InjectedTaskStore(dbPath);
  db = new Database(dbPath);
});

afterEach(() => {
  db.close();
  queue.close();
  state.close();
  runs.close();
  rmSync(dir, { recursive: true, force: true });
});

interface RunOptions extends Partial<RunMeta> {
  at?: number;
  hours?: number;
  status?: RunStatus;
  cleanStop?: boolean;
}

function run(automationId: string | undefined, options: RunOptions = {}): number {
  const { at = NOW - DAY, hours = 1, status = "succeeded", cleanStop, ...meta } = options;
  const id = runs.createRun({ origin: "scheduled", harness: "claude-code", automationId, ...meta });
  db.run(
    "UPDATE runs SET started_at = ?, finished_at = ?, status = ?, clean_stop = ? WHERE id = ?",
    [at, status === "in_progress" ? null : at + hours * HOUR, status, cleanStop ? 1 : 0, id],
  );
  return id;
}

/** Register a PR and return the fields a run that names it has. */
function pr(prNumber: number, end?: "merged" | "closed"): Partial<RunMeta> {
  const webUrl = `https://github.com/${REPO}/pull/${prNumber}`;
  state.recordAgentChangeRequest({
    provider: "github",
    instanceUrl: "https://github.com",
    projectPath: REPO,
    number: prNumber,
    webUrl,
  });
  if (end) state.markAgentPrClosed(REPO, prNumber, end);
  return { repo: REPO, prNumber, prUrl: webUrl };
}

/** Queue a task the run delegated, as `worker add` inside it does. */
function delegate(taskKey: string, parentRunId?: number): number {
  const { task } = queue.enqueue({
    taskKey,
    repo: "web",
    title: taskKey,
    body: "",
    taskFile: join(dir, `${taskKey}.md`),
    parentRunId,
  });
  return task.id;
}

function record(runId: number, id: number, taskKey: string): void {
  runs.addRunOutputs(runId, [{ kind: "injected_task", id, taskKey }]);
}

function prune(taskKey: string): void {
  db.run("UPDATE injected_tasks SET status = 'done', finished_at = 1 WHERE task_key = ?", [
    taskKey,
  ]);
  expect(queue.pruneSettled(DAY)).toBe(1);
}

function body(window = "7d"): DashboardStats {
  const data = new DashboardData({ dbPath, workspaceDir: dir, workingDir: dir, logDirs: [] });
  const response = handleStats(data, new URLSearchParams({ window }));
  // As it travels over HTTP.
  const wire = JSON.parse(JSON.stringify(response.body)) as { stats: DashboardStats };
  return wire.stats;
}

function only(window?: string): AutomationStats {
  const rows = body(window).automations ?? [];
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("runs", () => {
  test("a row has every count, and rows go by total run time", () => {
    run("quick", { hours: 1 });
    run("quick", { hours: 1, origin: "manual", status: "failed" });
    run("slow", { hours: 5, status: "escalated" });
    expect(body().automations).toEqual([
      {
        id: "slow",
        runs: 1,
        failed: 0,
        escalated: 1,
        prs: 0,
        mergedPrs: 0,
        tasks: 0,
        runMs: 5 * HOUR,
      },
      {
        id: "quick",
        runs: 2,
        failed: 1,
        escalated: 0,
        prs: 0,
        mergedPrs: 0,
        tasks: 0,
        runMs: 2 * HOUR,
      },
    ]);
  });

  test("estimation sweeps, follow-ups, and runs without an automation do not count", () => {
    const opened = pr(1);
    run("nightly", opened);
    run("nightly", { origin: "estimate" });
    for (const origin of ["ci_fix", "auto_merge", "conflict_resolution"] as const) {
      run("nightly", { ...opened, origin });
    }
    run(undefined, { origin: "task" });
    run(undefined, { origin: "manual" });
    expect(only()).toMatchObject({ id: "nightly", runs: 1, prs: 1, runMs: HOUR });
  });

  test("a run in progress counts without run time", () => {
    run("nightly");
    run("nightly", { status: "in_progress" });
    expect(only()).toMatchObject({ runs: 2, failed: 0, runMs: HOUR });
  });

  test("a run interrupted by a clean worker stop is left out, as in the harness rows", () => {
    run("nightly");
    run("nightly", { status: "failed", cleanStop: true });
    run("stopped", { status: "failed", cleanStop: true });
    const stats = body();
    expect(stats.automations).toMatchObject([{ id: "nightly", runs: 1, failed: 0, runMs: HOUR }]);
    expect(stats.byHarness[0]?.runs).toBe(1);
    expect(stats.interruptedByStop).toBe(2);
  });

  test("follows the window, and the field is absent when no automation ran in it", () => {
    const old = run("nightly", { at: NOW - 20 * DAY, ...pr(1, "merged") });
    delegate("local-old", old);
    expect(body("7d")).not.toHaveProperty("automations");
    expect(only("30d")).toMatchObject({ runs: 1, prs: 1, tasks: 1 });
    run("nightly");
    expect(only("7d")).toMatchObject({ runs: 1, prs: 0, tasks: 0 });
    expect(only("all")).toMatchObject({ runs: 2, prs: 1, tasks: 1 });
  });
});

describe("PRs", () => {
  test("two runs on one PR count it once, and only a merge counts as merged", () => {
    const merged = pr(1, "merged");
    run("nightly", merged);
    run("nightly", merged);
    run("nightly", pr(2, "closed"));
    run("nightly", pr(3));
    // Not in the registry: opened, but its state is unknown.
    run("nightly", { prUrl: `https://github.com/${REPO}/pull/4` });
    expect(only()).toMatchObject({ runs: 5, prs: 4, mergedPrs: 1 });
  });

  test("a PR two automations worked on counts for each", () => {
    const shared = pr(1, "merged");
    run("a", shared);
    run("b", shared);
    expect(body().automations).toMatchObject([
      { id: "a", prs: 1, mergedPrs: 1 },
      { id: "b", prs: 1, mergedPrs: 1 },
    ]);
  });
});

describe("tasks", () => {
  test("a task in both sources counts once, and still counts when its queue row is pruned", () => {
    const parent = run("nightly");
    const both = delegate("local-both", parent);
    record(parent, both, "local-both");
    // Added from the run page: only the queue names the run.
    delegate("local-queued", parent);
    expect(only().tasks).toBe(2);
    prune("local-both");
    expect(only().tasks).toBe(2);
  });

  test("a key used again after pruning is another task", () => {
    const first = run("nightly", { at: NOW - 2 * DAY });
    record(first, delegate("local-weekly", first), "local-weekly");
    prune("local-weekly");
    const second = run("nightly");
    record(second, delegate("local-weekly", second), "local-weekly");
    expect(only().tasks).toBe(2);
  });

  test("the queue row decides whose task it is, and other keys are not trusted", () => {
    const parent = run("nightly");
    const other = run("other", { hours: 2 });
    const id = delegate("local-others", other);
    record(parent, id, "local-others");
    record(parent, delegate("local-by-hand"), "local-by-hand");
    record(parent, 999, "PROJ-1");
    runs.addRunOutputs(parent, [{ kind: "tracker_issue", key: "PROJ-2" }]);
    expect(body().automations).toMatchObject([
      { id: "other", tasks: 1 },
      { id: "nightly", tasks: 0 },
    ]);
  });

  test("a database without the task queue still counts recorded tasks", () => {
    record(run("nightly"), 1, "local-recorded");
    db.run("DROP TABLE IF EXISTS injected_tasks");
    expect(only().tasks).toBe(1);
  });
});

test("a failed read costs only this field", () => {
  run("nightly");
  db.run("DROP TABLE run_outputs");
  const stats = body();
  expect(stats).not.toHaveProperty("automations");
  expect(stats.totals.runs).toBe(1);
  expect(stats.shipped?.automationRuns).toBe(1);
});
