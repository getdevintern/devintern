import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  DEFAULT_ORPHAN_MAX_AGE_MS,
  ORPHANED_RUN_REASON,
  defaultProjectKeyFor,
  recoverOrphanedTaskRuns,
  resolveStatusName,
} from "../src/lib/worker/orphan-recovery";
import { reportTaskFailure } from "../src/lib/task/failure-feedback";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunRecord } from "../src/lib/state/run-recorder";
import { RetryStateStore, hashDescription, retryStateKey } from "../src/lib/state/retry-state";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import type { Task, TaskTrackerCommentContent } from "../src/types/task-tracker";

describe("recoverOrphanedTaskRuns", () => {
  let dbPath: string;
  let store: RunStore;
  let retryStore: RetryStateStore;
  let posted: Array<{ key: string; body: string }> = [];
  let transitions: Array<{ key: string; status: string }> = [];
  let tasksByKey: Record<string, Task> = {};
  let getTaskFailures: Record<string, boolean> = {};

  function ticket(key: string, status: string): Task {
    return {
      key,
      summary: `Summary of ${key}`,
      issueType: "Task",
      status,
      reporter: "Alice",
      created: "",
      updated: "",
      labels: [],
      components: [],
      fixVersions: [],
      raw: null,
    };
  }

  function fakeTracker(): TaskTrackerClient {
    return {
      getTask: async (key: string) => {
        if (getTaskFailures[key]) {
          throw new Error("tracker down");
        }
        return tasksByKey[key] ?? ticket(key, "In Progress");
      },
      postComment: async (key: string, content: TaskTrackerCommentContent) => {
        posted.push({ key, body: content.body });
      },
      transitionStatus: async (key: string, status: string) => {
        transitions.push({ key, status });
      },
      extractDescriptionText: (t: Task): string => `description of ${t.summary}`,
    } as unknown as TaskTrackerClient;
  }

  interface RecoveryOptions {
    inProgressStatus?: string;
    todoStatus?: string | null;
    tracker?: TaskTrackerClient | null;
    now?: number;
    maxAgeMs?: number;
    branchExists?: (branch: string, run: RunRecord) => boolean;
    hasLandedCommits?: (branch: string, run: RunRecord) => boolean;
  }

  function recover({
    inProgressStatus = "In Progress",
    todoStatus = "To Do",
    tracker = fakeTracker() as TaskTrackerClient | null,
    now = Date.now(),
    maxAgeMs = DEFAULT_ORPHAN_MAX_AGE_MS,
    branchExists,
    hasLandedCommits,
  }: RecoveryOptions = {}) {
    return recoverOrphanedTaskRuns({
      runStore: store,
      tracker: tracker ?? undefined,
      trackerType: "jira",
      getInProgressStatus: () => inProgressStatus,
      getTodoStatus: () => todoStatus,
      recordAttempt: (key, type, description) =>
        retryStore.recordIncompleteAttempt(key, type, description),
      maxAgeMs,
      now,
      ...(branchExists ? { branchExists } : {}),
      ...(hasLandedCommits ? { hasLandedCommits } : {}),
      log: () => {},
      warn: () => {},
    });
  }

  beforeEach(() => {
    dbPath = join(tmpdir(), `orphan-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    store = new RunStore(dbPath);
    retryStore = new RetryStateStore(dbPath);
    posted = [];
    transitions = [];
    tasksByKey = {};
    getTaskFailures = {};
  });

  afterEach(() => {
    store.close();
    retryStore.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  test("crash mid-run: recovery on next start requeues the ticket and records the attempt", async () => {
    // Simulate a crash between the transition to In Progress and completion:
    // the previous process recorded an in-progress run and died.
    const crashed = new RunStore(dbPath);
    crashed.createRun({ origin: "task", taskKey: "PROJ-1", tracker: "jira" });
    crashed.close();

    const result = await recover();

    expect(result.reaped).toBe(1);
    expect(result.recovered).toBe(1);
    expect(result.skipped).toBe(0);

    // The orphaned run is marked failed with the crash reason.
    const run = new RunStore(dbPath).listRuns({ taskKey: "PROJ-1" })[0];
    expect(run?.status).toBe("failed");
    expect(run?.outcomeReason).toContain("orphaned");
    expect(run?.finishedAt).toBeGreaterThan(0);

    // The ticket got the failure comment and moved back to To Do.
    expect(posted).toHaveLength(1);
    expect(posted[0]?.key).toBe("PROJ-1");
    expect(posted[0]?.body).toContain("Automated implementation did not complete");
    expect(posted[0]?.body).toContain("exited unexpectedly");
    expect(transitions).toEqual([{ key: "PROJ-1", status: "To Do" }]);

    // The retry gate records the attempt, so the requeued ticket is not
    // double-processed on the next pickup.
    const state = retryStore.getRetryState("PROJ-1");
    expect(state).not.toBeNull();
    expect(state?.descriptionHash).toBe(hashDescription("description of Summary of PROJ-1"));
  });

  test("resumes an orphaned run with a recorded branch and report instead of notifying", async () => {
    const runId = store.createRun({
      origin: "task",
      taskKey: "PROJ-11",
      branch: "feature/proj-11",
    });
    store.addStage(
      runId,
      "implementation",
      "succeeded",
      "implemented",
      JSON.stringify({ report: "wrote the parser" }),
    );

    const result = await recover();

    expect(result.reaped).toBe(1);
    expect(result.recovered).toBe(0);
    expect(result.resumable.map((run) => run.id)).toEqual([runId]);
    // A resumable run must not be reported as a failure.
    expect(posted).toHaveLength(0);
    expect(transitions).toHaveLength(0);
    expect(retryStore.getRetryState("PROJ-11")).toBeNull();
  });

  test("retries a failed shutdown transition without duplicating the delivered comment", async () => {
    const runId = store.createRun({ origin: "task", taskKey: "PROJ-14" });
    const tracker = fakeTracker();
    const handled = await reportTaskFailure({
      taskKey: "PROJ-14",
      reason: "Processing was interrupted (SIGTERM)",
      tracker: {
        ...tracker,
        transitionStatus: async () => {
          throw new Error("tracker unavailable");
        },
      } as TaskTrackerClient,
      trackerType: "jira",
      projectKey: "PROJ",
      movedToInProgress: true,
      getTodoStatus: () => "To Do",
      recordAttempt: (key, type, description) =>
        retryStore.recordIncompleteAttempt(key, type, description),
    });
    expect(handled).toBe(true);
    store.markCleanStop(runId);
    const attempt = retryStore.getRetryState("PROJ-14");

    const result = await recover({ tracker });

    expect(result.reaped).toBe(1);
    expect(result.recovered).toBe(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toContain("SIGTERM");
    expect(transitions).toEqual([{ key: "PROJ-14", status: "To Do" }]);
    expect(retryStore.getRetryState("PROJ-14")).toEqual(attempt);
    expect(store.getRun(runId)?.outcomeReason).toContain("cleanly");
  });

  test("a clean stop with resumable state still schedules a pickup", async () => {
    const runId = store.createRun({
      origin: "task",
      taskKey: "PROJ-15",
      branch: "feature/proj-15",
    });
    store.addStage(
      runId,
      "implementation",
      "succeeded",
      "implemented",
      JSON.stringify({ report: "wrote the parser" }),
    );
    store.markCleanStop(runId);

    const result = await recover();

    expect(result.resumable.map((run) => run.id)).toEqual([runId]);
    expect(posted).toHaveLength(0);
    expect(transitions).toHaveLength(0);
  });

  test("clean-stop feedback respects tickets that already moved on", async () => {
    const runId = store.createRun({ origin: "task", taskKey: "PROJ-16" });
    store.markCleanStop(runId);
    tasksByKey["PROJ-16"] = ticket("PROJ-16", "To Do");

    const result = await recover();

    expect(result.skipped).toBe(1);
    expect(posted).toHaveLength(0);
    expect(transitions).toHaveLength(0);
  });

  test("task-level retry state alone does not suppress crash recovery", async () => {
    store.createRun({ origin: "task", taskKey: "PROJ-17" });
    retryStore.recordIncompleteAttempt("PROJ-17", "jira", "description");

    await recover();

    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toContain("exited unexpectedly");
    expect(transitions).toEqual([{ key: "PROJ-17", status: "To Do" }]);
  });

  test("falls back to failure feedback when the recorded state is incomplete", async () => {
    // Branch recorded but no implementation report: nothing to inherit.
    store.createRun({ origin: "task", taskKey: "PROJ-12", branch: "feature/proj-12" });

    const result = await recover();

    expect(result.recovered).toBe(1);
    expect(result.resumable).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(transitions).toEqual([{ key: "PROJ-12", status: "To Do" }]);
  });

  test("resumes a legacy run whose branch has commits but no report", async () => {
    // Interrupted during auto-review before the implementation stage was
    // persisted: the branch still holds the work, so recovery must resume it.
    const runId = store.createRun({
      origin: "task",
      taskKey: "PROJ-12b",
      branch: "feature/proj-12b",
    });

    const result = await recover({
      branchExists: () => true,
      hasLandedCommits: () => true,
    });

    expect(result.resumable.map((run) => run.id)).toEqual([runId]);
    expect(result.recovered).toBe(0);
    expect(posted).toHaveLength(0);
    expect(transitions).toHaveLength(0);
  });

  test("requeues a report-less run whose branch has no commits", async () => {
    store.createRun({ origin: "task", taskKey: "PROJ-12c", branch: "feature/proj-12c" });

    const result = await recover({
      branchExists: () => true,
      hasLandedCommits: () => false,
    });

    expect(result.resumable).toHaveLength(0);
    expect(result.recovered).toBe(1);
    expect(posted).toHaveLength(1);
    expect(transitions).toEqual([{ key: "PROJ-12c", status: "To Do" }]);
  });

  test("requeues instead of resuming when the recorded branch no longer exists", async () => {
    // Complete recorded state, but the branch probe says it is gone: resume
    // must not be scheduled, matching the pipeline's failure-and-requeue path.
    const runId = store.createRun({
      origin: "task",
      taskKey: "PROJ-13",
      branch: "feature/proj-13",
    });
    store.addStage(
      runId,
      "implementation",
      "succeeded",
      "implemented",
      JSON.stringify({ report: "wrote the parser" }),
    );

    const result = await recover({ branchExists: () => false });

    expect(result.resumable).toHaveLength(0);
    expect(result.recovered).toBe(1);
    expect(posted).toHaveLength(1);
    expect(transitions).toEqual([{ key: "PROJ-13", status: "To Do" }]);
  });

  test("does not clobber a ticket that moved on after the crash", async () => {
    store.createRun({ origin: "task", taskKey: "PROJ-2" });
    tasksByKey["PROJ-2"] = ticket("PROJ-2", "Done");

    const result = await recover();

    expect(result.recovered).toBe(0);
    expect(result.skipped).toBe(1);
    expect(posted).toHaveLength(0);
    expect(transitions).toHaveLength(0);
    expect(retryStore.getRetryState("PROJ-2")).toBeNull();
  });

  test("skips orphans older than the cutoff instead of notifying", async () => {
    store.createRun({ origin: "task", taskKey: "PROJ-3" });

    const result = await recover({
      now: Date.now() + DEFAULT_ORPHAN_MAX_AGE_MS + 60_000,
    });

    expect(result.recovered).toBe(0);
    expect(result.skipped).toBe(1);
    expect(posted).toHaveLength(0);
    expect(transitions).toHaveLength(0);
  });

  test("respects a custom maxAgeMs", async () => {
    const runId = store.createRun({ origin: "task", taskKey: "PROJ-3b" });

    await recover({ maxAgeMs: 1000, now: Date.now() + 2000 });
    expect(store.getRun(runId)?.status).toBe("failed");
    expect(posted).toHaveLength(0);
  });

  test("reaps every origin but only notifies task runs", async () => {
    store.createRun({ origin: "task", taskKey: "PROJ-4" });
    store.createRun({ origin: "pr_mention", repo: "acme/widgets", prNumber: 1 });
    store.createRun({ origin: "conflict_resolution" });
    store.createRun({ origin: "scheduled", automationId: "tidy" });

    const result = await recover();

    expect(result.reaped).toBe(4);
    expect(result.recovered).toBe(1);
    expect(posted.map((p) => p.key)).toEqual(["PROJ-4"]);
  });

  test("skips markdown task keys (local files, recovered by automations themselves)", async () => {
    store.createRun({ origin: "task", taskKey: "/tmp/devintern-tasks/note.md" });

    const result = await recover();

    expect(result.recovered).toBe(0);
    expect(result.skipped).toBe(1);
    expect(posted).toHaveLength(0);
  });

  test("comments without transitioning when the ticket was never In Progress", async () => {
    const runId = store.createRun({ origin: "task", taskKey: "PROJ-5" });

    const result = await recover({ inProgressStatus: "" });

    expect(result.recovered).toBe(1);
    expect(posted).toHaveLength(1);
    expect(transitions).toHaveLength(0);
    expect(store.getRun(runId)?.status).toBe("failed");
  });

  test("skips the transition when no To Do status is configured", async () => {
    store.createRun({ origin: "task", taskKey: "PROJ-6" });

    const result = await recover({ todoStatus: null });

    expect(result.recovered).toBe(1);
    expect(posted).toHaveLength(1);
    expect(transitions).toHaveLength(0);
  });

  test("degrades to reap-only when no tracker client is available", async () => {
    const runId = store.createRun({ origin: "task", taskKey: "PROJ-7" });

    const result = await recover({ tracker: null });

    expect(result.reaped).toBe(1);
    expect(result.recovered).toBe(0);
    expect(posted).toHaveLength(0);
    expect(store.getRun(runId)?.status).toBe("failed");
  });

  test("skips a ticket whose details cannot be fetched, without throwing", async () => {
    const runId = store.createRun({ origin: "task", taskKey: "PROJ-8" });
    getTaskFailures["PROJ-8"] = true;

    const result = await recover();

    expect(result.recovered).toBe(0);
    expect(result.skipped).toBe(1);
    expect(posted).toHaveLength(0);
    // The reap still happened.
    expect(store.getRun(runId)?.status).toBe("failed");
  });

  test("notifies each stranded ticket once even with several orphaned attempts", async () => {
    store.createRun({ origin: "task", taskKey: "PROJ-9" });
    store.createRun({ origin: "task", taskKey: "PROJ-9" });

    const result = await recover();

    expect(result.reaped).toBe(2);
    expect(result.recovered).toBe(1);
    expect(posted).toHaveLength(1);
  });

  describe("per-run tracker resolver (multi-team)", () => {
    interface TeamTracker {
      client: TaskTrackerClient;
      posted: string[];
      transitions: Array<{ key: string; status: string }>;
    }

    function teamTracker(status = "In Progress"): TeamTracker {
      const team: TeamTracker = {
        posted: [],
        transitions: [],
        client: {
          getTask: async (key: string) => ticket(key, status),
          postComment: async (key: string) => {
            team.posted.push(key);
          },
          transitionStatus: async (key: string, to: string) => {
            team.transitions.push({ key, status: to });
          },
          extractDescriptionText: (t: Task): string => `description of ${t.summary}`,
        } as unknown as TaskTrackerClient,
      };
      return team;
    }

    function recoverWithTeams(teams: Record<string, { tracker: TeamTracker; todo: string }>) {
      const warnings: string[] = [];
      const result = recoverOrphanedTaskRuns({
        runStore: store,
        trackerType: "multi-team",
        trackerFor: (run) => {
          const team = run.team ? teams[run.team] : undefined;
          if (!team) return undefined;
          return {
            tracker: team.tracker.client,
            trackerType: "github",
            projectKeyFor: () => "acme/web",
            getInProgressStatus: () => "In Progress",
            getTodoStatus: () => team.todo,
          };
        },
        recordAttempt: (key, type, description) =>
          retryStore.recordIncompleteAttempt(key, type, description),
        log: () => {},
        warn: (message: string) => warnings.push(message),
      });
      return { result, warnings };
    }

    test("recovers each team's orphan through that team's own client and statuses", async () => {
      const alpha = teamTracker();
      const beta = teamTracker();
      store.createRun({ origin: "task", taskKey: "20", team: "alpha", tracker: "github" });
      store.createRun({ origin: "task", taskKey: "20", team: "beta", tracker: "github" });

      const { result } = recoverWithTeams({
        alpha: { tracker: alpha, todo: "Backlog" },
        beta: { tracker: beta, todo: "Ready" },
      });
      const outcome = await result;

      expect(outcome.reaped).toBe(2);
      // The same key on two teams is two tickets, not a duplicate.
      expect(outcome.recovered).toBe(2);
      expect(alpha.posted).toEqual(["20"]);
      expect(beta.posted).toEqual(["20"]);
      expect(alpha.transitions).toEqual([{ key: "20", status: "Backlog" }]);
      expect(beta.transitions).toEqual([{ key: "20", status: "Ready" }]);
      // Each team's ticket keeps its own retry row: one attempt each, not a
      // shared row with attempt_count 2 and the last team's description hash.
      expect(retryStore.getRetryState(retryStateKey("20", "alpha"))?.attemptCount).toBe(1);
      expect(retryStore.getRetryState(retryStateKey("20", "beta"))?.attemptCount).toBe(1);
      expect(retryStore.getRetryState(retryStateKey("20", "beta"))?.tracker).toBe("github");
      expect(retryStore.getRetryState("20")).toBeNull();
    });

    test("returns a resumable multi-team orphan instead of notifying it", async () => {
      const alpha = teamTracker();
      const runId = store.createRun({
        origin: "task",
        taskKey: "20",
        team: "alpha",
        tracker: "github",
        branch: "feature/20",
      });
      store.addStage(
        runId,
        "implementation",
        "succeeded",
        "implemented",
        JSON.stringify({ report: "wrote the parser" }),
      );

      const { result } = recoverWithTeams({ alpha: { tracker: alpha, todo: "To Do" } });
      const outcome = await result;

      expect(outcome.resumable.map((run) => run.id)).toEqual([runId]);
      expect(outcome.recovered).toBe(0);
      expect(alpha.posted).toHaveLength(0);
    });

    test("reaps an unmapped orphan without feedback while other teams still recover", async () => {
      const alpha = teamTracker();
      const removed = store.createRun({
        origin: "task",
        taskKey: "PROJ-5",
        team: "removed",
        tracker: "jira",
      });
      store.createRun({ origin: "task", taskKey: "21", team: "alpha", tracker: "github" });

      const { result } = recoverWithTeams({ alpha: { tracker: alpha, todo: "To Do" } });
      const outcome = await result;

      expect(outcome.reaped).toBe(2);
      expect(outcome.recovered).toBe(1);
      expect(alpha.posted).toEqual(["21"]);
      expect(store.getRun(removed)?.status).toBe("failed");
    });

    test("warns and reaps when no orphan maps to a tracker", async () => {
      const runId = store.createRun({ origin: "task", taskKey: "PROJ-6", team: "gone" });

      const { result, warnings } = recoverWithTeams({});
      const outcome = await result;

      expect(outcome).toMatchObject({ reaped: 1, recovered: 0, resumable: [] });
      expect(store.getRun(runId)?.status).toBe("failed");
      expect(warnings.join("\n")).toContain("no tracker client is available");
    });
  });

  test("does nothing when no runs were orphaned", async () => {
    const runId = store.createRun({ origin: "task", taskKey: "PROJ-10" });
    store.finishRun(runId, "succeeded");

    const result = await recover();

    expect(result).toEqual({
      reaped: 0,
      recovered: 0,
      skipped: 0,
      resumable: [],
      deferredRunIds: [],
    });
    expect(posted).toHaveLength(0);
  });

  test("reason text explains the crash and the retry path", () => {
    expect(ORPHANED_RUN_REASON).toContain("exited unexpectedly");
    expect(ORPHANED_RUN_REASON).toContain("pull request");
  });
});

describe("defaultProjectKeyFor", () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  test("falls back to the task key prefix", () => {
    delete process.env.GITHUB_REPO;
    process.env.TASK_TRACKER = "jira";
    expect(defaultProjectKeyFor("PROJ-42")).toBe("PROJ");
  });

  test("uses the tracker env project when set", () => {
    process.env.TASK_TRACKER = "github";
    process.env.GITHUB_REPO = "acme/widgets";
    expect(defaultProjectKeyFor("42")).toBe("acme/widgets");
  });
});

describe("resolveStatusName", () => {
  test("reads the tracker section, the single Trello board, and the legacy Jira map", () => {
    const settings = {
      projects: { LEG: { todoStatus: "Legacy" } },
      jira: { projects: { PROJ: { inProgressStatus: "Doing" } } },
      trello: { projects: { board1: { prStatus: "Review" } } },
    };
    expect(resolveStatusName(settings, "jira", "PROJ", "inProgressStatus")).toBe("Doing");
    expect(resolveStatusName(settings, "trello", "other-board", "prStatus")).toBe("Review");
    expect(resolveStatusName(settings, "jira", "LEG", "todoStatus")).toBe("Legacy");
    expect(resolveStatusName(settings, "linear", "LEG", "todoStatus")).toBeUndefined();
    expect(resolveStatusName(null, "jira", "PROJ", "todoStatus")).toBeUndefined();
  });
});
