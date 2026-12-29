import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { DashboardData, handleRunDetail, handleRuns } from "../src/lib/observability/dashboard-api";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { readRunsDelivered } from "../src/lib/state/run-delivered";
import { RunStore } from "../src/lib/state/run-recorder";
import { actOnRunSuggestion } from "../src/lib/state/run-suggestions";

interface ListedRun {
  id: number;
  delivered?: { tasks?: number; tickets?: number; suggestions?: number };
}

describe("delivered work of listed runs", () => {
  let dir: string;
  let dbPath: string;
  let runs: RunStore;
  let queue: InjectedTaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "run-delivered-"));
    dbPath = join(dir, "queue.db");
    runs = new RunStore(dbPath);
    queue = new InjectedTaskStore(dbPath);
  });
  afterEach(() => {
    queue.close();
    runs.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const newRun = () => runs.createRun({ origin: "scheduled", automationId: "nightly" });

  function enqueue(taskKey: string, parentRunId?: number, store = queue): number {
    const task = { taskKey, repo: "api", title: taskKey, body: "", taskFile: "/t.md" };
    return store.enqueue({ ...task, ...(parentRunId ? { parentRunId } : {}) }).task.id;
  }

  function suggest(runId: number, count: number): void {
    runs.saveSuggestions(
      runId,
      Array.from({ length: count }, (_, index) => ({
        id: `${runId}-${index}`,
        kind: "task" as const,
        title: `Suggestion ${index}`,
        body: "Body",
      })),
    );
  }

  function withData<T>(read: (data: DashboardData) => T, queueDbPath = dbPath): T {
    const data = new DashboardData({ dbPath, queueDbPath, workspaceDir: dir, logDirs: [] });
    try {
      return read(data);
    } finally {
      data.close();
    }
  }

  function listed(queueDbPath?: string): Map<number, ListedRun["delivered"]> {
    return withData((data) => {
      const { runs: rows } = handleRuns(data, new URLSearchParams()).body as { runs: ListedRun[] };
      return new Map(rows.map((row) => [row.id, row.delivered]));
    }, queueDbPath);
  }

  /** Counts of the same work as the run's own page lists it. */
  function onRunPage(id: number) {
    const body = withData((data) => handleRunDetail(data, String(id)).body) as {
      lineage: { spawned: { kind: string }[] };
      suggestions: unknown[];
    };
    const spawned = (kind: string) => body.lineage.spawned.filter((s) => s.kind === kind).length;
    return {
      tasks: spawned("delegated_task"),
      tickets: spawned("tracker_issue"),
      suggestions: body.suggestions.length,
    };
  }

  test("counts tasks of both stores once, tickets, and suggestions whatever their status", () => {
    const busy = newRun();
    const id = enqueue("local-both", busy);
    enqueue("local-queue-only", busy);
    runs.addRunOutputs(busy, [
      { kind: "injected_task", id, taskKey: "local-both" },
      { kind: "injected_task", id: 900, taskKey: "local-pruned" },
      { kind: "tracker_issue", key: "DEV-1" },
      { kind: "tracker_issue", key: "DEV-2" },
    ]);
    suggest(busy, 3);
    const db = new Database(dbPath);
    actOnRunSuggestion(db, busy, `${busy}-0`, { status: "dismissed", actor: "test" });
    db.close();
    const other = newRun();
    suggest(other, 1);

    const delivered = listed();
    expect(delivered.get(busy)).toEqual({ tasks: 3, tickets: 2, suggestions: 3 });
    expect(delivered.get(busy)).toEqual(onRunPage(busy));
    expect(delivered.get(other)).toEqual({ suggestions: 1 });
  });

  test("a run that delivered nothing has no field", () => {
    const quiet = newRun();
    const { runs: rows } = withData((data) => handleRuns(data, new URLSearchParams())).body as {
      runs: ListedRun[];
    };
    expect(rows.map((row) => row.id)).toEqual([quiet]);
    expect(rows[0]).not.toHaveProperty("delivered");
  });

  test("a record cannot claim a tracker key, or a task the queue gives to another run", () => {
    const owner = newRun();
    const owned = enqueue("local-owned", owner);
    const standalone = enqueue("local-standalone");
    const reused = newRun();
    enqueue("local-reused", reused);
    const forger = newRun();
    runs.addRunOutputs(forger, [
      { kind: "injected_task", id: 1, taskKey: "PROJ-1" },
      { kind: "injected_task", id: owned, taskKey: "local-owned" },
      { kind: "injected_task", id: standalone, taskKey: "local-standalone" },
      // The id of a task that is gone, under a key a later task took.
      { kind: "injected_task", id: 900, taskKey: "local-reused" },
    ]);

    const delivered = listed();
    expect(delivered.get(forger)).toBeUndefined();
    expect(onRunPage(forger).tasks).toBe(0);
    expect(delivered.get(owner)).toEqual({ tasks: 1 });
    // The owner need not be on the same page.
    expect(readRunsDelivered(dbPath, dbPath, [forger]).size).toBe(0);
  });

  test("reads the queue from its own database", () => {
    const queueDbPath = join(dir, "workspace.db");
    const workspaceQueue = new InjectedTaskStore(queueDbPath);
    const parent = newRun();
    enqueue("local-elsewhere", parent, workspaceQueue);
    workspaceQueue.close();

    expect(listed(queueDbPath).get(parent)).toEqual({ tasks: 1 });
    expect(listed(join(dir, "missing.db")).get(parent)).toBeUndefined();
  });

  test.each(["injected_tasks", "run_outputs", "run_suggestions"])(
    "a database without %s still lists runs and the other counts",
    (table) => {
      const parent = newRun();
      const id = enqueue("local-a", parent);
      runs.addRunOutputs(parent, [
        { kind: "injected_task", id, taskKey: "local-a" },
        { kind: "tracker_issue", key: "DEV-1" },
      ]);
      suggest(parent, 1);
      const db = new Database(dbPath);
      db.run(`DROP TABLE ${table}`);
      db.close();

      expect(listed().get(parent)).toEqual({
        tasks: 1,
        ...(table === "run_outputs" ? {} : { tickets: 1 }),
        ...(table === "run_suggestions" ? {} : { suggestions: 1 }),
      });
    },
  );

  test("a queue from before parent runs falls back to the outputs records", () => {
    const parent = newRun();
    const id = enqueue("local-a", parent);
    runs.addRunOutputs(parent, [{ kind: "injected_task", id, taskKey: "local-a" }]);
    const db = new Database(dbPath);
    db.run("DROP INDEX idx_injected_tasks_parent_run");
    db.run("ALTER TABLE injected_tasks DROP COLUMN parent_run_id");
    db.close();
    expect(listed().get(parent)).toEqual({ tasks: 1 });
  });
});
