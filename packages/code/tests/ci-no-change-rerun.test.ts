/** What the CI watcher does after a repair that made no change: re-run once, or escalate. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CiFailureWatcherAcquirer } from "../src/lib/acquirers/ci-failure-watcher";
import type { CiFixResult } from "../src/lib/acquirers/ci-failure-watcher";
import { createGitHubCiProvider } from "../src/lib/code-host/github/ci-provider";
import type {
  WatchedStatusState,
  WatchedWorkflowRun,
} from "../src/lib/code-host/github/ci-provider";
import { rerunFailedWorkflowJobs } from "../src/lib/code-host/github/rerun-jobs";
import {
  explainedCiFailureIds,
  latestNoChangeExplanation,
} from "../src/lib/review/ci-fix-explanation";
import type { CiFailureFeedback } from "../src/lib/review/formatter";
import { RunStore } from "../src/lib/state/run-recorder";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

const REPO = "acme/widgets";
const SHA1 = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
const SHA2 = "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222";
const DENIED = new Error("GitHub API error (403): Resource not accessible by integration");

/** How one repair ends. `die`: the child explains itself, then the worker dies. */
type Repair = "no-change" | "crash" | "push" | "die";

describe("CI repair that made no change", () => {
  let dir: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;
  let runStore: RunStore;
  let headSha: string;
  let runs: WatchedWorkflowRun[];
  let status: WatchedStatusState;
  let repairs: Repair[];
  let feedbacks: CiFailureFeedback[];
  let reruns: number[];
  let comments: string[];
  let onRerun: (runId: number) => void;
  let logs: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-no-change-"));
    const dbPath = join(dir, "queue.db");
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
    runStore = new RunStore(dbPath);
    workerState.recordAgentPr({ repo: REPO, prNumber: 42 });
    headSha = SHA1;
    runs = [run(101)];
    status = { state: "pending", total_count: 0, statuses: [] };
    repairs = [];
    feedbacks = [];
    reruns = [];
    comments = [];
    onRerun = () => {};
    logs = [];
    const capture = (...args: unknown[]) => void logs.push(args.join(" "));
    spies = [
      spyOn(console, "log").mockImplementation(capture),
      spyOn(console, "warn").mockImplementation(capture),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    runStore.close();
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

  /** The child side of one repair, recorded like `finishWithoutChanges` does. */
  function repair(feedback: CiFailureFeedback): CiFixResult {
    const outcome = repairs.shift();
    if (!outcome) throw new Error("unexpected repair");
    if (outcome === "push") return true;
    const id = runStore.createRun({ origin: "ci_fix", repo: REPO, prNumber: 42 });
    if (outcome !== "crash") {
      runStore.addStage(
        id,
        "implementation",
        "skipped",
        "explained",
        JSON.stringify({
          noChangeHeadSha: feedback.headSha,
          report: `Explanation ${feedbacks.length}.`,
          noChangeFailureIds: feedback.failureIds,
        }),
      );
    }
    runStore.finishRun(id, "failed", "CI fix agent made no changes");
    return outcome === "die" ? "deferred" : false;
  }

  /** A watcher as a (re)started worker builds it, on the shared state. */
  function watcher(maxAttempts = 3): CiFailureWatcherAcquirer {
    const same = { etag: "e", notModified: false };
    return new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      maxAttempts,
      provider: createGitHubCiProvider({
        fetchPr: async () => ({ ...same, data: { state: "open", head: { sha: headSha } } }),
        fetchWorkflowRuns: async () => ({ ...same, data: runs }),
        fetchCommitStatus: async () => ({ ...same, data: status }),
        fetchFailingJobLogs: async () => "error: boom",
        rerunFailedJobs: async (_repo, runId) => {
          reruns.push(runId);
          onRerun(runId);
        },
        postComment: async (_repo, _n, body) => void comments.push(body),
      }),
      fixPr: async (_repo, _n, feedbackPath) => {
        const feedback = JSON.parse(readFileSync(feedbackPath, "utf8")) as CiFailureFeedback;
        feedbacks.push(feedback);
        return repair(feedback);
      },
      readNoChangeExplanation: (repo, n, sha) => latestNoChangeExplanation(runStore, repo, n, sha),
      readExplainedFailureIds: (repo, n, sha) => explainedCiFailureIds(runStore, repo, n, sha),
    });
  }

  const state = () => workerState.getCiFixState(REPO, 42);

  test("a passing re-run ends the matter", async () => {
    repairs = ["no-change"];
    const ci = watcher();
    await ci.tick();
    expect(reruns).toEqual([101]);

    // GitHub may still list the old result, then shows the run in progress.
    await ci.tick();
    runs = [run(101, { status: "in_progress", conclusion: null, run_attempt: 2 })];
    await ci.tick();
    runs = [run(101, { conclusion: "success", run_attempt: 2 })];
    await ci.tick();

    expect(feedbacks).toHaveLength(1);
    expect(reruns).toEqual([101]);
    expect(comments).toEqual([]);
    expect(state().consecutiveFailures).toBe(0);

    // The green result does not allow a second re-run of this commit.
    runs = [run(102)];
    repairs = ["no-change"];
    await ci.tick();
    expect(reruns).toEqual([101]);
    expect(comments).toHaveLength(1);
  });

  test("a failing re-run gets a second repair, then a person", async () => {
    repairs = ["no-change", "no-change"];
    const ci = watcher();
    await ci.tick();
    expect(feedbacks[0]!.failures[0]!.failedOnRerun).toBeUndefined();

    runs = [run(101, { run_attempt: 2 })];
    await ci.tick();
    expect(feedbacks).toHaveLength(2);
    expect(feedbacks[1]!.failures[0]!.failedOnRerun).toBe(true);
    expect(reruns).toEqual([101]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("after 2 attempt(s)");
    expect(comments[0]).toContain("> Explanation 2.");
    expect(comments[0]).toContain("they failed again");
    expect(comments[0]).not.toContain("also an option");

    await ci.tick();
    await watcher().tick();
    expect(feedbacks).toHaveLength(2);
    expect(comments).toHaveLength(1);
  });

  test("a failing re-run is not repaired beyond the attempt budget", async () => {
    repairs = ["no-change"];
    const ci = watcher(1);
    await ci.tick();
    expect(reruns).toEqual([101]);
    expect(comments).toEqual([]);
    runs = [run(101, { run_attempt: 2 })];
    await ci.tick();
    expect(feedbacks).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("after 1 attempt(s)");
  });

  test("a crash after the failed re-run is still retried", async () => {
    repairs = ["no-change", "crash", "push"];
    const ci = watcher(4);
    await ci.tick();
    runs = [run(101, { run_attempt: 2 })];
    await ci.tick();
    expect(comments).toEqual([]);
    await ci.tick();
    expect(feedbacks).toHaveLength(3);
    expect(reruns).toEqual([101]);
    expect(comments).toEqual([]);
  });

  test("a refused re-run escalates at once, logs once per repo, and counts no repair", async () => {
    workerState.recordAgentPr({ repo: REPO, prNumber: 43 });
    onRerun = () => {
      throw DENIED;
    };
    repairs = ["no-change", "crash", "no-change"];
    const ci = watcher();
    await ci.tick();
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("after 1 attempt(s)");
    expect(comments[0]).toContain("> Explanation 1.");
    expect(comments[0]).toContain("Re-running the failed job is also an option.");
    expect(state()).toMatchObject({ consecutiveFailures: 1, escalatedSha: SHA1 });

    // A new head may ask again; the missing permission is not reported again.
    headSha = SHA2;
    runs = [run(201)];
    await ci.tick();
    expect(reruns).toEqual([101, 201]);
    expect(comments).toHaveLength(2);
    expect(logs.filter((line) => line.includes("Actions: Write"))).toHaveLength(1);
    expect(logs.some((line) => line.includes("Resource not accessible"))).toBe(false);
  });

  test("another API error escalates at once and names the error", async () => {
    onRerun = () => {
      throw new Error("GitHub API error (500): oops");
    };
    repairs = ["no-change"];
    await watcher().tick();
    expect(comments).toHaveLength(1);
    expect(logs.some((line) => line.includes("GitHub API error (500)"))).toBe(true);
  });

  test("a commit status cannot be re-run, so it escalates at once", async () => {
    runs = [];
    status = {
      state: "failure",
      total_count: 1,
      statuses: [{ id: 5, state: "failure", context: "ci/external" }],
    };
    repairs = ["no-change"];
    const ci = watcher();
    await ci.tick();
    await ci.tick();
    expect(reruns).toEqual([]);
    expect(feedbacks).toHaveLength(1);
    expect(comments).toHaveLength(1);
  });

  test("a restart between the re-run and its result neither repeats nor forgets it", async () => {
    repairs = ["no-change", "push"];
    await watcher().tick();
    await watcher().tick();
    expect(reruns).toEqual([101]);
    expect(comments).toEqual([]);
    expect(feedbacks).toHaveLength(1);

    runs = [run(101, { run_attempt: 2 })];
    await watcher().tick();
    expect(feedbacks).toHaveLength(2);
    expect(feedbacks[1]!.failures[0]!.failedOnRerun).toBe(true);
    expect(reruns).toEqual([101]);
  });

  test("a restart during the re-run request hands over instead of asking twice", async () => {
    repairs = ["no-change"];
    let atRequest: ReturnType<typeof state> | undefined;
    onRerun = () => {
      atRequest = state();
    };
    await watcher().tick();
    // What a worker that died inside the request leaves behind.
    expect(atRequest).toMatchObject({ rerunSha: SHA1, rerunAccepted: undefined });
    workerState.setCiFixState(REPO, 42, atRequest!);

    await watcher().tick();
    await watcher().tick();
    expect(reruns).toEqual([101]);
    expect(feedbacks).toHaveLength(1);
    expect(comments).toHaveLength(1);
  });

  test("a worker that dies after the explanation does not repeat the repair", async () => {
    repairs = ["die"];
    await watcher().tick();
    expect(reruns).toEqual([]);
    await watcher().tick();
    expect(feedbacks).toHaveLength(1);
    expect(reruns).toEqual([101]);
  });

  test("a new head starts fresh", async () => {
    repairs = ["no-change", "no-change"];
    const ci = watcher();
    await ci.tick();
    headSha = SHA2;
    runs = [run(201)];
    await ci.tick();
    expect(reruns).toEqual([101, 201]);
    expect(comments).toEqual([]);
    expect(state()).toMatchObject({ consecutiveFailures: 1, rerunSha: SHA2 });
  });

  test("the agent's own push does not renew the attempt budget", async () => {
    repairs = ["no-change", "push"];
    const ci = watcher(2);
    await ci.tick();
    runs = [run(101, { run_attempt: 2 })];
    await ci.tick();
    headSha = SHA2;
    runs = [run(201)];
    await ci.tick();
    expect(feedbacks).toHaveLength(2);
    expect(comments).toHaveLength(1);
    expect(comments[0]).not.toContain("failed again");
  });

  test("a crashed attempt is retried without a re-run", async () => {
    repairs = ["crash", "crash", "crash"];
    const ci = watcher();
    for (let i = 0; i < 4; i++) await ci.tick();
    expect(feedbacks).toHaveLength(3);
    expect(reruns).toEqual([]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).not.toContain("assessment");
  });
});

test("an existing ci_fix_state table gains the re-run columns", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-fix-state-"));
  const dbPath = join(dir, "queue.db");
  const raw = new Database(dbPath);
  raw.run(`CREATE TABLE ci_fix_state (
    repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, escalated_sha TEXT,
    updated_at INTEGER NOT NULL, PRIMARY KEY (repo, pr_number))`);
  raw.run("INSERT INTO ci_fix_state VALUES ('acme/widgets', 42, 2, NULL, 1)");
  raw.close();
  const workerState = new WorkerState(dbPath);
  try {
    const migrated = workerState.getCiFixState(REPO, 42);
    expect(migrated.consecutiveFailures).toBe(2);
    expect(migrated.rerunSha).toBeUndefined();
    const next = { consecutiveFailures: 1, rerunSha: SHA1, rerunAccepted: true };
    workerState.setCiFixState(REPO, 42, next);
    expect(workerState.getCiFixState(REPO, 42)).toEqual({ ...next, escalatedSha: undefined });
  } finally {
    workerState.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the GitHub re-run request is sent once, even after a server error", async () => {
  const calls: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string,
    init?: RequestInit,
  ) => {
    calls.push(`${init?.method} ${url}`);
    return Response.json({ message: "oops" }, { status: 502 });
  }) as unknown as typeof fetch);
  try {
    const client = { getToken: async () => "token" };
    await expect(rerunFailedWorkflowJobs(client, "acme", "widgets", 7)).rejects.toThrow(
      "GitHub API error (502)",
    );
    expect(calls).toEqual([
      "POST https://api.github.com/repos/acme/widgets/actions/runs/7/rerun-failed-jobs",
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});
