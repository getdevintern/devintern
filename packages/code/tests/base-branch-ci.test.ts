/** Reading a base branch's CI from GitHub Actions, and merging the base on request. */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ReviewPollingAcquirer } from "../src/lib/acquirers/review-polling";
import { createBaseBranchCiReader } from "../src/lib/code-host/github/base-branch-ci";
import type { ActionJob, WorkflowRunSummary } from "../src/lib/code-host/github/reviews-types";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

const REPO = "acme/widgets";

describe("createBaseBranchCiReader", () => {
  const run = (id: number, name: string, status: string, conclusion: string | null) =>
    ({ id, name, status, conclusion, run_attempt: 1 }) satisfies WorkflowRunSummary;
  const job = (id: number, conclusion: string) =>
    ({ id, name: `job-${id}`, status: "completed", conclusion }) as ActionJob;

  function reader(runs: WorkflowRunSummary[], jobs: ActionJob[], tip: string | null = "tip") {
    return createBaseBranchCiReader(
      () => ({
        getWorkflowRunsForSha: async (_owner, _repo, sha) => (sha === "tip" ? runs : []),
        getWorkflowRunJobs: async () => jobs,
        getJobLogs: async (_owner, _repo, id) => (id === 13 ? null : `log ${id}`),
      }),
      async () => tip,
    );
  }

  test("reports the latest run per workflow and leaves out runs without a verdict", async () => {
    const runs = [
      run(1, "CI", "completed", "failure"),
      run(5, "CI", "completed", "success"),
      run(2, "Docs", "completed", "timed_out"),
      run(3, "E2E", "in_progress", null),
      run(4, "Deploy", "completed", "cancelled"),
    ];
    expect(await reader(runs, []).fetchCi(REPO, "main")).toEqual({
      sha: "tip",
      checks: [
        { name: "CI", state: "success", workflowRunId: 5, runAttempt: 1 },
        { name: "Docs", state: "failure", workflowRunId: 2, runAttempt: 1 },
        { name: "E2E", state: "pending", workflowRunId: 3, runAttempt: 1 },
      ],
    });
    expect(await reader(runs, [], null).fetchCi(REPO, "main")).toBeNull();
  });

  test("returns the failed jobs' logs only when it has all of them", async () => {
    const logs = (jobs: ActionJob[]) => reader([], jobs).fetchFailedJobLogs(REPO, 1);
    expect(await logs([job(11, "failure"), job(12, "success")])).toEqual([
      { name: "job-11", log: "log 11" },
    ]);
    expect(await logs([job(11, "failure"), job(13, "failure")])).toBeNull();
    expect(await logs([20, 21, 22, 23, 24, 25].map((id) => job(id, "failure")))).toBeNull();
  });
});

describe("a base merge requested by the CI watcher", () => {
  async function poll(options: {
    requested: boolean;
    mergeableState: string;
    scheduled?: boolean;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "base-merge-request-"));
    const dbPath = join(dir, "queue.db");
    const workerState = new WorkerState(dbPath);
    const queue = new WebhookQueue({ dbPath });
    const log = spyOn(console, "log").mockImplementation(() => {});
    workerState.recordAgentPr({ repo: REPO, prNumber: 42 });
    const merges: number[] = [];
    const asked: string[] = [];
    try {
      const acquirer = new ReviewPollingAcquirer({
        intervalSeconds: 60,
        quietPeriodSeconds: 0,
        workerState,
        queue,
        ...(options.scheduled
          ? { conflictSchedule: { interval: "7d", intervalMs: 7 * 86_400_000 } }
          : {}),
        github: {
          fetchPr: async () => ({
            data: {
              state: "open",
              mergeable_state: options.mergeableState,
              head: { sha: "head1", ref: "feature/x", repo: { full_name: REPO } },
              base: { sha: "base1", ref: "main" },
            },
            notModified: false,
          }),
          fetchReviews: async () => ({ data: [], notModified: false }),
          fetchReviewCommentsSince: async () => [],
          userHasPushAccess: async () => true,
        },
        addressPr: async () => true,
        baseMergeRequested: (_repo, _n, headSha) => {
          asked.push(headSha);
          return options.requested;
        },
        resolveConflicts: async (_repo, n) => {
          merges.push(n);
          return { outcome: "clean", message: "merged" };
        },
      });
      for (let i = 0; i < 2; i++) {
        await acquirer.tick();
        await acquirer.waitForBaseSyncs();
      }
      expect(new Set(asked)).toEqual(new Set(["head1"]));
      return merges;
    } finally {
      log.mockRestore();
      workerState.close();
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("merges a clean PR once, also outside the conflict window", async () => {
    expect(await poll({ requested: false, mergeableState: "unstable" })).toEqual([]);
    expect(await poll({ requested: true, mergeableState: "unstable" })).toEqual([42]);
    expect(await poll({ requested: true, mergeableState: "clean", scheduled: true })).toEqual([42]);
  });

  test("waits for GitHub's verdict, and for the window when the PR conflicts", async () => {
    expect(await poll({ requested: true, mergeableState: "unknown" })).toEqual([]);
    expect(await poll({ requested: true, mergeableState: "dirty", scheduled: true })).toEqual([]);
  });
});
