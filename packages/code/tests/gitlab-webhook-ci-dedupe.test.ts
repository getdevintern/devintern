/**
 * A branch pipeline and an MR pipeline for one push each send a failed
 * Pipeline Hook with a different pipeline id. Both match the registered MR,
 * but the repair reads the whole CI snapshot for the head SHA, so only one
 * CI-repair run may start for the same failures.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const realWatcher = { ...(await import("../src/lib/acquirers/ci-failure-watcher")) };
const realReviews = { ...(await import("../src/lib/code-host/gitlab/reviews")) };

const HEAD = "a".repeat(40);
let failures = [{ externalId: "job:42:sha:1", name: "unit", conclusion: "failed", jobId: 1 }];
let fixResult: boolean | "deferred" | "superseded" = true;
const fixRuns: string[] = [];

mock.module("../src/lib/acquirers/ci-failure-watcher", () => ({
  ...realWatcher,
  runCiFixViaCli: async (
    _repo: string,
    _pr: number,
    _path: string,
    opts: { expectedHeadSha?: string },
  ) => {
    fixRuns.push(opts.expectedHeadSha ?? "");
    return fixResult;
  },
}));

mock.module("../src/lib/code-host/gitlab/reviews", () => ({
  ...realReviews,
  GitLabReviewsClient: class {
    async getChangeRequest() {
      return { state: "opened", head: { sha: HEAD, ref: "feature/a" }, base: { sha: "b" } };
    }
    async getCiSnapshot() {
      return { state: "failure", failures, jobIds: failures.map((failure) => failure.jobId) };
    }
    async getJobTraces() {
      return "trace";
    }
  },
}));

const { PROVIDER_BLOCK_COOLDOWN_MS } = await import("../src/lib/worker/failover-types");
const { normalizeGitLabWebhook } = await import("../src/lib/code-host/gitlab/webhook");
const { WebhookQueue } = await import("../src/lib/state/webhook-queue");
const { WorkerState } = await import("../src/lib/state/worker-state");
const { processGitLabWithPersistence } = await import("../src/lib/webhook/gitlab-webhook");
const { reviewQueue, runtime } = await import("../src/lib/webhook/runtime");
const { resetWorkerFailover, startWorkerFailover, WorkerFailover } =
  await import("../src/lib/worker/failover");

afterAll(() => {
  mock.module("../src/lib/acquirers/ci-failure-watcher", () => ({ ...realWatcher }));
  mock.module("../src/lib/code-host/gitlab/reviews", () => ({ ...realReviews }));
});

const ENV_KEYS = [
  "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST",
  "GITLAB_CODE_HOST_TOKEN",
  "WEBHOOK_QUEUE_DB",
];

describe("GitLab webhook CI repair dedupe", () => {
  let dir: string;
  let workerState: InstanceType<typeof WorkerState>;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gitlab-ci-dedupe-"));
    const dbPath = join(dir, "queue.db");
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true";
    process.env.GITLAB_CODE_HOST_TOKEN = "test-token";
    process.env.WEBHOOK_QUEUE_DB = dbPath;
    workerState = new WorkerState(dbPath);
    workerState.recordAgentChangeRequest(
      {
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
        projectId: "42",
        projectPath: "acme/widgets",
        number: 7,
        webUrl: "https://gitlab.com/acme/widgets/-/merge_requests/7",
      },
      { branch: "feature/a" },
    );
    runtime.queue = new WebhookQueue({ dbPath });
    fixRuns.length = 0;
    fixResult = true;
    failures = [{ externalId: "job:42:sha:1", name: "unit", conclusion: "failed", jobId: 1 }];
  });

  afterEach(() => {
    runtime.queue?.close();
    runtime.queue = null;
    workerState.close();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function failedPipeline(pipelineId: number, mergeRequestIid?: number) {
    const event = normalizeGitLabWebhook("Pipeline Hook", {
      project: { id: 42, path_with_namespace: "acme/widgets" },
      object_attributes: {
        id: pipelineId,
        iid: pipelineId,
        status: "failed",
        ref: "feature/a",
        sha: HEAD,
      },
      ...(mergeRequestIid ? { merge_request: { iid: mergeRequestIid } } : {}),
    });
    const [target] = workerState.listOpenAgentChangeRequests();
    return { event: event!, target: target! };
  }

  test("branch and MR pipelines for the same SHA start one repair run", async () => {
    const branch = failedPipeline(101);
    const mr = failedPipeline(102, 7);
    expect(branch.event.failure?.externalId).not.toBe(mr.event.failure?.externalId);

    await processGitLabWithPersistence(undefined, branch);
    await processGitLabWithPersistence(undefined, mr);

    expect(fixRuns).toEqual([HEAD]);
  });

  test("the other pipeline's copy of a failure, seen later, does not rerun repair", async () => {
    // Branch pipeline's unit job fails while the MR pipeline is still running.
    await processGitLabWithPersistence(undefined, failedPipeline(101));
    // MR pipeline's own unit job (different job id) fails later; the live
    // snapshot now holds both failures.
    failures = [
      ...failures,
      { externalId: "job:42:sha:9", name: "unit", conclusion: "failed", jobId: 9 },
    ];
    await processGitLabWithPersistence(undefined, failedPipeline(102, 7));

    expect(fixRuns).toEqual([HEAD]);
  });

  test("a new failure at the same SHA still runs repair", async () => {
    await processGitLabWithPersistence(undefined, failedPipeline(101));
    failures = [
      ...failures,
      { externalId: "job:42:sha:2", name: "lint", conclusion: "failed", jobId: 2 },
    ];
    await processGitLabWithPersistence(undefined, failedPipeline(102, 7));

    expect(fixRuns).toEqual([HEAD, HEAD]);
  });

  test("a failed repair stays retryable by the next delivery", async () => {
    fixResult = false;
    await expect(processGitLabWithPersistence(undefined, failedPipeline(101))).rejects.toThrow(
      "GitLab CI repair did not complete",
    );
    fixResult = true;
    await processGitLabWithPersistence(undefined, failedPipeline(102, 7));

    expect(fixRuns).toEqual([HEAD, HEAD]);
  });

  test("a superseded repair settles the delivery without recording its jobs as repaired", async () => {
    const { CI_REPAIR_SOURCE, ciRepairKey } = await import("../src/lib/webhook/gitlab-webhook");
    const key = ciRepairKey("https://gitlab.com:acme/widgets!7", HEAD, failures);
    fixResult = "superseded";
    let settled: string | undefined;
    await processGitLabWithPersistence(undefined, failedPipeline(101), (outcome) => {
      settled = outcome;
    });

    expect(fixRuns).toEqual([HEAD]);
    expect(settled).toBe("handled");
    expect(runtime.queue!.isInFlight(CI_REPAIR_SOURCE, key)).toBe(false);
    expect(runtime.queue!.hasProcessed(CI_REPAIR_SOURCE, key)).toBe(true);
    expect(runtime.queue!.hasProcessed(CI_REPAIR_SOURCE, `${key}#job:1`)).toBe(false);
  });

  test("a retried job that fails again at the same SHA reruns repair once", async () => {
    // First repair exits 0 without pushing (agent judged the failure flaky).
    await processGitLabWithPersistence(undefined, failedPipeline(101));
    // User clicks Retry: GitLab replaces job 1 with job 3, which fails too.
    failures = [{ externalId: "job:42:sha:3", name: "unit", conclusion: "failed", jobId: 3 }];
    await processGitLabWithPersistence(undefined, failedPipeline(101));
    // A duplicate delivery for the same retried job does not run again.
    await processGitLabWithPersistence(undefined, failedPipeline(101));

    expect(fixRuns).toEqual([HEAD, HEAD]);
  });

  test("a delivery whose repair key is still in flight does not start a second repair", async () => {
    const { CI_REPAIR_SOURCE, ciRepairKey } = await import("../src/lib/webhook/gitlab-webhook");
    const key = ciRepairKey("https://gitlab.com:acme/widgets!7", HEAD, failures);
    expect(runtime.queue!.beginDelivery(CI_REPAIR_SOURCE, key)).toBe("started");
    let settled: string | undefined;
    await expect(
      processGitLabWithPersistence(undefined, failedPipeline(101), (outcome) => {
        settled = outcome;
      }),
    ).rejects.toThrow("GitLab CI repair already in progress");

    expect(settled).toBe("transient");
    expect(fixRuns).toEqual([]);
  });

  test("a network block requeues the repair without recording a usage limit", async () => {
    const realNow = Date.now.bind(Date);
    // The harness clock runs behind, so the cooldown ends 300ms from now.
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code",
      now: () => realNow() - PROVIDER_BLOCK_COOLDOWN_MS + 300,
      log: () => {},
    });
    try {
      failover.reportProviderBlocked("claude-code");
      fixResult = "deferred";
      let settled: string | undefined;
      await processGitLabWithPersistence(undefined, failedPipeline(101), (outcome) => {
        settled = outcome;
      });

      expect(settled).toBeUndefined();
      expect(failover.windows()).toEqual({});

      fixResult = true;
      await Bun.sleep(500);
      await reviewQueue.onIdle();
      expect(settled).toBe("handled");
      expect(fixRuns).toEqual([HEAD, HEAD]);
    } finally {
      resetWorkerFailover();
    }
  });

  describe("a repair its child deferred", () => {
    let failover: InstanceType<typeof WorkerFailover>;
    const spyOnTimers = () => spyOn(globalThis, "setTimeout");
    let timers: ReturnType<typeof spyOnTimers>;

    beforeEach(() => {
      fixResult = "deferred";
      failover = new WorkerFailover({
        checkInstalled: false,
        raw: "claude-code,codex",
        log: () => {},
        onPause: () => reviewQueue.pause(),
      });
      runtime.failover = failover;
      timers = spyOnTimers();
    });

    afterEach(() => {
      // Also drops a retry the test left scheduled.
      for (const result of timers.mock.results) {
        if (result.type === "return") clearTimeout(result.value);
      }
      timers.mockRestore();
      failover.stop();
      runtime.failover = null;
      reviewQueue.clear();
      reviewQueue.start();
    });

    test("records no limit on a usable harness and retries later", async () => {
      const queued = failedPipeline(101);
      const id = runtime.queue!.enqueue("gitlab:ci", queued);
      await processGitLabWithPersistence(id, queued);

      expect(failover.manager.windows()).toEqual({});
      expect(failover.activeName).toBe("claude-code");
      expect(runtime.queue!.getEvent(id)).toMatchObject({ status: "pending", attempts: 0 });
      expect(fixRuns).toEqual([HEAD]);
      expect(reviewQueue.size).toBe(0);
      expect(timers.mock.calls.map(([, delay]) => delay)).toContain(60_000);
    });

    test("keeps the recorded windows and waits in the paused queue when all are limited", async () => {
      const untilMs = Date.now() + 5 * 60_000;
      failover.reportFromHint({ untilMs, source: "event" }, "claude-code");
      failover.reportFromHint({ untilMs, source: "event" }, "codex");

      await processGitLabWithPersistence(undefined, failedPipeline(101));

      expect(failover.manager.windows()).toEqual({ "claude-code": untilMs, codex: untilMs });
      expect(failover.manager.limitState("codex")).toEqual({ source: "event" });
      expect(reviewQueue.isPaused).toBe(true);
      expect(reviewQueue.size).toBe(1);
    });
  });
});
