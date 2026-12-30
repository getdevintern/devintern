/** CI failures whose jobs GitHub never started: one comment, no repair. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CiFailureWatcherAcquirer } from "../src/lib/acquirers/ci-failure-watcher";
import type { CiFixResult } from "../src/lib/acquirers/ci-failure-watcher";
import { createGitHubCiProvider } from "../src/lib/code-host/github/ci-provider";
import type {
  WatchedStatusState,
  WatchedWorkflowRun,
} from "../src/lib/code-host/github/ci-provider";
import { actionJobsSchema } from "../src/lib/code-host/github/response-schemas";
import { createUnstartedJobsReader } from "../src/lib/code-host/github/unstarted-jobs";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

const REPO = "acme/widgets";
const SHA1 = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
const SHA2 = "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222";
const REASON =
  "The job was not started because recent account payments have failed or your " +
  "spending limit needs to be increased.";

type Job = Record<string, unknown>;
let nextJobId = 1;
const job = (over: Job): Job => ({
  id: nextJobId++,
  name: "job",
  status: "completed",
  conclusion: "failure",
  ...over,
});
/** As GitHub returned it for a blocked account: no `steps` at all. */
const blocked = (over: Job = {}) => job({ runner_id: 0, runner_name: "", ...over });
const executed = (over: Job = {}) =>
  job({ runner_id: 7, runner_name: "runner", steps: [{ name: "test" }], ...over });

describe("CI jobs that GitHub never started", () => {
  let dir: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;
  let headSha: string;
  let runs: WatchedWorkflowRun[];
  let status: WatchedStatusState;
  /** Jobs per workflow run; a missing entry makes the request fail. */
  let jobs: Map<number, Job[]>;
  let jobReads: number;
  let readAnnotations: (path: string) => unknown;
  let repairs: number;
  let repairResult: CiFixResult;
  let comments: string[];
  let logs: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-unstarted-"));
    const dbPath = join(dir, "queue.db");
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
    workerState.recordAgentPr({ repo: REPO, prNumber: 42 });
    headSha = SHA1;
    runs = [run(101)];
    status = { state: "pending", total_count: 0, statuses: [] };
    jobs = new Map([[101, [blocked(), blocked(), blocked()]]]);
    jobReads = 0;
    readAnnotations = () => [{ annotation_level: "failure", message: REASON }];
    repairs = 0;
    repairResult = true;
    comments = [];
    logs = [];
    const capture = (...args: unknown[]) => void logs.push(args.join(" "));
    spies = [
      spyOn(console, "log").mockImplementation(capture),
      spyOn(console, "warn").mockImplementation(capture),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    queue.close();
    workerState.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function run(id: number, over: Partial<WatchedWorkflowRun> = {}): WatchedWorkflowRun {
    return {
      id,
      name: `workflow-${id}`,
      status: "completed",
      conclusion: "failure",
      run_attempt: 1,
      ...over,
    };
  }

  /** A watcher as a (re)started worker builds it, on the shared state. */
  function watcher(admissionsBlocked = () => false): CiFailureWatcherAcquirer {
    const same = { etag: "e", notModified: false };
    return new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      maxAttempts: 3,
      admissionsBlocked,
      provider: createGitHubCiProvider({
        fetchPr: async () => ({ ...same, data: { state: "open", head: { sha: headSha } } }),
        fetchWorkflowRuns: async () => ({ ...same, data: runs }),
        fetchCommitStatus: async () => ({ ...same, data: status }),
        fetchFailingJobLogs: async () => null,
        unstartedJobs: createUnstartedJobsReader(() => ({
          getWorkflowRunJobs: async (_owner, _repo, runId) => {
            jobReads++;
            const found = jobs.get(runId);
            if (!found) throw new Error("GitHub API error (500): oops");
            return actionJobsSchema.parse({ jobs: found }).jobs;
          },
          conditionalGet: async <T>(path: string) => ({
            data: readAnnotations(path) as T,
            notModified: false,
          }),
        })),
        postComment: async (_repo, _n, body) => void comments.push(body),
      }),
      fixPr: async () => {
        repairs++;
        return repairResult;
      },
    });
  }

  const state = () => workerState.getCiFixState(REPO, 42);

  async function expectRepair(): Promise<void> {
    await watcher().tick();
    expect(repairs).toBe(1);
    expect(comments).toEqual([]);
  }

  test("posts one comment, starts no agent and counts no attempt", async () => {
    const paths: string[] = [];
    readAnnotations = (path) => {
      paths.push(path);
      return [
        { annotation_level: "warning", message: "Unrelated." },
        { annotation_level: "failure", message: `${REASON} cc @acme` },
      ];
    };
    const ci = watcher();
    await ci.tick();
    await ci.tick();
    await watcher().tick();

    expect(repairs).toBe(0);
    expect(jobReads).toBe(1);
    expect(paths).toEqual([
      `/repos/${REPO}/check-runs/${String(jobs.get(101)![0]!.id)}/annotations`,
    ]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("- workflow-101");
    expect(comments[0]).toContain(`> ${REASON}`);
    expect(comments[0]).not.toContain("@acme");
    expect(comments[0]).toContain("re-run the checks");
    expect(state()).toEqual({ consecutiveFailures: 0 });
    expect(logs.filter((line) => line.includes("never started; not repairing"))).toHaveLength(1);
  });

  test("covers several workflows with one comment and one copy of the reason", async () => {
    runs = [run(101), run(102)];
    jobs.set(102, [blocked()]);
    await watcher().tick();
    expect(repairs).toBe(0);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("- workflow-102");
    expect(comments[0]!.split(REASON)).toHaveLength(2);
  });

  test("comments without the reason when annotations are unreadable", async () => {
    readAnnotations = () => {
      throw new Error("GitHub API error (403): Resource not accessible by integration");
    };
    await watcher().tick();
    expect(repairs).toBe(0);
    expect(comments).toHaveLength(1);
    expect(comments[0]).not.toContain("GitHub's reason");
  });

  test("repairs a re-run on the same commit that fails for real", async () => {
    const ci = watcher();
    await ci.tick();
    runs = [run(101, { status: "in_progress", conclusion: null, run_attempt: 2 })];
    await ci.tick();
    expect(repairs).toBe(0);

    runs = [run(101, { run_attempt: 2 })];
    jobs.set(101, [executed()]);
    await ci.tick();
    expect(repairs).toBe(1);
    expect(comments).toHaveLength(1);
  });

  test("does not comment again when a re-run is not started either; a new commit does", async () => {
    await watcher().tick();
    runs = [run(101, { run_attempt: 2 })];
    await watcher().tick();
    expect(comments).toHaveLength(1);

    headSha = SHA2;
    runs = [run(201)];
    jobs.set(201, [blocked()]);
    await watcher().tick();
    expect(comments).toHaveLength(2);
    expect(repairs).toBe(0);
  });

  test("a re-run request cut off by a restart is not reported as a failed repair", async () => {
    workerState.setCiFixState(REPO, 42, { consecutiveFailures: 1, rerunSha: SHA1 });
    runs = [run(101, { run_attempt: 2 })];
    const ci = watcher();
    await ci.tick();
    await ci.tick();
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("did not start");
  });

  test("repairs when only some failed jobs of a run never started", async () => {
    jobs.set(101, [blocked(), executed()]);
    await expectRepair();
  });

  test("repairs when another failing run did start", async () => {
    runs = [run(101), run(102)];
    jobs.set(102, [executed()]);
    await expectRepair();
  });

  test("repairs when a commit status fails as well", async () => {
    status = {
      state: "failure",
      total_count: 1,
      statuses: [{ id: 5, state: "failure", context: "ci/external" }],
    };
    await expectRepair();
    expect(jobReads).toBe(0);
  });

  test("repairs when the jobs cannot be read", async () => {
    jobs.clear();
    await expectRepair();
  });

  test.each<[string, () => Job[]]>([
    ["no failed job", () => []],
    ["a missing runner id", () => [job({})]],
    ["an unreadable runner id", () => [job({ runner_id: "0" })]],
    ["a runner but no steps", () => [job({ runner_id: 7, steps: [] })]],
    ["steps but no runner id", () => [executed({ runner_id: 0 })]],
    ["a full page of jobs", () => Array.from({ length: 100 }, () => blocked())],
    ["only cancelled jobs", () => [blocked({ conclusion: "cancelled" })]],
    [
      "a job waiting for a runner",
      () => [job({ status: "queued", conclusion: null, runner_id: null, steps: [] })],
    ],
  ])("does not take %s for never started", async (_name, list) => {
    jobs.set(101, list());
    await expectRepair();
  });

  test("cancelled and successful jobs do not hide that every failed job never started", async () => {
    jobs.set(101, [
      blocked({ runner_id: null, steps: [] }),
      blocked({ conclusion: "cancelled" }),
      executed({ conclusion: "success" }),
    ]);
    await watcher().tick();
    expect(repairs).toBe(0);
    expect(comments).toHaveLength(1);
  });

  test("asks once about a started run while its repair is held", async () => {
    jobs.set(101, [executed()]);
    const ci = watcher(() => true);
    await ci.tick();
    await ci.tick();
    expect(repairs).toBe(0);
    expect(jobReads).toBe(1);
  });
});
