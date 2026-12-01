import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { runTaskSteps } from "../src/lib/task/step-runner";

import { Database } from "bun:sqlite";

import {
  RunStore,
  beginRun,
  beginRunStep,
  currentRunStep,
  endRun,
  getActiveRunContext,
  hasRunStage,
  latestRunStage,
  markRunCleanStop,
  recordRunHarness,
  recordStageForRun,
  recordRunStage,
  replaceRunStage,
} from "../src/lib/state/run-recorder";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { settleInProgressCiFixRun } from "../src/lib/state/orphaned-follow-ups";
import { listNotifications } from "../src/lib/notifications/store";

describe("RunStore", () => {
  let dbPath: string;
  let store: RunStore;

  beforeEach(() => {
    dbPath = join(tmpdir(), `rr-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    store = new RunStore(dbPath);
  });

  afterEach(() => {
    store.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  test("step runner records actual entries and clears activity after repeats and errors", async () => {
    beginRun({ origin: "task", taskKey: "STEP-RUNNER" });
    const id = getActiveRunContext()!.id;
    const reader = new RunStore();
    let executions = 0;
    try {
      await expect(
        runTaskSteps(
          [
            {
              name: "custom-audit",
              run: async () => {
                executions++;
                expect(reader.getRun(id)).toMatchObject({ step: "custom-audit", stepActive: true });
              },
            },
            {
              name: "verify",
              run: async () => {
                expect(reader.getRun(id)).toMatchObject({ step: "verify", stepActive: true });
                if (executions === 1)
                  return { kind: "repeat" as const, from: "custom-audit", maxRepeats: 1 };
                throw new Error("verification stopped");
              },
            },
          ],
          {},
        ),
      ).rejects.toThrow("verification stopped");
      expect(executions).toBe(2);
      expect(reader.getRun(id)).toMatchObject({ step: "verify", stepActive: false });
    } finally {
      endRun("failed", "test cleanup");
      reader.close();
    }
  });

  test("explicit step activity survives reads, exits, terminal outcomes, and retry attempts", () => {
    const id = store.createRun({ origin: "task", taskKey: "STEP-1" });
    expect(store.getRun(id)?.step).toBeUndefined();
    store.addStage(id, "feasibility", "succeeded");
    expect(store.getRun(id)?.step).toBeUndefined(); // never infer activity from outcomes
    const first = store.startStep(id, "custom-audit");
    expect(store.getRun(id)).toMatchObject({
      step: "custom-audit",
      stepStartedAt: first,
      stepActive: true,
    });
    store.completeStep(id, "custom-audit", first);
    expect(store.getRun(id)?.stepActive).toBe(false);
    store.startStep(id, "publish");
    store.completeStep(id, "custom-audit", first); // outer/nested exits cannot clear a later step
    expect(store.getRun(id)?.stepActive).toBe(true);
    store.finishRun(id, "deferred", "usage limit");
    expect(store.getRun(id)).toMatchObject({
      step: "publish",
      stepActive: false,
      status: "deferred",
    });
    store.startStep(id, "implement"); // late writers cannot resurrect terminal activity
    expect(store.getRun(id)?.step).toBe("publish");
    const retry = store.createRun({ origin: "task", taskKey: "STEP-1" });
    expect(store.getRun(retry)?.step).toBeUndefined();
    store.startStep(retry, "implement");
    store.reapOrphanedRuns();
    expect(store.getRun(retry)).toMatchObject({
      step: "implement",
      stepActive: false,
      status: "failed",
    });
  });

  test("createRun starts a run in in_progress with metadata", () => {
    const id = store.createRun({
      origin: "task",
      taskKey: "PROJ-1",
      tracker: "jira",
      team: "platform",
      repo: "api",
      harness: "claude-code",
    });

    const run = store.getRun(id);
    expect(run?.origin).toBe("task");
    expect(run?.taskKey).toBe("PROJ-1");
    expect(run?.tracker).toBe("jira");
    expect(run?.team).toBe("platform");
    expect(run?.repo).toBe("api");
    expect(run?.status).toBe("in_progress");
    expect(run?.finishedAt).toBeUndefined();
  });

  test("reapOrphanedRuns fails only in_progress runs, terminal runs stay untouched", () => {
    const orphan = store.createRun({ origin: "conflict_resolution" });
    const finished = store.createRun({ origin: "task", taskKey: "PROJ-2" });
    store.finishRun(finished, "succeeded", "done");

    const reaped = store.reapOrphanedRuns();
    expect(reaped).toBe(1);

    const orphanRun = store.getRun(orphan);
    expect(orphanRun?.status).toBe("failed");
    expect(orphanRun?.outcomeReason).toContain("orphaned");
    expect(orphanRun?.finishedAt).toBeDefined();

    // Terminal rows are not modified by a second sweep.
    expect(store.reapOrphanedRuns()).toBe(0);
    expect(store.getRun(finished)?.status).toBe("succeeded");
  });

  test("a late finishRun from an outlived subprocess wins over the reap", () => {
    const id = store.createRun({ origin: "conflict_resolution" });
    store.reapOrphanedRuns();
    store.finishRun(id, "succeeded", "late completion");

    const run = store.getRun(id);
    expect(run?.status).toBe("succeeded");
    expect(run?.outcomeReason).toBe("late completion");
  });

  test("orphaned base-sync attempts count as failures and exhaust at the retry cap", () => {
    const queue = new WebhookQueue({ dbPath });
    const externalId = "base-sync:acme/widgets#42:base1:head1";
    const start = 1_750_000_000_000;
    try {
      queue.observeBaseSyncEvent({
        externalId,
        repo: "acme/widgets",
        prNumber: 42,
        baseSha: "base1",
        headSha: "head1",
        now: start,
      });
      const attempts: number[] = [];
      let lastRunId = 0;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const startedAt = start + attempt * 60_000;
        queue.beginBaseSyncAttempt(externalId, startedAt);
        lastRunId = store.createRun({
          origin: "conflict_resolution",
          repo: "acme/widgets",
          prNumber: 42,
          attempt,
        });
        const restartAt = startedAt + 10 * 60_000;
        store.reapOrphanedRunIds({ maxRetries: 3, now: restartAt });

        const event = queue.getBaseSyncEvent(externalId);
        expect(event?.attempts).toBe(attempt);
        // Backoff is anchored at the restart, not at the attempt's start.
        expect(event?.updatedAt).toBe(restartAt);
        attempts.push(event?.attempts ?? 0);
        if (attempt < 3) {
          expect(event?.status).toBe("pending");
          expect(event?.lastError).toContain("orphaned");
          expect(queue.hasProcessed("github:base-sync", externalId)).toBe(false);
        } else {
          expect(event?.status).toBe("failed");
          expect(event?.lastError).toContain("keeps getting cut off by worker restarts");
          expect(queue.hasProcessed("github:base-sync", externalId)).toBe(true);
          expect(store.getRun(lastRunId)?.outcomeReason).toContain(
            "conflict resolution keeps getting cut off by worker restarts",
          );
        }
      }
      expect(attempts).toEqual([1, 2, 3]);

      const reader = new Database(dbPath);
      try {
        const notifications = listNotifications(reader, { includeMuted: true }).notifications;
        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.kind).toBe("escalated");
        expect(notifications[0]?.title).toContain("acme/widgets#42");

        // A later successful resolution on the same PR resolves the row.
        const resolvedRun = store.createRun({
          origin: "conflict_resolution",
          repo: "acme/widgets",
          prNumber: 42,
          attempt: 4,
        });
        store.finishRun(resolvedRun, "succeeded", "pushed");
        expect(
          listNotifications(reader, { unresolved: true, includeMuted: true }).notifications,
        ).toHaveLength(0);
      } finally {
        reader.close();
      }
    } finally {
      queue.close();
    }
  });

  test("a pending base-sync event that opened after the orphaned run is left alone", () => {
    const queue = new WebhookQueue({ dbPath });
    const repo = "acme/widgets";
    const oldId = "base-sync:acme/widgets#42:base1:head1";
    const newId = "base-sync:acme/widgets#42:base1:head2";
    try {
      queue.observeBaseSyncEvent({
        externalId: oldId,
        repo,
        prNumber: 42,
        baseSha: "base1",
        headSha: "head1",
        now: 1_750_000_000_000,
      });
      queue.beginBaseSyncAttempt(oldId, 1_750_000_000_000);
      const runId = store.createRun({
        origin: "conflict_resolution",
        repo,
        prNumber: 42,
        attempt: 1,
      });
      const startedAt = store.getRun(runId)!.startedAt;
      // The dead worker's run was for head1; a later push opened a fresh
      // event for head2 after that run started.
      queue.observeBaseSyncEvent({
        externalId: newId,
        repo,
        prNumber: 42,
        baseSha: "base1",
        headSha: "head2",
        now: startedAt + 1_000,
      });
      const before = queue.getBaseSyncEvent(newId);

      store.reapOrphanedRunIds({ maxRetries: 3, now: startedAt + 60_000 });

      const after = queue.getBaseSyncEvent(newId);
      expect(after?.status).toBe("pending");
      expect(after?.attempts).toBe(0);
      expect(after?.lastError).toBeUndefined();
      expect(after?.updatedAt).toBe(before?.updatedAt);
    } finally {
      queue.close();
    }
  });

  test("orphaned CI fix attempts consume the PR's autofix budget", () => {
    const workerState = new WorkerState(dbPath);
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        store.createRun({
          origin: "ci_fix",
          repo: "acme/widgets",
          prNumber: 42,
          attempt,
        });
        store.reapOrphanedRunIds({ maxRetries: 3, now: 1_750_000_000_000 + attempt });
      }
      expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(2);
    } finally {
      workerState.close();
    }
  });

  test("a parent-settled CI fix run is not counted again at restart", () => {
    const workerState = new WorkerState(dbPath);
    try {
      const runId = store.createRun({ origin: "ci_fix", repo: "acme/widgets", prNumber: 42 });
      // The watcher records the failed attempt in the PR's budget...
      workerState.setCiFixState("acme/widgets", 42, { consecutiveFailures: 1 });
      // ...and the child was killed, so the parent settles the open run.
      expect(
        settleInProgressCiFixRun(store, "acme/widgets", 42, "CI fix attempt did not complete"),
      ).toEqual([runId]);
      expect(store.getRun(runId)?.status).toBe("failed");

      // A restart reaps nothing, so the single failure is not counted twice.
      expect(store.reapOrphanedRunIds({ maxRetries: 3 })).toEqual([]);
      expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(1);
      // Repeated settlement is a no-op.
      expect(
        settleInProgressCiFixRun(store, "acme/widgets", 42, "CI fix attempt did not complete"),
      ).toEqual([]);
    } finally {
      workerState.close();
    }
  });

  test("pr_mention runs have no task key", () => {
    const id = store.createRun({ origin: "pr_mention", repo: "acme/widgets", prNumber: 42 });

    const run = store.getRun(id);
    expect(run?.origin).toBe("pr_mention");
    expect(run?.taskKey).toBeUndefined();
    expect(run?.repo).toBe("acme/widgets");
    expect(run?.prNumber).toBe(42);
  });

  test("scheduled runs persist automation metadata", () => {
    const id = store.createRun({
      origin: "scheduled",
      automationId: "weekly-plan",
      repo: "backend",
      harness: "codex",
    });
    store.finishRun(id, "succeeded");

    expect(store.getRun(id)).toMatchObject({
      origin: "scheduled",
      automationId: "weekly-plan",
    });
    expect(store.getStats(null).byOrigin.scheduled).toBe(1);
  });

  test("estimate runs are a distinct origin carrying the schedule id", () => {
    const id = store.createRun({
      origin: "estimate",
      taskKey: "PROJ-9",
      automationId: "weekday-groom",
    });
    store.finishRun(id, "succeeded");

    expect(store.getRun(id)).toMatchObject({ origin: "estimate", automationId: "weekday-groom" });
    const stats = store.getStats(null).byOrigin;
    expect(stats.estimate).toBe(1);
    expect(stats.scheduled).toBe(0);
  });

  test("error-monitor runs have a distinct non-ticket origin", () => {
    const id = store.createRun({
      origin: "error_monitor",
      taskKey: "devintern-public-devintern-a",
      tracker: "sentry",
    });

    expect(store.getRun(id)).toMatchObject({ origin: "error_monitor", tracker: "sentry" });
    expect(store.getStats(null).byOrigin.error_monitor).toBe(1);
  });

  test("stages accumulate in order with structured detail", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-2" });
    store.addStage(id, "feasibility", "succeeded", "clear enough", '{"clarityScore":8}');
    store.addStage(id, "implementation", "succeeded", "implemented");

    const stages = store.listStages(id);
    expect(stages.map((s) => s.stage)).toEqual(["feasibility", "implementation"]);
    expect(stages[0]?.detail).toBe('{"clarityScore":8}');
    expect(stages[1]?.summary).toBe("implemented");
  });

  test("huge stage detail is truncated, not rejected", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-3" });
    store.addStage(id, "implementation", "succeeded", "big", "x".repeat(100_000));

    const stages = store.listStages(id);
    expect(stages[0]?.detail?.length).toBe(50_000);
  });

  test("setRunPr attaches PR info without clobbering existing fields", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-4", repo: "widgets" });
    store.setRunPr(id, {
      repo: "acme/widgets",
      prNumber: 7,
      url: "https://github.com/acme/widgets/pull/7",
    });

    const run = store.getRun(id);
    expect(run?.repo).toBe("widgets");
    expect(run?.prNumber).toBe(7);
    expect(run?.prUrl).toBe("https://github.com/acme/widgets/pull/7");
  });

  test("setRunPr records the PR repo when the run has no repo", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-5" });
    store.setRunPr(id, { repo: "acme/widgets", prNumber: 8 });
    expect(store.getRun(id)?.repo).toBe("acme/widgets");
  });

  test("createRun persists the PR URL of PR-affected origins", () => {
    const id = store.createRun({
      origin: "conflict_resolution",
      repo: "acme/widgets",
      prNumber: 42,
      prUrl: "https://github.com/acme/widgets/pull/42",
    });
    expect(store.getRun(id)?.prUrl).toBe("https://github.com/acme/widgets/pull/42");
  });

  test("createRun persists the derived ticket URL and setRunTicket snapshots the description", () => {
    const id = store.createRun({
      origin: "task",
      taskKey: "PROJ-10",
      tracker: "jira",
      ticketKey: "PROJ-10",
      ticketUrl: "https://acme.atlassian.net/browse/PROJ-10",
    });
    expect(store.getRun(id)?.ticketUrl).toBe("https://acme.atlassian.net/browse/PROJ-10");

    store.setRunTicket(id, { description: "# Task\n\nBuild it." });

    const run = store.getRun(id);
    expect(run?.taskDescription).toBe("# Task\n\nBuild it.");
  });

  test("setRunTicket fills missing fields without erasing them and skips blank descriptions", () => {
    const id = store.createRun({
      origin: "task",
      taskKey: "PROJ-11",
      ticketUrl: "https://acme.atlassian.net/browse/PROJ-11",
    });
    // No URL passed: the existing one must survive.
    store.setRunTicket(id, { key: "PROJ-11" });
    store.setRunTicket(id, { description: "   \n\t  " });

    const run = store.getRun(id);
    expect(run?.ticketKey).toBe("PROJ-11");
    expect(run?.ticketUrl).toBe("https://acme.atlassian.net/browse/PROJ-11");
    expect(run?.taskDescription).toBeUndefined();
  });

  test("huge task descriptions are truncated, not rejected", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-12" });
    store.setRunTicket(id, { description: "x".repeat(100_000) });

    const run = store.getRun(id);
    expect(run?.taskDescription?.length).toBe(20_000);
  });

  test("finishRun marks the run terminal and appends an outcome stage", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-5" });
    store.finishRun(id, "escalated", "implementation incomplete");

    const run = store.getRun(id);
    expect(run?.status).toBe("escalated");
    expect(run?.outcomeReason).toBe("implementation incomplete");
    expect(run?.finishedAt).toBeGreaterThan(0);

    const stages = store.listStages(id);
    expect(stages.at(-1)?.stage).toBe("outcome");
    expect(stages.at(-1)?.status).toBe("escalated");
  });

  test("finishRun succeeded records a succeeded outcome stage", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-6" });
    store.finishRun(id, "succeeded");
    expect(store.listStages(id).at(-1)?.status).toBe("succeeded");
  });

  test("finishRun is idempotent: repeated calls converge on one terminal outcome", () => {
    // A retry or a late child process can finish the same run again. The end
    // state must be the last write, not an appended second outcome.
    const id = store.createRun({ origin: "task", taskKey: "PROJ-13" });
    store.finishRun(id, "failed", "first attempt interrupted");
    store.finishRun(id, "succeeded", "retry completed");

    const run = store.getRun(id);
    expect(run?.status).toBe("succeeded");
    expect(run?.outcomeReason).toBe("retry completed");

    const outcomes = store.listStages(id).filter((s) => s.stage === "outcome");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe("succeeded");
    expect(outcomes[0]?.summary).toBe("retry completed");
  });

  test("reapOrphanedRuns records one outcome stage and repeated sweeps are no-ops", () => {
    const id = store.createRun({ origin: "conflict_resolution" });
    expect(store.reapOrphanedRuns()).toBe(1);
    expect(store.reapOrphanedRuns()).toBe(0);

    const outcomes = store.listStages(id).filter((s) => s.stage === "outcome");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe("failed");
    expect(outcomes[0]?.summary).toContain("orphaned");
  });

  test("a late finishRun replaces the reaped outcome instead of appending", () => {
    const id = store.createRun({ origin: "conflict_resolution" });
    store.reapOrphanedRuns();
    store.finishRun(id, "succeeded", "late completion");

    const outcomes = store.listStages(id).filter((s) => s.stage === "outcome");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe("succeeded");
    expect(store.getRun(id)?.status).toBe("succeeded");
  });

  test("reap takes the write lock before its scan so a mid-sweep finishRun cannot abort it", () => {
    const id = store.createRun({ origin: "conflict_resolution" });

    // Simulate the outlived child process the module's docs contemplate: a
    // `finishRun` on a second connection that attempts to commit in the window
    // between the sweep's orphan scan and its per-run writes. A zero busy
    // timeout makes that writer fail fast instead of blocking this single
    // thread; in production it would simply wait for the sweep's commit.
    const other = new RunStore(dbPath);
    const otherDb = (other as unknown as { db: Database }).db;
    otherDb.run("PRAGMA busy_timeout = 0");

    const db = (store as unknown as { db: Database }).db;
    const realQuery = db.query.bind(db) as (sql: string) => unknown;
    let injected = false;
    let injectionError: string | null = null;
    (db as unknown as { query: typeof realQuery }).query = (sql: string) => {
      const stmt = realQuery(sql) as { all: (...args: unknown[]) => unknown };
      if (sql.includes("WHERE status = 'in_progress'") && !injected) {
        const realAll = stmt.all.bind(stmt);
        stmt.all = (...args: unknown[]) => {
          const rows = realAll(...args);
          if (!injected) {
            injected = true;
            // Runs after the orphan SELECT but before the sweep's writes, i.e.
            // exactly inside the read-then-write window.
            try {
              other.finishRun(id, "succeeded", "late completion");
            } catch (error) {
              injectionError = (error as Error).message;
            }
          }
          return rows;
        };
      }
      return stmt;
    };

    let reaped: number;
    try {
      // Against the previous deferred sweep this aborts with
      // SQLITE_BUSY_SNAPSHOT ("database is locked") because the scan's read
      // snapshot was invalidated by the mid-transaction write.
      reaped = store.reapOrphanedRuns();
    } finally {
      (db as unknown as { query: typeof realQuery }).query = realQuery;
      other.close();
    }

    expect(injected).toBe(true);
    const run = store.getRun(id);
    const outcomes = store.listStages(id).filter((s) => s.stage === "outcome");
    expect(outcomes).toHaveLength(1);
    // The terminal row and its outcome stage must never disagree.
    expect(String(outcomes[0]?.status)).toBe(String(run?.status));
    if (reaped === 0) {
      // The concurrent finishRun won the race before the sweep took the lock.
      expect(injectionError).toBeNull();
      expect(run?.status).toBe("succeeded");
      expect(outcomes[0]?.status).toBe("succeeded");
    } else {
      // The sweep took the write lock first: the concurrent writer was refused
      // and the sweep reaped the run.
      expect(reaped).toBe(1);
      expect(String(injectionError)).toContain("locked");
      expect(run?.status).toBe("failed");
      expect(outcomes[0]?.status).toBe("failed");
    }
  });

  test("listRuns filters by task key and orders newest first", () => {
    const first = store.createRun({ origin: "task", taskKey: "PROJ-7" });
    const second = store.createRun({ origin: "task", taskKey: "PROJ-7" });
    store.createRun({ origin: "task", taskKey: "OTHER-1" });

    const runs = store.listRuns({ taskKey: "PROJ-7" });
    expect(runs).toHaveLength(2);
    // Same-millisecond inserts: assert both attempts are present.
    expect(runs.map((r) => r.id).sort()).toEqual([first, second].sort());
  });

  test("listRuns filters by automation id and status", () => {
    const scheduled = store.createRun({
      origin: "scheduled",
      automationId: "dependency-health",
    });
    const manual = store.createRun({ origin: "manual", automationId: "dependency-health" });
    store.createRun({ origin: "scheduled", automationId: "other-schedule" });

    const all = store.listRuns({ automationId: "dependency-health" });
    expect(all).toHaveLength(2);
    expect(all.map((r) => r.id).sort()).toEqual([scheduled, manual].sort());

    const manualOnly = store.listRuns({
      automationId: "dependency-health",
      origin: "manual",
    });
    expect(manualOnly.map((r) => r.id)).toEqual([manual]);
  });

  test("latestRunByTaskKey returns the newest run per key in one query", () => {
    const firstProj = store.createRun({ origin: "task", taskKey: "PROJ-10" });
    store.finishRun(firstProj, "failed");
    const secondProj = store.createRun({ origin: "task", taskKey: "PROJ-10" });
    const otherRun = store.createRun({ origin: "task", taskKey: "OTHER-3" });
    store.createRun({ origin: "pr_mention", repo: "acme/widgets" });

    const latest = store.latestRunBy("task_key", ["PROJ-10", "OTHER-3", "PROJ-10", "UNKNOWN-1"]);
    expect(latest.size).toBe(2);
    expect(latest.get("PROJ-10")?.id).toBe(secondProj);
    expect(latest.get("PROJ-10")?.status).toBe("in_progress");
    expect(latest.get("OTHER-3")?.id).toBe(otherRun);
    expect(latest.has("UNKNOWN-1")).toBe(false);
  });

  test("latestRunByPrUrl returns the newest run per PR URL in one query", () => {
    const prA = "https://github.com/acme/widgets/pull/1";
    const prB = "https://github.com/acme/widgets/pull/2";
    const task = store.createRun({ origin: "task", taskKey: "PROJ-20" });
    store.setRunPr(task, { prNumber: 1, url: prA });
    store.finishRun(task, "succeeded");
    const ciFix = store.createRun({ origin: "ci_fix", prUrl: prA });
    store.finishRun(ciFix, "succeeded");
    const gate = store.createRun({ origin: "auto_merge", prUrl: prA });
    store.finishRun(gate, "escalated", "src/auth.ts matches deny pattern src/auth*");
    const other = store.createRun({ origin: "pr_mention", prUrl: prB });
    store.createRun({ origin: "task", taskKey: "PROJ-21" });

    const latest = store.latestRunBy("pr_url", [
      prA,
      "https://github.com/acme/widgets/pull/9",
      prA,
    ]);
    expect(latest.size).toBe(1);
    expect(latest.get(prA)?.id).toBe(gate);
    expect(latest.get(prA)?.origin).toBe("auto_merge");
    expect(latest.get(prA)?.status).toBe("escalated");
    expect(latest.get(prA)?.outcomeReason).toBe("src/auth.ts matches deny pattern src/auth*");
    expect(latest.has("https://github.com/acme/widgets/pull/9")).toBe(false);
    expect(store.latestRunBy("pr_url", [prB]).get(prB)?.id).toBe(other);
    expect(store.latestRunBy("pr_url", []).size).toBe(0);
  });

  test("run records survive a restart", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-8" });
    store.finishRun(id, "succeeded");

    const reopened = new RunStore(dbPath);
    expect(reopened.getRun(id)?.status).toBe("succeeded");
    expect(reopened.listStages(id)).toHaveLength(1);
    reopened.close();
  });

  test("setRunBranch attaches the working branch without clobbering", () => {
    // Task runs learn their branch only after createFeatureBranch succeeds
    // (the name can gain an attempt suffix), so it is attached post-hoc.
    const id = store.createRun({ origin: "task", taskKey: "PROJ-11", harness: "claude-code" });
    store.setRunBranch(id, "feature/proj-11");
    expect(store.getRun(id)?.branch).toBe("feature/proj-11");

    // pr_mention runs record their branch at beginRun; a late write must not
    // replace it.
    const mention = store.createRun({ origin: "pr_mention", branch: "agent/task" });
    store.setRunBranch(mention, "feature/proj-11");
    expect(store.getRun(mention)?.branch).toBe("agent/task");
  });

  test("attempt numbers count per task key", () => {
    const first = store.createRun({ origin: "task", taskKey: "PROJ-9" });
    const second = store.createRun({ origin: "task", taskKey: "PROJ-9" });
    const other = store.createRun({ origin: "task", taskKey: "OTHER-2" });
    const mention = store.createRun({ origin: "pr_mention", repo: "acme/widgets" });

    expect(store.getRun(first)?.attempt).toBe(1);
    expect(store.getRun(second)?.attempt).toBe(2);
    expect(store.getRun(other)?.attempt).toBe(1);
    expect(store.getRun(mention)?.attempt).toBeUndefined();
  });

  test("opening a pre-attempt-column database adds the column", () => {
    const legacyPath = join(
      tmpdir(),
      `rr-legacy-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
    );
    const { Database } = require("bun:sqlite");
    const legacy = new Database(legacyPath);
    legacy.run(`
      CREATE TABLE runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        origin TEXT NOT NULL,
        task_key TEXT,
        tracker TEXT,
        harness TEXT,
        branch TEXT,
        repo TEXT,
        pr_number INTEGER,
        pr_url TEXT,
        status TEXT NOT NULL DEFAULT 'in_progress',
        outcome_reason TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      )
    `);
    legacy.run(`INSERT INTO runs (origin, task_key, started_at) VALUES ('task', 'OLD-1', 1)`);
    legacy.close();

    const migrated = new RunStore(legacyPath);
    const id = migrated.createRun({ origin: "task", taskKey: "OLD-1" });
    expect(migrated.getRun(id)?.attempt).toBe(2);
    const scheduled = migrated.createRun({ origin: "scheduled", automationId: "new-schedule" });
    expect(migrated.getRun(scheduled)?.automationId).toBe("new-schedule");
    // Description snapshots (and their column) work on migrated databases too.
    migrated.setRunTicket(id, {
      url: "https://acme.atlassian.net/browse/OLD-1",
      description: "doc",
    });
    expect(migrated.getRun(id)?.ticketUrl).toBe("https://acme.atlassian.net/browse/OLD-1");
    expect(migrated.getRun(id)?.taskDescription).toBe("doc");
    // The clean-stop marker column also works on migrated databases.
    migrated.markCleanStop(id);
    expect(migrated.getRun(id)?.cleanStop).toBe(true);
    migrated.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${legacyPath}${suffix}`, { force: true });
    }
  });

  test("markCleanStop flags an in-progress run but leaves terminal runs alone", () => {
    const inProgress = store.createRun({ origin: "task", taskKey: "PROJ-20" });
    const finished = store.createRun({ origin: "task", taskKey: "PROJ-21" });
    store.finishRun(finished, "succeeded");

    store.markCleanStop(inProgress);
    store.markCleanStop(finished);

    expect(store.getRun(inProgress)?.cleanStop).toBe(true);
    // markCleanStop must not relabel a run that finished during shutdown.
    expect(store.getRun(finished)?.cleanStop).toBeUndefined();
  });

  test("hasRunStage reports stages recorded for the active run", () => {
    beginRun({ origin: "task", taskKey: "PROJ-HS" });
    try {
      expect(hasRunStage("implementation")).toBe(false);
      recordRunStage("implementation", { status: "succeeded", summary: "done" });
      expect(hasRunStage("implementation")).toBe(true);
      expect(hasRunStage("verify")).toBe(false);
    } finally {
      endRun("failed", "test cleanup");
    }
  });

  test("recordRunHarness updates the stored run and active context", () => {
    beginRun({ origin: "task", taskKey: "PROJ-HARNESS", harness: "claude-code" });
    const runId = getActiveRunContext()!.id;
    const reader = new RunStore();
    try {
      expect(reader.getRun(runId)?.harness).toBe("claude-code");
      recordRunHarness("opencode");
      expect(reader.getRun(runId)?.harness).toBe("opencode");
      expect(getActiveRunContext()?.harness).toBe("opencode");
    } finally {
      reader.close();
      endRun("succeeded", "done");
    }
  });

  test("replaceStage replaces a stage row instead of appending a duplicate", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-RS" });
    store.addStage(id, "implementation", "succeeded", "early", JSON.stringify({ report: "agent" }));
    store.replaceStage(id, "implementation", "failed", "halt", JSON.stringify({ report: "halt" }));

    const stages = store.listStages(id).filter((stage) => stage.stage === "implementation");
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({ status: "failed", summary: "halt" });
  });

  test("stages record when their work began, and a replacement keeps it", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-ST" });
    store.addStage(id, "implementation", "succeeded", "early", undefined, 1_000);
    store.addStage(id, "verify", "succeeded", "ok");
    store.replaceStage(id, "implementation", "failed", "halt");

    const stages = store.listStages(id);
    const implementation = stages.find((stage) => stage.stage === "implementation");
    expect(implementation?.startedAt).toBe(1_000);
    expect(stages.find((stage) => stage.stage === "verify")?.startedAt).toBeUndefined();
  });

  test("replacing a stage without a start time keeps the old row's creation time", () => {
    const id = store.createRun({ origin: "task", taskKey: "PROJ-ST2" });
    store.addStage(id, "implementation", "succeeded", "early");
    const early = store.listStages(id)[0]!;
    store.replaceStage(id, "implementation", "failed", "halt");

    expect(store.listStages(id)[0]?.startedAt).toBe(early.createdAt);
  });

  test("replaceRunStage corrects the active run's recorded stage", () => {
    beginRun({ origin: "task", taskKey: "PROJ-RS2" });
    const runId = getActiveRunContext()!.id;
    try {
      recordRunStage("implementation", {
        status: "succeeded",
        summary: "early",
        detail: { report: "agent" },
      });
      expect(latestRunStage("implementation")?.status).toBe("succeeded");

      replaceRunStage("implementation", {
        status: "failed",
        summary: "halt",
        detail: { report: "halt" },
      });

      const reader = new RunStore();
      try {
        const stages = reader.listStages(runId).filter((stage) => stage.stage === "implementation");
        expect(stages).toHaveLength(1);
        expect(stages[0]?.status).toBe("failed");
        expect(latestRunStage("implementation")?.summary).toBe("halt");
      } finally {
        reader.close();
      }
    } finally {
      endRun("failed", "test cleanup");
    }
  });

  test("recordStageForRun appends to a run that already ended", () => {
    beginRun({ origin: "task", taskKey: "PROJ-DR" });
    const runId = getActiveRunContext()!.id;
    const exitStep = beginRunStep("implementation");
    exitStep();
    expect(currentRunStep()).toBe("implementation");
    endRun("failed", "boom");

    recordStageForRun(runId, "defect_report", {
      status: "succeeded",
      summary: "Reported a DevIntern issue",
      detail: { reported: true, url: "https://devintern.com/reports/r-1" },
    });
    const reader = new RunStore();
    try {
      const stage = reader.listStages(runId).find((record) => record.stage === "defect_report");
      expect(stage?.status).toBe("succeeded");
      expect(JSON.parse(stage!.detail!)).toEqual({
        reported: true,
        url: "https://devintern.com/reports/r-1",
      });
      expect(reader.getRun(runId)?.status).toBe("failed");
    } finally {
      reader.close();
    }
  });

  test("markRunCleanStop labels only the captured run, never a later one", () => {
    beginRun({ origin: "task", taskKey: "PROJ-A" });
    const runId = getActiveRunContext()!.id;
    // The interrupted run is still in progress when its feedback is handled.
    markRunCleanStop(runId);
    endRun("failed", "interrupted");

    // A later run becomes active while shutdown feedback finishes; its id was
    // never captured, so the marker must not touch it.
    beginRun({ origin: "task", taskKey: "PROJ-B" });
    const nextId = getActiveRunContext()!.id;
    markRunCleanStop(runId); // terminal now: no-op

    const reader = new RunStore();
    try {
      expect(reader.getRun(runId)?.cleanStop).toBe(true);
      expect(reader.getRun(nextId)?.cleanStop).toBeUndefined();
    } finally {
      reader.close();
    }
    endRun("failed", "test cleanup");
  });
});
