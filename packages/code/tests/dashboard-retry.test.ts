import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  DashboardData,
  handleRetryRun,
  handleRunDetail,
} from "../src/lib/observability/dashboard-api";
import type { RetryHandlerDeps } from "../src/lib/observability/dashboard-api";
import {
  isRunRetriable,
  ScheduledRetryStore,
  spawnCliForceRetry,
} from "../src/lib/state/run-retry";
import { RetryQueueAcquirer } from "../src/lib/workspace/retry-acquirer";
import type { SpawnedRetryProcess } from "../src/lib/state/run-retry";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunStatus } from "../src/lib/state/run-recorder";

const ACTOR: NonNullable<RetryHandlerDeps["resolveActor"]> = async () => ({
  email: "sup@example.com",
});

/** Deps with a fake spawn that records the task key it was invoked for. */
function stubDeps(overrides: Partial<RetryHandlerDeps> = {}): {
  deps: RetryHandlerDeps;
  spawned: string[];
  pids: number[];
} {
  const spawned: string[] = [];
  const pids: number[] = [];
  let nextPid = 4000;
  const deps: RetryHandlerDeps = {
    resolveActor: ACTOR,
    spawn: (taskKey: string) => {
      spawned.push(taskKey);
      pids.push(nextPid++);
      return { pid: pids[pids.length - 1], command: `bun devintern ${taskKey} --force` };
    },
    ...overrides,
  };
  return { deps, spawned, pids };
}

describe("isRunRetriable", () => {
  test("failed, escalated, and abandoned runs with a task key are eligible as task retries", () => {
    for (const status of ["failed", "escalated", "abandoned"] as RunStatus[]) {
      expect(isRunRetriable({ status, taskKey: "PROJ-1" })).toEqual({
        eligible: true,
        kind: "task",
      });
    }
  });

  test("succeeded, in_progress, and deferred runs are not eligible", () => {
    for (const status of ["succeeded", "in_progress", "deferred"] as RunStatus[]) {
      const result = isRunRetriable({ status, taskKey: "PROJ-1" });
      expect(result.eligible).toBe(false);
      expect(result.reason).toBeString();
    }
  });

  test("runs without a task key can never be retried", () => {
    expect(isRunRetriable({ status: "failed" }).eligible).toBe(false);
    expect(isRunRetriable({ status: "succeeded" }).reason).toContain("no task key");
  });

  test("PR follow-up runs explain why they cannot be re-run without naming a task key", () => {
    const expected = {
      auto_merge: "auto-merge decisions",
      ci_fix: "failing check on the pull request",
      conflict_resolution: "conflicts with its base branch",
      pr_mention: "answered feedback on a pull request",
    } as const;
    for (const [origin, text] of Object.entries(expected)) {
      for (const status of ["failed", "escalated", "deferred"] as RunStatus[]) {
        const result = isRunRetriable({ status, origin: origin as keyof typeof expected });
        expect(result.eligible).toBe(false);
        expect(result.reason).toContain(text);
        expect(result.reason).not.toContain("task key");
      }
    }
    // Eligibility itself is unchanged: a follow-up run with a task key can be re-run.
    expect(isRunRetriable({ status: "failed", origin: "ci_fix", taskKey: "PROJ-1" })).toEqual({
      eligible: true,
      kind: "task",
    });
  });

  test("failed automation runs retry as automation re-runs despite a markdown-stem key", () => {
    for (const status of ["failed", "escalated", "abandoned"] as RunStatus[]) {
      expect(
        isRunRetriable({
          status,
          taskKey: "2026-08-31t21-00-00-845z",
          origin: "scheduled",
          automationId: "weekly-cleanup",
        }),
      ).toEqual({ eligible: true, kind: "automation" });
      expect(
        isRunRetriable({
          status,
          taskKey: "2026-08-31t21-00-00-845z",
          origin: "manual",
          automationId: "weekly-cleanup",
        }),
      ).toEqual({ eligible: true, kind: "automation" });
    }
  });

  test("non-terminal automation runs follow the standard status rules", () => {
    const run = {
      taskKey: "2026-08-31t21-00-00-845z",
      origin: "scheduled" as const,
      automationId: "weekly-cleanup",
    };
    for (const status of ["succeeded", "in_progress", "deferred"] as RunStatus[]) {
      const result = isRunRetriable({ ...run, status });
      expect(result.eligible).toBe(false);
      expect(result.reason).toBeString();
    }
  });

  test("estimation sweeps are never hand-retriable", () => {
    const result = isRunRetriable({
      status: "failed",
      taskKey: "PROJ-1",
      origin: "estimate",
      automationId: "weekly-estimates",
    });
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain("estimation");
  });

  test("local injected runs retry by re-queuing their ad-hoc task", () => {
    for (const status of ["failed", "escalated", "abandoned"] as RunStatus[]) {
      expect(
        isRunRetriable({
          status,
          taskKey: "local-fix-flaky-test",
          origin: "local",
        }),
      ).toEqual({ eligible: true, kind: "injected" });
    }
    const succeeded = isRunRetriable({
      status: "succeeded",
      taskKey: "local-fix-flaky-test",
      origin: "local",
    });
    expect(succeeded.eligible).toBe(false);
    expect(succeeded.reason).toBeString();
  });

  test("a succeeded local run whose PR step failed is re-queueable", () => {
    // Run 591: pushed its branch, then PR creation failed on credentials.
    expect(
      isRunRetriable({
        status: "succeeded",
        taskKey: "local-add-truncate-helper",
        origin: "local",
        branch: "feature/local-add-truncate-helper",
        prFailure: "Bad credentials",
      }),
    ).toEqual({ eligible: true, kind: "injected" });
    // PR creation is opt-in: a run that never asked for a PR (no recorded
    // failure) did not fail its PR step, so it stays final.
    expect(
      isRunRetriable({
        status: "succeeded",
        taskKey: "local-add-truncate-helper",
        origin: "local",
        branch: "feature/local-add-truncate-helper",
      }),
    ).toEqual({ eligible: false, reason: "this run already succeeded" });
    const delivered = isRunRetriable({
      status: "succeeded",
      taskKey: "local-add-truncate-helper",
      origin: "local",
      branch: "feature/local-add-truncate-helper",
      prUrl: "https://github.com/owner/repo/pull/12",
    });
    expect(delivered).toEqual({ eligible: false, reason: "this run already succeeded" });
    // Tracker tasks keep a succeeded run final, PR or not.
    expect(
      isRunRetriable({ status: "succeeded", taskKey: "PROJ-1", branch: "feature/proj-1" }).eligible,
    ).toBe(false);
  });
});

describe("handleRetryRun", () => {
  let dir: string;
  let dbPath: string;
  let data: DashboardData;

  beforeEach(() => {
    dir = join(tmpdir(), `retry-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, "queue.db");
    data = new DashboardData({ dbPath, workingDir: dir });
  });

  afterEach(() => {
    data.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedFailedRun(taskKey = "PROJ-1"): number {
    const store = new RunStore(dbPath);
    const id = store.createRun({ origin: "task", taskKey, harness: "claude-code" });
    store.finishRun(id, "failed", "agent exited non-zero");
    store.close();
    return id;
  }

  test("validates the run id and rejects unknown runs", async () => {
    const { deps } = stubDeps();
    seedFailedRun();

    expect((await handleRetryRun(data, "abc", deps)).status).toBe(400);
    expect((await handleRetryRun(data, "9999", deps)).status).toBe(404);
  });

  test("spawns devintern TASK --force and returns 202 with audit details", async () => {
    const id = seedFailedRun("PROJ-7");
    const { deps, spawned, pids } = stubDeps();

    const response = await handleRetryRun(data, String(id), deps);
    expect(response.status).toBe(202);
    const body = response.body as { status: string; taskKey?: string; pid?: number };
    expect(body.status).toBe("triggered");
    expect(body.taskKey).toBe("PROJ-7");
    expect(body.pid).toBe(pids[0]);
    expect(spawned).toEqual(["PROJ-7"]);

    // The retry shows up in the run's detail payload.
    const detailBody = handleRunDetail(data, String(id)).body as {
      retry: { eligible: boolean; audit: { action: string; actor: string; pid?: number }[] };
    };
    expect(detailBody.retry.eligible).toBe(true);
    expect(detailBody.retry.audit.length).toBe(1);
    expect(detailBody.retry.audit[0].action).toBe("triggered");
    expect(detailBody.retry.audit[0].actor).toBe("sup@example.com");
    expect(detailBody.retry.audit[0].pid).toBe(pids[0]);
  });

  test("links the retry only to the run that records the spawned CLI's queue claim", async () => {
    const id = seedFailedRun("PROJ-7");
    const { deps } = stubDeps({
      spawn: () => ({ pid: 4100, command: "bun devintern PROJ-7 --force", queueClaim: "cli-7" }),
    });
    expect((await handleRetryRun(data, String(id), deps)).status).toBe(202);

    const store = new RunStore(dbPath);
    // A worker pickup of the same ticket, then the retry CLI's own run.
    store.createRun({ origin: "task", taskKey: "PROJ-7", queueClaim: "worker-poll" });
    const retried = store.createRun({ origin: "task", taskKey: "PROJ-7", queueClaim: "cli-7" });
    store.close();

    const detail = handleRunDetail(data, String(id)).body as {
      retry: { audit: { resultRun?: { id: number }; queueClaim?: string }[] };
    };
    expect(detail.retry.audit[0].resultRun?.id).toBe(retried);
    expect(detail.retry.audit[0].queueClaim).toBeUndefined();
  });

  test("rejects non-terminal or ineligible statuses with 409", async () => {
    const store = new RunStore(dbPath);
    const succeeded = store.createRun({ origin: "task", taskKey: "PROJ-1" });
    store.finishRun(succeeded, "succeeded");
    const deferred = store.createRun({ origin: "task", taskKey: "PROJ-1" });
    store.finishRun(deferred, "deferred");
    const mention = store.createRun({ origin: "pr_mention" });
    store.finishRun(mention, "failed"); // no task key
    store.close();
    const { deps } = stubDeps();

    for (const ineligible of [succeeded, deferred, mention]) {
      const response = await handleRetryRun(data, String(ineligible), deps);
      expect(response.status).toBe(409);
      expect((response.body as { error: string }).error).toContain("not retriable");
    }
  });

  test("uses a local audit identity when no signed-in actor is available", async () => {
    const id = seedFailedRun();
    const { deps } = stubDeps({ resolveActor: async () => null });

    const response = await handleRetryRun(data, String(id), deps);
    expect(response.status).toBe(202);
    const detail = handleRunDetail(data, String(id)).body as {
      retry: { audit: { actor: string }[] };
    };
    expect(detail.retry.audit[0]?.actor).toBe("local-dashboard");
  });

  test("blocks concurrent retries of the same task", async () => {
    const id = seedFailedRun("PROJ-1");
    const first = stubDeps();
    expect((await handleRetryRun(data, String(id), first.deps)).status).toBe(202);
    expect(first.spawned).toEqual(["PROJ-1"]);

    // While the previous retry's claim is held (the spawned CLI has not
    // recorded its run row yet), another trigger for the same task is refused.
    const second = stubDeps();
    const again = await handleRetryRun(data, String(id), second.deps);
    expect(again.status).toBe(409);
    expect((again.body as { error: string }).error).toContain("just triggered");
    expect(second.spawned).toEqual([]);
  });

  test("claims expire after the TTL so a later retry can proceed", async () => {
    // Fresh instance: the claim lives on the data source, not the handler.
    const claiming = new DashboardData({ dbPath, workingDir: dir, inflightRetryTtlMs: -1 });
    expect(claiming.claimRetry("PROJ-1")).toBe(true);
    // TTL of -1 → the claim is already stale on the next access.
    expect(claiming.hasInflightRetry("PROJ-1")).toBe(false);

    const id = seedFailedRun("PROJ-1");
    const { deps, spawned } = stubDeps();
    expect((await handleRetryRun(claiming, String(id), deps)).status).toBe(202);
    expect(spawned).toEqual(["PROJ-1"]);
    claiming.close();
  });

  test("a live in-progress run for the task blocks a retry", async () => {
    const store = new RunStore(dbPath);
    const failedId = store.createRun({ origin: "task", taskKey: "PROJ-LIVE" });
    store.finishRun(failedId, "failed");
    store.createRun({ origin: "task", taskKey: "PROJ-LIVE" }); // stays in_progress
    store.close();

    const { deps } = stubDeps();
    const response = await handleRetryRun(data, String(failedId), deps);
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("in progress");
  });

  test("records a failed audit entry when the CLI could not be spawned", async () => {
    const id = seedFailedRun("PROJ-1");
    const failing: RetryHandlerDeps = {
      resolveActor: ACTOR,
      spawn: (): SpawnedRetryProcess => {
        throw new Error("entry point missing");
      },
    };

    const response = await handleRetryRun(data, String(id), failing);
    expect(response.status).toBe(500);
    expect((response.body as { error: string }).error).toContain("entry point missing");

    const detailBody = handleRunDetail(data, String(id)).body as {
      retry: { audit: { action: string; message?: string }[] };
    };
    expect(detailBody.retry.audit[0].action).toBe("failed");
    expect(detailBody.retry.audit[0].message).toContain("entry point missing");
  });

  test("re-runs the automation instead of forcing the markdown stem as a key", async () => {
    const store = new RunStore(dbPath);
    const id = store.createRun({
      origin: "scheduled",
      taskKey: "2026-08-31t21-00-00-845z",
      automationId: "weekly-cleanup",
    });
    store.finishRun(id, "failed", "agent exited non-zero");
    store.close();

    const triggered: string[] = [];
    const automationData = new DashboardData({
      dbPath,
      workingDir: dir,
      automationActions: {
        list: () => [{ id: "weekly-cleanup", enabled: true, prompt: "tidy the repo" }],
        trigger: (automationId) => {
          triggered.push(automationId);
          return Promise.resolve({ ok: true });
        },
      },
    });

    const { deps, spawned } = stubDeps();
    const response = await handleRetryRun(automationData, String(id), deps);
    expect(response.status).toBe(202);
    const body = response.body as { status: string; automationId?: string };
    expect(body.status).toBe("triggered");
    expect(body.automationId).toBe("weekly-cleanup");
    expect(triggered).toEqual(["weekly-cleanup"]);
    // The task-key force path must never fire for an automation run.
    expect(spawned).toEqual([]);

    const detailBody = handleRunDetail(automationData, String(id)).body as {
      retry: {
        eligible: boolean;
        kind?: string;
        audit: { action: string; message?: string }[];
      };
    };
    expect(detailBody.retry.eligible).toBe(true);
    expect(detailBody.retry.kind).toBe("automation");
    expect(detailBody.retry.audit[0].action).toBe("triggered");
    expect(detailBody.retry.audit[0].message).toContain("weekly-cleanup");
    automationData.close();
  });

  test("a retried trial is a trial with the same repository and schedule", async () => {
    const store = new RunStore(dbPath);
    const id = store.createRun({
      origin: "manual",
      automationId: "docs-drift",
      repo: "web",
      trial: true,
      trialSchedule: "15 6 * * 2",
    });
    store.finishRun(id, "failed", "agent gave up");
    store.close();
    const tried: unknown[] = [];
    const trialData = new DashboardData({
      dbPath,
      workingDir: dir,
      automationActions: {
        list: () => [],
        trigger: async () => ({ ok: false, reason: "a real run" }),
        tryOut: async (request) => {
          tried.push(request);
          return { ok: true };
        },
      },
    });
    const response = await handleRetryRun(trialData, String(id), stubDeps().deps);
    expect(response.status).toBe(202);
    expect(tried).toEqual([
      { id: "docs-drift", repo: "web", schedule: { cron: "15 6 * * 2", interval: undefined } },
    ]);
    trialData.close();
  });

  test("refuses an automation retry when a run of the automation is live", async () => {
    const store = new RunStore(dbPath);
    const id = store.createRun({
      origin: "scheduled",
      taskKey: "2026-08-31t21-00-00-845z",
      automationId: "weekly-cleanup",
    });
    store.finishRun(id, "failed");
    store.createRun({
      origin: "scheduled",
      taskKey: "2026-08-31t22-00-00-000z",
      automationId: "weekly-cleanup",
    }); // stays in_progress
    store.close();

    const automationData = new DashboardData({
      dbPath,
      workingDir: dir,
      automationActions: {
        list: () => [{ id: "weekly-cleanup", enabled: true, prompt: "tidy the repo" }],
        trigger: () => Promise.resolve({ ok: true }),
      },
    });

    const response = await handleRetryRun(automationData, String(id), stubDeps().deps);
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("in progress");
    automationData.close();
  });

  test("refuses an automation retry when the automation left the config", async () => {
    const store = new RunStore(dbPath);
    const id = store.createRun({
      origin: "scheduled",
      taskKey: "2026-08-31t21-00-00-845z",
      automationId: "removed-automation",
    });
    store.finishRun(id, "failed");
    store.close();

    const automationData = new DashboardData({
      dbPath,
      workingDir: dir,
      automationActions: {
        list: () => [{ id: "weekly-cleanup", enabled: true, prompt: "tidy the repo" }],
        trigger: () => Promise.resolve({ ok: true }),
      },
    });

    const response = await handleRetryRun(automationData, String(id), stubDeps().deps);
    expect(response.status).toBe(404);
    expect((response.body as { error: string }).error).toContain("removed-automation");
    automationData.close();
  });

  test("surfaces the automation trigger's refusal as a 409", async () => {
    const store = new RunStore(dbPath);
    const id = store.createRun({
      origin: "scheduled",
      taskKey: "2026-08-31t21-00-00-845z",
      automationId: "weekly-cleanup",
    });
    store.finishRun(id, "failed");
    store.close();

    const automationData = new DashboardData({
      dbPath,
      workingDir: dir,
      automationActions: {
        list: () => [{ id: "weekly-cleanup", enabled: true, prompt: "tidy the repo" }],
        trigger: () =>
          Promise.resolve({
            ok: false,
            reason: 'automation "weekly-cleanup" is disabled; enable it in the config first',
          }),
      },
    });

    const response = await handleRetryRun(automationData, String(id), stubDeps().deps);
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("disabled");
    automationData.close();
  });
});

describe("handleRetryRun (ad-hoc injected runs)", () => {
  const TASK_KEY = "local-fix-flaky-test";
  let dir: string;
  let dbPath: string;
  let data: DashboardData;

  beforeEach(() => {
    dir = join(tmpdir(), `retry-adhoc-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, "queue.db");
    data = new DashboardData({ dbPath, workingDir: dir });
  });

  afterEach(() => {
    data.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Seed the interrupted state: a failed `local` run plus the queue row the
   * worker left settled by startup recovery.
   */
  function seedInterrupted(rowState: "failed" | "pending" | "running" = "failed"): number {
    const runs = new RunStore(dbPath);
    const runId = runs.createRun({ origin: "local", taskKey: TASK_KEY, harness: "claude-code" });
    runs.finishRun(runId, "failed", "worker restarted while this task was running");
    runs.close();

    const injected = new InjectedTaskStore(dbPath);
    injected.enqueue({
      taskKey: TASK_KEY,
      repo: "backend",
      title: "Fix flaky test",
      body: "",
      taskFile: join(dir, "injected", `${TASK_KEY}.md`),
    });
    if (rowState === "pending") {
      injected.close();
      return runId;
    }
    const claimed = injected.claimNext()!;
    if (rowState === "failed") injected.finish(claimed.id, "failed", "worker restarted");
    injected.close();
    return runId;
  }

  test("re-queues the row under the same key instead of spawning", async () => {
    const id = seedInterrupted();
    const { deps, spawned } = stubDeps();

    const response = await handleRetryRun(data, String(id), deps);
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      status: "scheduled",
      runId: id,
      taskKey: TASK_KEY,
    });
    expect(spawned).toEqual([]);

    const injected = new InjectedTaskStore(dbPath);
    try {
      expect(injected.getByTaskKey(TASK_KEY)?.status).toBe("pending");
    } finally {
      injected.close();
    }

    const detail = handleRunDetail(data, String(id)).body as {
      retry: { eligible: boolean; kind?: string; audit: { action: string }[] };
    };
    expect(detail.retry.audit[0].action).toBe("scheduled");
  });

  test("validates the reply and stores it with the re-queue", async () => {
    const id = seedInterrupted();
    const { deps } = stubDeps();
    const messages = () => {
      const injected = new InjectedTaskStore(dbPath);
      try {
        return injected.listMessages(TASK_KEY);
      } finally {
        injected.close();
      }
    };
    for (const message of ["  ", 7, "x".repeat(4_001)]) {
      const refused = await handleRetryRun(data, String(id), deps, "dashboard:ana", { message });
      expect(refused.status).toBe(400);
    }
    expect(messages()).toEqual([]);

    const body = { message: " ship it " };
    const accepted = await handleRetryRun(data, String(id), deps, "dashboard:ana", body);
    expect(accepted.status).toBe(202);
    expect(messages()).toMatchObject([{ actor: "dashboard:ana", message: "ship it" }]);
  });

  test("refuses a reply for a tracker task, which could not deliver it", async () => {
    const runs = new RunStore(dbPath);
    const id = runs.createRun({ origin: "task", taskKey: "PROJ-1", harness: "claude-code" });
    runs.finishRun(id, "failed", "boom");
    runs.close();
    const { deps, spawned } = stubDeps();
    const response = await handleRetryRun(data, String(id), deps, "a", { message: "ship it" });
    expect(response.status).toBe(400);
    expect(spawned).toEqual([]);
  });

  test("does not offer re-queue for a succeeded run that never requested a PR", () => {
    // `worker_task_args` without `--create-pr`: no PR, but no PR failure either.
    const runs = new RunStore(dbPath);
    const runId = runs.createRun({
      origin: "local",
      taskKey: TASK_KEY,
      harness: "claude-code",
      branch: "feature/local-fix-flaky-test",
    });
    runs.finishRun(runId, "succeeded");
    expect(runs.getRun(runId)?.prFailure).toBeUndefined();
    runs.close();
    // A settled queue row exists, so only the PR-failure rule can refuse it.
    const injected = new InjectedTaskStore(dbPath);
    injected.enqueue({
      taskKey: TASK_KEY,
      repo: "backend",
      title: "Fix flaky test",
      body: "",
      taskFile: join(dir, "injected", `${TASK_KEY}.md`),
    });
    injected.finish(injected.claimNext()!.id, "done");
    injected.close();
    const detail = handleRunDetail(data, String(runId)).body as {
      retry: { eligible: boolean; reason?: string };
    };
    expect(detail.retry).toMatchObject({
      eligible: false,
      reason: "this run already succeeded",
    });
  });

  test("re-queues a succeeded run that pushed its branch but opened no PR", async () => {
    const runs = new RunStore(dbPath);
    const runId = runs.createRun({
      origin: "local",
      taskKey: TASK_KEY,
      harness: "claude-code",
      branch: "feature/local-fix-flaky-test",
    });
    runs.setRunPrFailure(runId, "Bad credentials");
    runs.finishRun(runId, "succeeded");
    runs.close();
    const injected = new InjectedTaskStore(dbPath);
    injected.enqueue({
      taskKey: TASK_KEY,
      repo: "backend",
      title: "Fix flaky test",
      body: "",
      taskFile: join(dir, "injected", `${TASK_KEY}.md`),
    });
    injected.finish(injected.claimNext()!.id, "done");
    injected.close();

    const detail = handleRunDetail(data, String(runId)).body as {
      retry: { eligible: boolean; kind?: string };
    };
    expect(detail.retry).toMatchObject({ eligible: true, kind: "injected" });

    const response = await handleRetryRun(data, String(runId), stubDeps().deps);
    expect(response.status).toBe(202);
    const after = new InjectedTaskStore(dbPath);
    try {
      expect(after.getByTaskKey(TASK_KEY)?.status).toBe("pending");
    } finally {
      after.close();
    }
  });

  test("reports the injected kind on the run detail", async () => {
    const id = seedInterrupted();
    const detail = handleRunDetail(data, String(id)).body as {
      retry: { eligible: boolean; kind?: string };
    };
    expect(detail.retry.eligible).toBe(true);
    expect(detail.retry.kind).toBe("injected");
  });

  test("refuses while the row is still queued", async () => {
    const id = seedInterrupted("pending");
    const response = await handleRetryRun(data, String(id), stubDeps().deps);
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("already pending");
  });

  test("refuses when the queue row was pruned", async () => {
    const runs = new RunStore(dbPath);
    const runId = runs.createRun({ origin: "local", taskKey: TASK_KEY, harness: "claude-code" });
    runs.finishRun(runId, "failed", "worker restarted");
    runs.close();

    const detail = handleRunDetail(data, String(runId)).body as {
      retry: { eligible: boolean; reason?: string };
    };
    expect(detail.retry.eligible).toBe(false);
    expect(detail.retry.reason).toContain("devintern worker add");

    const response = await handleRetryRun(data, String(runId), stubDeps().deps);
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("devintern worker add");
  });
});

describe("handleRetryRun (schedule mode)", () => {
  let dir: string;
  let dbPath: string;
  let data: DashboardData;

  beforeEach(() => {
    dir = join(tmpdir(), `retry-sched-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, "queue.db");
    data = new DashboardData({ dbPath, workingDir: dir, retryMode: "schedule" });
  });

  afterEach(() => {
    data.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedFailedRun(taskKey = "PROJ-1"): number {
    const store = new RunStore(dbPath);
    const id = store.createRun({ origin: "task", taskKey, harness: "claude-code" });
    store.finishRun(id, "failed", "agent exited non-zero");
    store.close();
    return id;
  }

  test("inserts a pending row and returns 202 without spawning", async () => {
    const id = seedFailedRun("PROJ-9");
    const { deps, spawned } = stubDeps();

    const response = await handleRetryRun(data, String(id), deps);
    expect(response.status).toBe(202);
    const body = response.body as { status: string; taskKey?: string; pid?: number };
    expect(body.status).toBe("scheduled");
    expect(body.taskKey).toBe("PROJ-9");
    expect(body.pid).toBeUndefined();
    expect(spawned).toEqual([]);

    const store = data.getScheduledRetryStore();
    expect(store.hasActive("PROJ-9")).toBe(true);

    const detailBody = handleRunDetail(data, String(id)).body as {
      retry: { audit: { action: string; actor: string }[] };
    };
    expect(detailBody.retry.audit[0].action).toBe("scheduled");
    expect(detailBody.retry.audit[0].actor).toBe("sup@example.com");
  });

  test("the worker's run of the scheduled retry is the one the audit entry links to", async () => {
    const id = seedFailedRun("PROJ-9");
    expect((await handleRetryRun(data, String(id), stubDeps().deps)).status).toBe(202);

    const runs = new RunStore(dbPath);
    // An unrelated pickup of the ticket starts before the worker drains the retry.
    runs.createRun({ origin: "task", taskKey: "PROJ-9", queueClaim: "worker-poll" });
    let retried = 0;
    const acquirer = new RetryQueueAcquirer({
      store: data.getScheduledRetryStore(),
      execute: async (taskKey, _routable, _retry, queueClaim) => {
        retried = runs.createRun({ origin: "task", taskKey, queueClaim });
        return true;
      },
      isPaused: () => false,
      intervalSeconds: 3600,
    });
    await acquirer.tick();
    runs.close();

    const detail = handleRunDetail(data, String(id)).body as {
      retry: { audit: { resultRun?: { id: number } }[] };
    };
    expect(retried).toBeGreaterThan(0);
    expect(detail.retry.audit[0].resultRun?.id).toBe(retried);
  });

  test("refuses a second retry while one is scheduled or running", async () => {
    const id = seedFailedRun("PROJ-1");
    const { deps } = stubDeps();

    expect((await handleRetryRun(data, String(id), deps)).status).toBe(202);
    const again = await handleRetryRun(data, String(id), stubDeps().deps);
    expect(again.status).toBe(409);
    expect((again.body as { error: string }).error).toContain("already scheduled or running");
  });

  test("unblocks once the worker settled the scheduled retry", async () => {
    const id = seedFailedRun("PROJ-1");
    const { deps } = stubDeps();
    expect((await handleRetryRun(data, String(id), deps)).status).toBe(202);

    const store = data.getScheduledRetryStore();
    const row = store.claimNext();
    expect(row?.taskKey).toBe("PROJ-1");
    store.finish(row!.id, "done");
    expect(store.hasActive("PROJ-1")).toBe(false);

    expect((await handleRetryRun(data, String(id), stubDeps().deps)).status).toBe(202);
  });

  test("a live in-progress run for the task blocks a scheduled retry", async () => {
    const store = new RunStore(dbPath);
    const failedId = store.createRun({ origin: "task", taskKey: "PROJ-LIVE" });
    store.finishRun(failedId, "failed");
    store.createRun({ origin: "task", taskKey: "PROJ-LIVE" }); // stays in_progress
    store.close();

    const response = await handleRetryRun(data, String(failedId), stubDeps().deps);
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("in progress");
  });
});

describe("ScheduledRetryStore", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = join(tmpdir(), `retry-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, "queue.db");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("claims the oldest pending row atomically", () => {
    const store = new ScheduledRetryStore(dbPath);
    store.schedule({ taskKey: "PROJ-2", actor: "a@x.com", createdAt: 2000 });
    store.schedule({ taskKey: "PROJ-1", actor: "b@x.com", createdAt: 1000 });

    const first = store.claimNext();
    expect(first?.taskKey).toBe("PROJ-1");
    expect(first?.status).toBe("running");
    // The other row stays pending; a second claimer gets it, not null races.
    expect(store.claimNext()?.taskKey).toBe("PROJ-2");
    expect(store.claimNext()).toBeNull();
    store.close();
  });

  test("requeue returns a claimed row to the pending queue", () => {
    const store = new ScheduledRetryStore(dbPath);
    store.schedule({ taskKey: "PROJ-1", actor: "a@x.com" });

    const row = store.claimNext();
    store.requeue(row!.id);
    expect(store.hasActive("PROJ-1")).toBe(true);
    expect(store.hasPending()).toBe(true);
    expect(store.claimNext()?.taskKey).toBe("PROJ-1");
    store.close();
  });

  test("finish only settles rows still claimed as running", () => {
    const store = new ScheduledRetryStore(dbPath);
    store.schedule({ taskKey: "PROJ-1", actor: "a@x.com" });
    const row = store.claimNext();
    store.finish(row!.id, "failed", "pipeline failed");
    // A late finish (or double finish) must not resurrect the row.
    store.finish(row!.id, "done");

    expect(store.hasActive("PROJ-1")).toBe(false);
    expect(store.hasPending()).toBe(false);
    store.close();
  });

  test("failRunning settles every running row and leaves others alone", () => {
    const store = new ScheduledRetryStore(dbPath);
    store.schedule({ taskKey: "PROJ-1", actor: "a@x.com" });
    store.schedule({ taskKey: "PROJ-2", actor: "b@x.com" });
    const running = store.claimNext(); // PROJ-1
    store.claimNext(); // PROJ-2

    store.finish(running!.id, "done");
    store.schedule({ taskKey: "PROJ-3", actor: "c@x.com" }); // stays pending

    const settled = store.failRunning("worker restarted");
    expect(settled.map((row) => row.taskKey)).toEqual(["PROJ-2"]);
    expect(store.hasActive("PROJ-2")).toBe(false);
    expect(store.hasActive("PROJ-1")).toBe(false);
    expect(store.hasPending()).toBe(true); // PROJ-3 untouched
    expect(store.claimNext()?.taskKey).toBe("PROJ-3");
    store.close();
  });

  test("refuses a duplicate while active but allows re-schedule after finish", () => {
    const store = new ScheduledRetryStore(dbPath);
    expect(store.schedule({ taskKey: "PROJ-1", actor: "a@x.com" }).scheduled).toBe(true);
    expect(store.schedule({ taskKey: "PROJ-1", actor: "b@x.com" })).toEqual({
      scheduled: false,
      reason: "a retry is already scheduled or running",
    });

    store.finish(store.claimNext()!.id, "done");
    expect(store.schedule({ taskKey: "PROJ-1", actor: "b@x.com" }).scheduled).toBe(true);
    store.close();
  });

  test("keeps duplicate task keys isolated by team and preserves retry routing", () => {
    const store = new ScheduledRetryStore(dbPath);
    expect(
      store.schedule({
        taskKey: "PLAT-1",
        team: "platform",
        repo: "api",
        actor: "a@x.com",
      }).scheduled,
    ).toBe(true);
    expect(
      store.schedule({
        taskKey: "PLAT-1",
        team: "growth",
        repo: "web",
        actor: "b@x.com",
      }).scheduled,
    ).toBe(true);

    const first = store.claimNext();
    const second = store.claimNext();
    expect([first?.team, second?.team].sort()).toEqual(["growth", "platform"]);
    expect([first?.repo, second?.repo].sort()).toEqual(["api", "web"]);
    store.close();
  });
});

describe("spawnCliForceRetry", () => {
  test("hands the spawned CLI the queue claim it reports for the audit entry", async () => {
    const dir = join(tmpdir(), `retry-spawn-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const out = join(dir, "claim.txt");
    const script = join(dir, "fake-devintern.ts");
    writeFileSync(
      script,
      `require("fs").writeFileSync(${JSON.stringify(out)}, process.env.DEVINTERN_QUEUE_CLAIM ?? "");`,
    );
    const savedScript = process.argv[1];
    process.argv[1] = script;
    try {
      const spawned = spawnCliForceRetry({ taskKey: "PROJ-1", workingDir: dir });
      const deadline = Date.now() + 10_000;
      while (!existsSync(out) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(spawned.queueClaim).toBeTruthy();
      expect(readFileSync(out, "utf8")).toBe(spawned.queueClaim!);
    } finally {
      process.argv[1] = savedScript;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
