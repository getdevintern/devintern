/** The CI watcher holds a PR whose base branch fails the same check for the same reason. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  BASE_HOLD_LIMIT_MS,
  BASE_MERGE_WAIT_MS,
  BASE_RESULT_WAIT_MS,
  isBaseMergeRequested,
} from "../src/lib/acquirers/ci-base-hold";
import { CiFailureWatcherAcquirer } from "../src/lib/acquirers/ci-failure-watcher";
import type { BaseBranchCi, BaseCheck, CiJobLog } from "../src/lib/code-host/ci-provider";
import { createGitHubCiProvider } from "../src/lib/code-host/github/ci-provider";
import type {
  WatchedStatusState,
  WatchedWorkflowRun,
} from "../src/lib/code-host/github/ci-provider";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

const REPO = "acme/widgets";
const HEAD = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
const HEAD2 = "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222";
const BASE1 = "cccc3333cccc3333cccc3333cccc3333cccc3333";
const BASE2 = "dddd4444dddd4444dddd4444dddd4444dddd4444";
const LINT = "##[error]src/state.ts:1004:2: File has too many lines (1004).";
const OWN = "##[error]src/own.ts:3:1: Unexpected any.";
const START = 1_800_000_000_000;

describe("CI repair while the base branch is failing", () => {
  let dir: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;
  let clock: number;
  let headSha: string;
  let runs: WatchedWorkflowRun[];
  let status: WatchedStatusState;
  let base: BaseBranchCi | null | Error;
  let jobLogs: Map<number, string | null>;
  let reads: { base: number; logs: number[] };
  let prNotModified: boolean;
  let repairs: number[];
  let repairPushes: boolean;
  let comments: string[];
  let logs: string[];
  let canMerge: boolean;
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-base-hold-"));
    workerState = new WorkerState(join(dir, "queue.db"));
    queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    workerState.recordAgentPr({ repo: REPO, prNumber: 42 });
    clock = START;
    headSha = HEAD;
    runs = [run(101)];
    status = { state: "pending", total_count: 0, statuses: [] };
    base = { sha: BASE1, checks: [check("failure", 901)] };
    jobLogs = new Map([
      [101, LINT],
      [901, LINT],
    ]);
    reads = { base: 0, logs: [] };
    prNotModified = false;
    repairs = [];
    repairPushes = true;
    comments = [];
    logs = [];
    canMerge = true;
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
    return { id, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, ...over };
  }

  function check(state: BaseCheck["state"], workflowRunId: number, name = "CI"): BaseCheck {
    return { name, state, workflowRunId, runAttempt: 1 };
  }

  /** A watcher as a (re)started worker builds it, on the shared state. */
  function watcher(maxAttempts = 3, comparesBase = true): CiFailureWatcherAcquirer {
    const same = { etag: "e", notModified: false };
    return new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      maxAttempts,
      now: () => clock,
      canMergeBase: () => canMerge,
      provider: createGitHubCiProvider({
        fetchPr: async (_repo, _n, etag) =>
          prNotModified && etag
            ? { data: null, etag, notModified: true }
            : {
                ...same,
                data: { state: "open", head: { sha: headSha }, base: { ref: "main" } },
              },
        fetchWorkflowRuns: async () => ({ ...same, data: runs }),
        fetchCommitStatus: async () => ({ ...same, data: status }),
        fetchFailingJobLogs: async () => LINT,
        ...(comparesBase
          ? {
              baseBranch: {
                fetchCi: async (_repo: string, branch: string) => {
                  expect(branch).toBe("main");
                  reads.base++;
                  if (base instanceof Error) throw base;
                  return base;
                },
                fetchFailedJobLogs: async (
                  _repo: string,
                  id: number,
                ): Promise<CiJobLog[] | null> => {
                  reads.logs.push(id);
                  const log = jobLogs.get(id);
                  return log ? [{ name: "verify", log }] : null;
                },
              },
            }
          : {}),
        postComment: async (_repo, _n, body) => void comments.push(body),
      }),
      fixPr: async (_repo, n) => {
        repairs.push(n);
        return repairPushes;
      },
    });
  }

  const state = () => workerState.getCiFixState(REPO, 42);
  const requested = (sha = headSha) => isBaseMergeRequested(workerState, REPO, 42, sha, clock);
  const holdLines = () => logs.filter((line) => line.includes("also fails on the base branch"));

  test("the same failure starts no agent, keeps the budget, and is logged once", async () => {
    workerState.setCiFixState(REPO, 42, { consecutiveFailures: 3 });
    const ci = watcher();
    for (let i = 0; i < 4; i++) await ci.tick();
    expect(repairs).toEqual([]);
    expect(comments).toEqual([]);
    expect(state().consecutiveFailures).toBe(3);
    expect(holdLines()).toHaveLength(1);
    expect(holdLines()[0]).toContain("CI also fails on the base branch main @ cccc333");
    // The logs of both finished runs are downloaded once, not on every poll.
    expect([...reads.logs].sort()).toEqual([101, 901]);
  });

  test("the hold and its log line survive a restart, also when the PR is a 304", async () => {
    await watcher().tick();
    prNotModified = true;
    clock += 60_000;
    await watcher().tick();
    expect(repairs).toEqual([]);
    expect(holdLines()).toHaveLength(1);
    expect(state().baseHold).toMatchObject({ headSha: HEAD, baseSha: BASE1, since: START });
  });

  test("a new failing base commit is named once", async () => {
    const ci = watcher();
    await ci.tick();
    base = { sha: BASE2, checks: [check("failure", 902)] };
    jobLogs.set(902, LINT);
    await ci.tick();
    await ci.tick();
    expect(holdLines()).toHaveLength(2);
    expect(holdLines()[1]).toContain("dddd444");
    expect(state().baseHold?.since).toBe(START);
  });

  test("PRs on the same base share one base lookup per poll", async () => {
    workerState.recordAgentPr({ repo: REPO, prNumber: 43 });
    await watcher().tick();
    expect(reads.base).toBe(1);
    expect(reads.logs.filter((id) => id === 901)).toHaveLength(1);
    expect(repairs).toEqual([]);
  });

  test.each<[string, () => void]>([
    ["a different failure in the same check", () => jobLogs.set(101, OWN)],
    ["the base's failure plus one of its own", () => jobLogs.set(101, `${LINT}\n${OWN}`)],
    ["only part of the base's failures left", () => jobLogs.set(901, `${LINT}\n${OWN}`)],
    ["a log without a recognizable cause", () => jobLogs.set(101, "it broke").set(901, "it broke")],
    ["an unreadable PR log", () => jobLogs.set(101, null)],
    ["an unreadable base log", () => jobLogs.set(901, null)],
    ["a green base", () => (base = { sha: BASE1, checks: [check("success", 901)] })],
    ["a base without that check", () => (base = { sha: BASE1, checks: [] })],
    ["an unreadable base branch", () => (base = null)],
    ["a failed base lookup", () => (base = new Error("GitHub API error (403): Forbidden"))],
    [
      "another workflow that passes on the base",
      () => {
        runs = [run(101), run(102, { name: "Docs" })];
        base = { sha: BASE1, checks: [check("failure", 901), check("success", 903, "Docs")] };
      },
    ],
    [
      "a commit status, which has no log",
      () => {
        runs = [];
        const failed = { id: 5, state: "failure", context: "CI" };
        status = { state: "failure", total_count: 1, statuses: [failed] };
      },
    ],
  ])("repairs as before: %s", async (_name, arrange) => {
    arrange();
    await watcher().tick();
    expect(repairs).toEqual([42]);
    expect(state()).toMatchObject({ consecutiveFailures: 1, baseHold: undefined });
  });

  test("another ESLint error with the same total is the PR's own failure", async () => {
    const eslint = (file: string, rule: string) =>
      `/work/${file}\n  3:5  error  Nope  ${rule}\n\n✖ 1 problem (1 error, 0 warnings)`;
    jobLogs.set(101, eslint("b.ts", "no-explicit-any"));
    jobLogs.set(901, eslint("a.ts", "no-unused-vars"));
    await watcher().tick();
    expect(repairs).toEqual([42]);
    expect(holdLines()).toEqual([]);
  });

  test("a provider without a base lookup (GitLab) repairs as before", async () => {
    await watcher(3, false).tick();
    expect(repairs).toEqual([42]);
    expect(reads.base).toBe(0);
  });

  test("a PR whose own CI is green never asks about its base", async () => {
    runs = [run(101, { conclusion: "success" })];
    await watcher().tick();
    expect(reads.base).toBe(0);
    expect(state().baseHold).toBeUndefined();
  });

  test("an own failure that appears during the hold is repaired", async () => {
    const ci = watcher();
    await ci.tick();
    runs = [run(101), run(102, { name: "Docs" })];
    base = { sha: BASE1, checks: [check("failure", 901), check("success", 903, "Docs")] };
    await ci.tick();
    expect(repairs).toEqual([42]);
  });

  test("a recovered base is merged into the PR, whose new failure is then its own", async () => {
    const ci = watcher();
    await ci.tick();
    expect(requested()).toBe(false);

    // The fix lands: no run yet, then running, then green.
    base = { sha: BASE2, checks: [] };
    await ci.tick();
    base = { sha: BASE2, checks: [check("pending", 902)] };
    clock += 2 * BASE_RESULT_WAIT_MS;
    await ci.tick();
    expect(requested()).toBe(false);
    base = { sha: BASE2, checks: [check("success", 902)] };
    await ci.tick();
    expect(requested()).toBe(true);
    await watcher().tick();
    expect(logs.filter((line) => line.includes("merging it into the PR"))).toHaveLength(1);
    expect(repairs).toEqual([]);

    headSha = HEAD2;
    expect(requested()).toBe(false);
    runs = [run(201, { status: "in_progress", conclusion: null })];
    await ci.tick();
    expect(repairs).toEqual([]);
    runs = [run(201)];
    jobLogs.set(201, OWN);
    await ci.tick();
    expect(repairs).toEqual([42]);
    expect(state()).toMatchObject({ consecutiveFailures: 1, baseHold: undefined });
  });

  test("a green result after the merge ends the hold", async () => {
    const ci = watcher();
    await ci.tick();
    base = { sha: BASE2, checks: [check("success", 902)] };
    await ci.tick();
    headSha = HEAD2;
    runs = [run(201, { conclusion: "success" })];
    await ci.tick();
    expect(state().baseHold).toBeUndefined();
    expect(repairs).toEqual([]);
  });

  test("a base that now fails for another reason is merged in as well", async () => {
    const ci = watcher();
    await ci.tick();
    base = { sha: BASE2, checks: [check("failure", 902)] };
    jobLogs.set(902, OWN);
    await ci.tick();
    expect(requested()).toBe(true);
    expect(repairs).toEqual([]);
  });

  test("a merge that never happens, or is switched off, falls back to a repair", async () => {
    const ci = watcher();
    await ci.tick();
    base = { sha: BASE2, checks: [check("success", 902)] };
    await ci.tick();
    clock += BASE_MERGE_WAIT_MS - 1;
    await ci.tick();
    expect(repairs).toEqual([]);
    clock += 1;
    expect(requested()).toBe(false);
    await ci.tick();
    expect(repairs).toEqual([42]);

    workerState.recordAgentPr({ repo: REPO, prNumber: 43 });
    base = { sha: BASE1, checks: [check("failure", 901)] };
    await ci.tick();
    canMerge = false;
    base = { sha: BASE2, checks: [check("success", 902)] };
    await ci.tick();
    expect(repairs).toEqual([42, 43]);
  });

  test("a base that stays red ends in one escalation, across restarts and heads", async () => {
    await watcher().tick();
    clock += BASE_HOLD_LIMIT_MS / 2;
    headSha = HEAD2;
    runs = [run(201)];
    jobLogs.set(201, LINT);
    await watcher().tick();
    expect(comments).toEqual([]);
    clock += BASE_HOLD_LIMIT_MS / 2;
    await watcher().tick();
    await watcher().tick();
    expect(repairs).toEqual([]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("The base branch `main` is failing (last seen at cccc333)");
    expect(comments[0]).toContain("- CI");
    expect(state()).toMatchObject({ consecutiveFailures: 0, escalatedSha: HEAD2 });
  });

  test("a hold also ends when the base never finishes its check", async () => {
    const ci = watcher();
    await ci.tick();
    base = { sha: BASE2, checks: [check("pending", 902)] };
    clock += BASE_HOLD_LIMIT_MS;
    await ci.tick();
    await ci.tick();
    expect(comments).toHaveLength(1);
    expect(repairs).toEqual([]);
  });

  test("a held check that disappears from the base is repaired after a short wait", async () => {
    const ci = watcher();
    await ci.tick();
    base = { sha: BASE2, checks: [] };
    await ci.tick();
    clock += BASE_RESULT_WAIT_MS;
    await ci.tick();
    expect(repairs).toEqual([42]);
  });

  test("a pending base delays the repair once per head, and at most by the limit", async () => {
    repairPushes = false;
    base = { sha: BASE1, checks: [check("pending", 901)] };
    const ci = watcher();
    await ci.tick();
    clock += BASE_RESULT_WAIT_MS - 1;
    await watcher().tick();
    expect(repairs).toEqual([]);
    expect(logs.filter((line) => line.includes("still running"))).toHaveLength(1);
    clock += 1;
    await ci.tick();
    base = { sha: BASE2, checks: [check("pending", 902)] };
    await ci.tick();
    expect(repairs).toEqual([42, 42]);
  });

  test("a pending base that turns red holds, and one that turns green repairs", async () => {
    base = { sha: BASE1, checks: [check("pending", 901)] };
    const ci = watcher();
    await ci.tick();
    base = { sha: BASE1, checks: [check("failure", 901)] };
    await ci.tick();
    expect(repairs).toEqual([]);
    expect(holdLines()).toHaveLength(1);

    workerState.setCiFixState(REPO, 42, { consecutiveFailures: 0 });
    base = { sha: BASE1, checks: [check("pending", 901)] };
    await ci.tick();
    base = { sha: BASE1, checks: [check("success", 901)] };
    await ci.tick();
    expect(repairs).toEqual([42]);
  });
});

test("an existing ci_fix_state table gains the base hold, and a corrupt one is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-base-hold-state-"));
  const dbPath = join(dir, "queue.db");
  const raw = new Database(dbPath);
  raw.run(`CREATE TABLE ci_fix_state (
    repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, escalated_sha TEXT,
    updated_at INTEGER NOT NULL, PRIMARY KEY (repo, pr_number))`);
  raw.run("INSERT INTO ci_fix_state VALUES ('acme/widgets', 42, 2, NULL, 1)");
  const workerState = new WorkerState(dbPath);
  try {
    const state = workerState.getCiFixState(REPO, 42);
    expect(state).toMatchObject({ consecutiveFailures: 2, baseHold: undefined });
    raw.run("UPDATE ci_fix_state SET base_hold = '{\"checks\":1}'");
    expect(() => workerState.getCiFixState(REPO, 42)).toThrow('column "base_hold"');
    expect(isBaseMergeRequested(workerState, REPO, 42, HEAD)).toBe(false);
  } finally {
    raw.close();
    workerState.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
