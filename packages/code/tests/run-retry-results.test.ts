import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { DashboardData, handleRunDetail } from "../src/lib/observability/dashboard-api";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunRecord } from "../src/lib/state/run-recorder";
import type { RunRetryAuditEntry } from "../src/lib/state/run-retry";
import {
  attributeRetryResults,
  RETRY_RESULT_WINDOW_MS,
  resolveRetryResults,
  retryResultFilter,
} from "../src/lib/state/run-retry-results";

const T0 = 1_780_000_000_000;

function run(overrides: Partial<RunRecord> & Pick<RunRecord, "id" | "startedAt">): RunRecord {
  return { origin: "task", status: "succeeded", taskKey: "PROJ-1", ...overrides };
}

function entry(
  overrides: Partial<RunRetryAuditEntry> & Pick<RunRetryAuditEntry, "id" | "createdAt">,
): RunRetryAuditEntry {
  return { runId: 1, actor: "local-dashboard", action: "triggered", ...overrides };
}

/** In-memory `listRuns` honoring the filter fields the resolver uses. */
function lister(runs: RunRecord[]) {
  return (filter: { taskKey?: string; automationId?: string; origin?: string; limit: number }) =>
    runs
      .filter(
        (r) =>
          (!filter.taskKey || r.taskKey === filter.taskKey) &&
          (!filter.automationId || r.automationId === filter.automationId) &&
          (!filter.origin || r.origin === filter.origin),
      )
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, filter.limit);
}

describe("retryResultFilter", () => {
  test("task and injected runs match on task key", () => {
    expect(retryResultFilter({ origin: "task", taskKey: "PROJ-1" })).toEqual({
      taskKey: "PROJ-1",
    });
    expect(retryResultFilter({ origin: "local", taskKey: "local-fix-it" })).toEqual({
      taskKey: "local-fix-it",
    });
  });

  test("automation runs match on automation id and manual origin, not the occurrence stem", () => {
    expect(
      retryResultFilter({
        origin: "scheduled",
        taskKey: "2026-08-31t21-00-00-845z",
        automationId: "weekly-cleanup",
      }),
    ).toEqual({ automationId: "weekly-cleanup", origin: "manual" });
  });

  test("runs with nothing to match on resolve no filter", () => {
    expect(retryResultFilter({ origin: "pr_mention" })).toBeNull();
  });
});

describe("resolveRetryResults", () => {
  test("task kind: links the first run of the key started after the retry", () => {
    const original = run({ id: 1, status: "failed", startedAt: T0 - 60_000 });
    const runs = [
      original,
      run({ id: 2, startedAt: T0 + 2_000, status: "deferred", outcomeReason: "usage limit" }),
      run({ id: 3, startedAt: T0 + 90_000 }),
      run({ id: 4, startedAt: T0 + 3_000, taskKey: "OTHER-1" }),
    ];
    const [result] = resolveRetryResults(
      original,
      [entry({ id: 10, createdAt: T0 })],
      lister(runs),
    );
    expect(result.resultRun).toEqual({
      id: 2,
      status: "deferred",
      outcomeReason: "usage limit",
      startedAt: T0 + 2_000,
    });
  });

  test("injected kind: the re-queued row keeps its key", () => {
    const original = run({ id: 1, origin: "local", taskKey: "local-x", startedAt: T0 - 1 });
    const runs = [original, run({ id: 5, origin: "local", taskKey: "local-x", startedAt: T0 + 5 })];
    const [result] = resolveRetryResults(original, [entry({ id: 1, createdAt: T0 })], lister(runs));
    expect(result.resultRun?.id).toBe(5);
  });

  test("automation kind: a scheduled occurrence in the same window is not attributed", () => {
    const original = run({
      id: 1,
      origin: "scheduled",
      automationId: "nightly",
      taskKey: "2026-12-01t00-00-00-000z",
      status: "failed",
      startedAt: T0 - 1_000,
    });
    const runs = [
      original,
      run({
        id: 2,
        origin: "scheduled",
        automationId: "nightly",
        taskKey: "2026-12-02t00-00-00-000z",
        startedAt: T0 + 1_000,
      }),
      run({
        id: 3,
        origin: "manual",
        automationId: "nightly",
        taskKey: "2026-12-02t00-00-05-000z",
        startedAt: T0 + 5_000,
      }),
      run({ id: 4, origin: "manual", automationId: "other", startedAt: T0 + 2_000 }),
    ];
    const [result] = resolveRetryResults(original, [entry({ id: 1, createdAt: T0 })], lister(runs));
    expect(result.resultRun?.id).toBe(3);
  });

  test("two retries close together each claim a distinct run", () => {
    const original = run({ id: 1, status: "failed", startedAt: T0 - 60_000 });
    const runs = [
      original,
      run({ id: 2, startedAt: T0 + 1_000, status: "deferred" }),
      run({ id: 3, startedAt: T0 + 39_000, status: "deferred" }),
    ];
    // Most recent first, as listForRun returns them.
    const audit = [entry({ id: 11, createdAt: T0 + 38_000 }), entry({ id: 10, createdAt: T0 })];
    const results = resolveRetryResults(original, audit, lister(runs));
    expect(results.map((e) => [e.id, e.resultRun?.id])).toEqual([
      [11, 3],
      [10, 2],
    ]);
  });

  test("a second retry whose run has not started yet stays unresolved", () => {
    const original = run({ id: 1, status: "failed", startedAt: T0 - 60_000 });
    const runs = [original, run({ id: 2, startedAt: T0 + 1_000 })];
    const audit = [entry({ id: 11, createdAt: T0 + 500 }), entry({ id: 10, createdAt: T0 })];
    const results = resolveRetryResults(original, audit, lister(runs));
    expect(results.map((e) => e.resultRun?.id)).toEqual([undefined, 2]);
  });

  test("no match: nothing started yet, out of window, or the retried run itself", () => {
    const original = run({ id: 1, status: "failed", startedAt: T0 + 10 });
    const runs = [original, run({ id: 2, startedAt: T0 + RETRY_RESULT_WINDOW_MS + 1 })];
    const [result] = resolveRetryResults(original, [entry({ id: 1, createdAt: T0 })], lister(runs));
    expect(result.resultRun).toBeUndefined();
  });

  test("failed (spawn failure) entries never get a result", () => {
    const original = run({ id: 1, status: "failed", startedAt: T0 - 1 });
    const runs = [original, run({ id: 2, startedAt: T0 + 1 })];
    const results = attributeRetryResults(
      [entry({ id: 1, createdAt: T0, action: "failed" })],
      runs,
      original.id,
    );
    expect(results[0].resultRun).toBeUndefined();
  });
});

describe("DashboardData.getRetryInfo result runs", () => {
  let dir: string;
  let dbPath: string;
  let data: DashboardData;

  beforeEach(() => {
    dir = join(tmpdir(), `retry-results-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, "queue.db");
    data = new DashboardData({ dbPath, workingDir: dir });
  });

  afterEach(() => {
    data.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("embeds the resulting run of each triggered entry", () => {
    const store = new RunStore(dbPath);
    const original = store.createRun({ origin: "task", taskKey: "PROJ-9" });
    store.finishRun(original, "failed", "boom");
    const retried = store.createRun({ origin: "task", taskKey: "PROJ-9" });
    store.finishRun(retried, "deferred", "Agent usage limit reached\nresets at 5pm");
    const startedAt = store.getRun(retried)!.startedAt;
    store.close();

    const audit = data.getRetryAuditStore();
    audit.record({ runId: original, taskKey: "PROJ-9", actor: "a", action: "triggered" });
    audit.record({ runId: original, taskKey: "PROJ-9", actor: "a", action: "failed" });
    // Backdate the triggered entry so it precedes the retried run.
    data.close();
    const db = new Database(dbPath);
    db.run("UPDATE run_retry_audit SET created_at = ? WHERE action = 'triggered'", [startedAt - 1]);
    db.run("UPDATE run_retry_audit SET created_at = ? WHERE action = 'failed'", [startedAt + 1]);
    db.close();

    const info = data.getRetryInfo(original)!;
    expect(info.audit.map((e) => [e.action, e.resultRun?.id, e.resultRun?.status])).toEqual([
      ["failed", undefined, undefined],
      ["triggered", retried, "deferred"],
    ]);
    // GET /api/runs/:id serves the same links.
    const body = handleRunDetail(data, String(original)).body as {
      retry: { audit: { resultRun?: { id: number } }[] };
    };
    expect(body.retry.audit[1].resultRun?.id).toBe(retried);
  });
});
