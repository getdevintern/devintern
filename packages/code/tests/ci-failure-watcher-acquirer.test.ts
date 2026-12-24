import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  CiFailureWatcherAcquirer,
  CI_FIX_INCOMPLETE_REASON,
  truncateCiLogs,
} from "../src/lib/acquirers/ci-failure-watcher";
import type {
  CiFailureWatcherGitHub,
  PolledCiPr,
  WatchedStatusState,
  WatchedWorkflowRun,
} from "../src/lib/code-host/github/ci-provider";
import { createGitHubCiProvider } from "../src/lib/code-host/github/ci-provider";
import type { CiConditionalResult } from "../src/lib/code-host/ci-provider";
import type { CiFixResult } from "../src/lib/acquirers/ci-failure-watcher";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { RunStore } from "../src/lib/state/run-recorder";
import { settleInProgressCiFixRun } from "../src/lib/state/orphaned-follow-ups";
import { latestNoChangeExplanation } from "../src/lib/review/ci-fix-explanation";

describe("truncateCiLogs", () => {
  test("returns null for empty input", () => {
    expect(truncateCiLogs(null)).toBeNull();
    expect(truncateCiLogs("")).toBeNull();
    expect(truncateCiLogs("   \n  \n")).toBeNull();
  });

  test("strips ANSI escape codes", () => {
    const raw = "\x1b[31mError: build failed\x1b[0m\nplain line";
    const excerpt = truncateCiLogs(raw)!;
    expect(excerpt).not.toContain("[31m");
    expect(excerpt).toContain("Error: build failed");
  });

  test("keeps lines around error markers with context", () => {
    // 120 filler lines + one error line near the top + more filler.
    const lines = Array.from({ length: 200 }, (_, i) => `pad-${String(i).padStart(4, "0")}`);
    lines[10] = "ERROR: cannot find module";
    const raw = lines.join("\n");
    const excerpt = truncateCiLogs(raw, { contextLines: 2 })!;
    expect(excerpt).toContain("ERROR: cannot find module");
    expect(excerpt).toContain("pad-0008"); // context before the error
    expect(excerpt).toContain("pad-0012"); // context after the error
    expect(excerpt).toContain("pad-0199"); // tail window always included
    // Far-away noise outside error context and tail is dropped.
    expect(excerpt).not.toContain("pad-0050");
    expect(excerpt).not.toContain("pad-0100");
  });

  test("caps output at maxChars keeping the tail", () => {
    const raw = Array.from({ length: 500 }, (_, i) => `filler ${i}`).join("\n");
    const excerpt = truncateCiLogs(raw, { maxChars: 200 })!;
    expect(excerpt.length).toBeLessThanOrEqual(210);
    expect(excerpt.startsWith("...")).toBe(true);
  });

  test("keeps the first error block and the footer when many tests fail", () => {
    const lines = ["bun test v1.3", ...Array.from({ length: 30 }, (_, i) => `ok line ${i}`)];
    lines.push(
      "error: expect(received).toBe(expected)",
      "Expected: 1",
      "Received: 2",
      "      at /repo/tests/run-harness.test.ts:42:5",
    );
    for (let i = 0; i < 100; i++) lines.push(`ok filler ${i}`);
    for (let i = 0; i < 160; i++) {
      lines.push(
        `2026-12-19T12:12:13.0258964Z (fail) runAgentHarness suite > a fairly long test name number ${i} [5.7ms]`,
      );
    }
    lines.push(" 93 fail", "Ran 8700 tests across 400 files. [60.00s]", "exit code 1");
    const maxChars = 4000;
    const excerpt = truncateCiLogs(lines.join("\n"), { maxChars })!;
    expect(excerpt.length).toBeLessThanOrEqual(maxChars);
    expect(excerpt).toContain("error: expect(received).toBe(expected)");
    expect(excerpt).toContain("at /repo/tests/run-harness.test.ts:42:5");
    expect(excerpt).toContain("more (fail) lines");
    expect(excerpt).toContain(" 93 fail");
    expect(excerpt).toContain("Ran 8700 tests");
    expect(excerpt.trimEnd().endsWith("exit code 1")).toBe(true);
    // Every non-marker line is a whole original line.
    const original = new Set(lines);
    for (const line of excerpt.split("\n")) {
      if (line !== "..." && !line.startsWith("... ")) {
        expect(original.has(line)).toBe(true);
      }
    }
  });

  test("keeps only the last maxLines lines", () => {
    const raw = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    const excerpt = truncateCiLogs(raw, { maxLines: 50 })!;
    expect(excerpt).not.toContain("line 0\n");
    expect(excerpt).not.toContain("line 100");
    expect(excerpt).toContain("line 299");
  });
});

describe("CiFailureWatcherAcquirer", () => {
  let dbPath: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;

  beforeEach(() => {
    dbPath = join(
      tmpdir(),
      `ci-watch-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
    );
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
  });

  afterEach(() => {
    workerState.close();
    queue.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  interface FakeGitHubState {
    prState: string;
    headSha?: string;
    headRepoFullName?: string;
    prEtagHit?: boolean;
    workflowRuns: WatchedWorkflowRun[];
    actionsEtagHit?: boolean;
    status?: WatchedStatusState;
    statusEtagHit?: boolean;
    jobLogs?: string | null;
    jobLogCalls?: number;
    seenPrEtag?: string;
    seenActionsEtag?: string;
    seenStatusEtag?: string;
    prCalls?: number;
    actionsCalls?: number;
    statusCalls?: number;
    /** When set, fetchPr rejects with this error instead of returning data. */
    prError?: Error;
    /** Per-repo fetchPr rejection (takes precedence over prError). */
    prErrorFor?: (repo: string, prNumber: number) => Error | undefined;
    /** When set, fetchWorkflowRuns rejects with this error. */
    actionsError?: Error;
    /** When set, fetchCommitStatus rejects with this error. */
    statusError?: Error;
  }

  function makeGithub(gh: FakeGitHubState): CiFailureWatcherGitHub {
    return {
      async fetchPr(_repo, _n, etag): Promise<CiConditionalResult<PolledCiPr>> {
        gh.prCalls = (gh.prCalls ?? 0) + 1;
        gh.seenPrEtag = etag;
        const error = gh.prErrorFor?.(_repo, _n) ?? gh.prError;
        if (error) throw error;
        if (gh.prEtagHit) {
          return { data: null, etag, notModified: true };
        }
        return {
          data: {
            state: gh.prState,
            head: gh.headSha
              ? {
                  sha: gh.headSha,
                  repo: gh.headRepoFullName ? { full_name: gh.headRepoFullName } : null,
                }
              : undefined,
          },
          etag: 'W/"pr-1"',
          notModified: false,
        };
      },
      async fetchWorkflowRuns(
        _repo,
        _sha,
        etag,
      ): Promise<CiConditionalResult<WatchedWorkflowRun[]>> {
        gh.actionsCalls = (gh.actionsCalls ?? 0) + 1;
        gh.seenActionsEtag = etag;
        if (gh.actionsError) throw gh.actionsError;
        if (gh.actionsEtagHit) {
          return { data: null, etag, notModified: true };
        }
        return { data: gh.workflowRuns, etag: 'W/"actions-1"', notModified: false };
      },
      async fetchCommitStatus(_repo, _sha, etag): Promise<CiConditionalResult<WatchedStatusState>> {
        gh.statusCalls = (gh.statusCalls ?? 0) + 1;
        gh.seenStatusEtag = etag;
        if (gh.statusError) throw gh.statusError;
        if (gh.statusEtagHit) {
          return { data: null, etag, notModified: true };
        }
        return {
          data: gh.status ?? { state: "pending", total_count: 0, statuses: [] },
          etag: 'W/"status-1"',
          notModified: false,
        };
      },
      async fetchFailingJobLogs() {
        gh.jobLogCalls = (gh.jobLogCalls ?? 0) + 1;
        return gh.jobLogs ?? null;
      },
      async postComment() {},
    };
  }

  function makeAcquirer(
    gh: FakeGitHubState,
    overrides: {
      maxAttempts?: number;
      fixResults?: CiFixResult[];
      enabled?: () => boolean;
      admissionsBlocked?: () => boolean;
      now?: () => number;
      readNoChangeExplanation?: (
        repo: string,
        prNumber: number,
        headSha: string,
      ) => string | undefined;
    } = {},
  ) {
    const fixed: string[] = [];
    const comments: string[] = [];
    const settled: string[] = [];
    const base = makeGithub(gh);
    const github: CiFailureWatcherGitHub = {
      ...base,
      postComment: async (_repo, _n, body) => {
        comments.push(body);
      },
    };
    const options: ConstructorParameters<typeof CiFailureWatcherAcquirer>[0] = {
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider(github),
      fixPr: async (repo, n) => {
        fixed.push(`${repo}#${n}`);
        return overrides.fixResults?.shift() ?? true;
      },
      settleCiFixRun: (repo, n) => {
        settled.push(`${repo}#${n}`);
      },
      enabled: overrides.enabled,
      admissionsBlocked: overrides.admissionsBlocked,
      now: overrides.now,
      readNoChangeExplanation: overrides.readNoChangeExplanation,
      verbose: false,
    };
    if (overrides.maxAttempts !== undefined) {
      options.maxAttempts = overrides.maxAttempts;
    }
    const acquirer = new CiFailureWatcherAcquirer(options);
    return { acquirer, fixed, comments, settled };
  }

  const sha1 = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
  const sha2 = "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222";

  function failingRun(id: number): WatchedWorkflowRun {
    return { id, name: `workflow-${id}`, status: "completed", conclusion: "failure" };
  }

  test("a failing completed Actions run triggers exactly one fix attempt", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [
        failingRun(101),
        { id: 102, name: "lint", status: "completed", conclusion: "success" },
      ],
    };
    const { acquirer, fixed } = makeAcquirer(gh);

    await acquirer.tick();
    expect(fixed).toEqual(["acme/widgets#42"]);

    // Same failure next tick is deduped.
    await acquirer.tick();
    expect(fixed).toEqual(["acme/widgets#42"]);
  });

  test("a failed fix settles the child's open run so a restart counts it once", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const runStore = new RunStore(dbPath);
    const runId = runStore.createRun({ origin: "ci_fix", repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(101)],
    };
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider(makeGithub(gh)),
      fixPr: async () => false,
      settleCiFixRun: (repo, prNumber) => {
        settleInProgressCiFixRun(runStore, repo, prNumber, CI_FIX_INCOMPLETE_REASON);
      },
    });

    try {
      await acquirer.tick();
      expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(1);
      expect(runStore.getRun(runId)?.status).toBe("failed");

      // The restart reap has no orphan left, so the budget stays at one.
      expect(runStore.reapOrphanedRunIds({ maxRetries: 3 })).toEqual([]);
      expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(1);
    } finally {
      runStore.close();
    }
  });

  test("a PR 404 keeps the CI watch when the credential loses access", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh = makeGithub({ prState: "open", headSha: sha1, workflowRuns: [] });
    let inaccessible = true;
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider({
        ...gh,
        fetchPr: async (...args) =>
          inaccessible ? { data: null, notModified: false, gone: true } : gh.fetchPr(...args),
      }),
      fixPr: async () => true,
    });

    await acquirer.tick();
    expect(workerState.listOpenAgentPrs()).toHaveLength(1);
    inaccessible = false;
    await acquirer.tick();
    expect(workerState.listOpenAgentPrs()).toHaveLength(1);
  });

  test("credential failures warn at most once per hour with actionable guidance", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 43 });
    let now = 1_000;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      prError: new Error(
        "GitHub API error (403): Resource not accessible by personal access token",
      ),
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    try {
      await acquirer.tick();
      // Two failing PRs, but a permanent credential failure warns once.
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain("[poll:ci-failures]");
      expect(warns[0]).toContain("acme/widgets#42");
      expect(warns[0]).toContain("403");
      expect(warns[0]).toContain("Actions: Read");
      expect(warns[0]).toContain("Commit statuses: Read");
      expect(warns[0]).toContain("docs/code/pr-follow-up.md#ci-failures-on-the-agents-prs");

      now += 60_000;
      await acquirer.tick();
      expect(warns).toHaveLength(1);

      now += 60 * 60_000;
      await acquirer.tick();
      expect(warns).toHaveLength(2);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("rate-limit and server failures still warn per PR and per tick", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 43 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      prError: new Error("GitHub API error (403): API rate limit exceeded"),
    };
    const { acquirer } = makeAcquirer(gh);
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    try {
      await acquirer.tick();
      expect(warns).toHaveLength(2);
      expect(warns.every((line) => !line.includes("Actions: Read"))).toBe(true);

      gh.prError = new Error("GitHub API error (500): Internal Server Error");
      await acquirer.tick();
      expect(warns).toHaveLength(4);
      expect(warns.slice(2).every((line) => !line.includes("Actions: Read"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("recovery logs once and rearms the credential warning throttle", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    let now = 1_000;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      prError: new Error(
        "GitHub API error (403): Resource not accessible by personal access token",
      ),
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });
    const warns: string[] = [];
    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    const recoveryLines = () =>
      logs.filter((line) => line.includes("GitHub credential accepted again")).length;
    try {
      await acquirer.tick();
      expect(warns).toHaveLength(1);
      expect(recoveryLines()).toBe(0);

      gh.prError = undefined;
      await acquirer.tick();
      expect(recoveryLines()).toBe(1);

      // Subsequent healthy ticks stay quiet.
      await acquirer.tick();
      expect(recoveryLines()).toBe(1);

      // A new failure warns promptly rather than waiting out the old hour.
      gh.prError = new Error(
        "GitHub API error (403): Resource not accessible by personal access token",
      );
      now += 60_000;
      await acquirer.tick();
      expect(warns).toHaveLength(2);
      expect(recoveryLines()).toBe(1);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });

  test("distinct repo credential failures each warn in the same tick", async () => {
    workerState.recordAgentPr({ repo: "acme/a", prNumber: 1 });
    workerState.recordAgentPr({ repo: "acme/b", prNumber: 2 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      prErrorFor: (repo) =>
        repo === "acme/a"
          ? new Error("GitHub API error (403): Resource not accessible by personal access token")
          : new Error("GitHub API error (401): Bad credentials"),
    };
    const { acquirer } = makeAcquirer(gh);
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    try {
      await acquirer.tick();
      // One repo's 403 must not suppress another repo's 401.
      expect(warns).toHaveLength(2);
      const permission = warns.find((line) => line.includes("acme/a#1"))!;
      expect(permission).toContain("403");
      expect(permission).toContain("Actions: Read");
      expect(permission).toContain("Commit statuses: Read");
      expect(permission).not.toContain("expired or revoked");
      const invalid = warns.find((line) => line.includes("acme/b#2"))!;
      expect(invalid).toContain("401");
      expect(invalid).toContain("invalid, expired, or revoked");
      expect(invalid).not.toContain("Actions: Read");
    } finally {
      console.warn = originalWarn;
    }
  });

  test("a mixed tick does not report recovery or rearm the throttle", async () => {
    workerState.recordAgentPr({ repo: "acme/a", prNumber: 1 });
    workerState.recordAgentPr({ repo: "acme/b", prNumber: 2 });
    let now = 1_000;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      prErrorFor: (repo) =>
        repo === "acme/a"
          ? new Error("GitHub API error (403): Resource not accessible by personal access token")
          : undefined,
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });
    const warns: string[] = [];
    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    const recoveryLines = () =>
      logs.filter((line) => line.includes("GitHub credential accepted again")).length;
    try {
      await acquirer.tick();
      expect(warns).toHaveLength(1);
      expect(recoveryLines()).toBe(0);

      // acme/b succeeds while acme/a still fails: that success must not rearm
      // acme/a's warning throttle.
      now += 60_000;
      await acquirer.tick();
      expect(warns).toHaveLength(1);
      expect(recoveryLines()).toBe(0);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });

  test("CI-stream permission failures share the one-per-repo hourly warning", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 43 });
    let now = 1_000;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      actionsError: new Error(
        "GitHub API error (403): Resource not accessible by personal access token",
      ),
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    try {
      // fetchPr succeeds; the 403 comes from the Actions stream instead.
      await acquirer.tick();
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain("403");
      expect(warns[0]).toContain("Actions: Read");
      expect(warns[0]).toContain("Commit statuses: Read");

      now += 60_000;
      await acquirer.tick();
      expect(warns).toHaveLength(1);

      now += 60 * 60_000;
      await acquirer.tick();
      expect(warns).toHaveLength(2);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("metadata-only success does not clear the CI-stream credential throttle", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    let now = 1_000;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      statusError: new Error(
        "GitHub API error (403): Resource not accessible by personal access token",
      ),
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });
    const warns: string[] = [];
    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    const recoveryLines = () =>
      logs.filter((line) => line.includes("GitHub credential accepted again")).length;
    try {
      await acquirer.tick();
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain("Actions: Read");

      // A fork PR returns right after the PR-state fetch without querying the
      // CI streams, so it cannot prove those reads recovered.
      gh.statusError = undefined;
      gh.headRepoFullName = "someone/fork";
      now += 60_000;
      await acquirer.tick();
      expect(recoveryLines()).toBe(0);

      // Real CI streams are queried again and succeed → recovery.
      gh.headRepoFullName = undefined;
      now += 60_000;
      await acquirer.tick();
      expect(recoveryLines()).toBe(1);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });

  test("relay reconciliation bypasses the timer for one registered change", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(150)],
    };
    const { acquirer, fixed } = makeAcquirer(gh);

    await acquirer.reconcile("acme/other", 1);
    expect(gh.prCalls ?? 0).toBe(0);

    await acquirer.reconcile("acme/widgets", 42);
    expect(fixed).toEqual(["acme/widgets#42"]);
  });

  test("pending and non-failure conclusions never trigger", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [
        { id: 201, name: "build", status: "in_progress", conclusion: null },
        { id: 202, name: "build", status: "completed", conclusion: "success" },
        { id: 203, name: "skipped-job", status: "completed", conclusion: "skipped" },
        { id: 204, name: "cancelled-job", status: "completed", conclusion: "cancelled" },
      ],
    };
    const { acquirer, fixed } = makeAcquirer(gh);

    await acquirer.tick();
    expect(fixed).toEqual([]);
  });

  test("provider hooks reuse retry and dedupe semantics in an isolated namespace", async () => {
    const key = "https://gitlab.example:acme/widgets";
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [
        {
          ...failingRun(201),
          externalId: "gitlab:https://gitlab.example:job:42:aaaa:201",
        },
      ],
    };
    const fixed: string[] = [];
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider(makeGithub(gh)),
      watchedChanges: () => [{ repo: key, prNumber: 17 }],
      namespace: "gitlab",
      fixPr: async (repo, n, path, expectedHead) => {
        expect(JSON.parse(readFileSync(path, "utf8")).headSha).toBe(sha1);
        fixed.push(`${repo}!${n}@${expectedHead}`);
        return true;
      },
    });

    await acquirer.tick();
    await acquirer.tick();

    expect(fixed).toEqual([`${key}!17@${sha1}`]);
    expect(queue.hasProcessed("gitlab:ci", "gitlab:https://gitlab.example:job:42:aaaa:201")).toBe(
      true,
    );
  });

  test("dedupe survives worker restarts (new instance, shared queue)", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(301)],
    };
    const first = makeAcquirer(gh);
    await first.acquirer.tick();
    expect(first.fixed).toEqual(["acme/widgets#42"]);

    // A fresh acquirer over the same DB (restart) must not re-trigger.
    const second = makeAcquirer(gh);
    await second.acquirer.tick();
    expect(second.fixed).toEqual([]);
  });

  test("a failure on a NEW head SHA triggers again", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(401)],
    };
    const { acquirer, fixed } = makeAcquirer(gh);
    await acquirer.tick();

    gh.headSha = sha2;
    gh.workflowRuns = [failingRun(402)];
    await acquirer.tick();
    expect(fixed).toEqual(["acme/widgets#42", "acme/widgets#42"]);
  });

  test("commit status failures trigger and dedupe per context", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      status: {
        state: "failure",
        total_count: 2,
        statuses: [
          { id: 1, state: "failure", context: "ci/travis" },
          { id: 2, state: "success", context: "ci/coverage" },
        ],
      },
    };
    const { acquirer, fixed } = makeAcquirer(gh);

    await acquirer.tick();
    expect(fixed).toEqual(["acme/widgets#42"]);

    await acquirer.tick();
    expect(fixed).toEqual(["acme/widgets#42"]);
  });

  test("a closed PR is unwatched without triggering fixes", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "closed",
      headSha: sha1,
      workflowRuns: [failingRun(501)],
    };
    const { acquirer, fixed } = makeAcquirer(gh);

    await acquirer.tick();
    expect(fixed).toEqual([]);
    expect(workerState.listOpenAgentPrs()).toHaveLength(0);
  });

  test("a GitHub PR merged (state closed + merged) is unwatched and recorded as merged", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const mergedAt = "2026-11-16T08:30:00Z";
    const base = makeGithub({ prState: "closed", workflowRuns: [] });
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider({
        ...base,
        fetchPr: async () => ({
          data: { state: "closed", merged: true, merged_at: mergedAt, head: { sha: sha1 } },
          etag: 'W/"merged"',
          notModified: false,
        }),
      }),
      fixPr: async () => true,
    });

    await acquirer.tick();
    expect(workerState.listOpenAgentPrs()).toHaveLength(0);
    const merged = workerState.listMergedAgentChangeRequests(10);
    expect(merged.map((pr) => pr.prNumber)).toEqual([42]);
    expect(merged[0]?.mergedAt).toBe(Date.parse(mergedAt));
  });

  test("a GitHub PR closed without merging is not recorded as merged", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const base = makeGithub({ prState: "closed", workflowRuns: [] });
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider({
        ...base,
        fetchPr: async () => ({
          data: { state: "closed", merged: false, merged_at: null, head: { sha: sha1 } },
          etag: 'W/"closed"',
          notModified: false,
        }),
      }),
      fixPr: async () => true,
    });

    await acquirer.tick();
    expect(workerState.listOpenAgentPrs()).toHaveLength(0);
    expect(workerState.listMergedAgentChangeRequests(10)).toEqual([]);
  });

  test("closing a PR drops exactly its per-PR poll cursors", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 43 });
    const kinds = ["pr", "reviews", "cipr", "ciactions", "cistatus"];
    for (const n of [42, 43]) {
      for (const kind of kinds) workerState.setCursor(`github:${kind}:acme/widgets#${n}`, "v", "e");
      workerState.setCursor(`github:prcomments:acme/widgets#${n}`, "2026-11-01T00:00:00Z");
    }
    for (const source of ["jira", "github:mention:prcomments:acme/widgets", "worker:relay"]) {
      workerState.setCursor(source, "v");
    }
    const base = makeGithub({ prState: "open", headSha: sha1, workflowRuns: [] });
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider({
        ...base,
        fetchPr: async (_repo, n) => ({
          data: { state: n === 42 ? "merged" : "open", head: { sha: sha1 } },
          etag: 'W/"pr-2"',
          notModified: false,
        }),
      }),
      fixPr: async () => true,
    });

    await acquirer.tick();

    expect(workerState.listOpenAgentPrs().map((pr) => pr.prNumber)).toEqual([43]);
    const sources = workerState.listCursors().map((cursor) => cursor.source);
    expect(sources.filter((source) => source.endsWith("#42"))).toEqual([
      "github:prcomments:acme/widgets#42",
    ]);
    for (const kind of kinds) expect(sources).toContain(`github:${kind}:acme/widgets#43`);
    expect(sources).toContain("jira");
    expect(sources).toContain("github:mention:prcomments:acme/widgets");
    expect(sources).toContain("worker:relay");
  });

  test("a re-registered PR whose CI cursors were pruned does not re-fix a handled failure", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = { prState: "open", headSha: sha1, workflowRuns: [failingRun(901)] };
    const { acquirer, fixed } = makeAcquirer(gh);

    await acquirer.tick();
    expect(fixed).toEqual(["acme/widgets#42"]);

    gh.prState = "closed";
    await acquirer.tick();
    expect(workerState.getCursor("github:ciactions:acme/widgets#42")).toBeNull();
    expect(workerState.getCursor("github:cipr:acme/widgets#42")).toBeNull();

    // Reopened: same head and the same failing run are observed from scratch.
    gh.prState = "open";
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    await acquirer.tick();
    expect(gh.seenActionsEtag).toBeUndefined();
    expect(fixed).toEqual(["acme/widgets#42"]);
  });

  test("an unusable PR state keeps the CI watch instead of unwatching", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const base = makeGithub({ prState: "open", workflowRuns: [] });

    for (const data of [{}, { state: "draft" }] as PolledCiPr[]) {
      const acquirer = new CiFailureWatcherAcquirer({
        intervalSeconds: 60,
        workerState,
        queue,
        provider: createGitHubCiProvider({
          ...base,
          fetchPr: async () => ({ data, etag: 'W/"unusable"', notModified: false }),
        }),
        fixPr: async () => true,
      });

      await acquirer.tick();
      expect(workerState.listOpenAgentPrs()).toHaveLength(1);
    }
  });

  test("an unusable PR state defers CI fixes without spending the retry budget", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const base = makeGithub({
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(505)],
    });
    let usable = false;
    const fixed: string[] = [];
    const comments: string[] = [];
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider({
        ...base,
        fetchPr: async () =>
          usable
            ? {
                data: { state: "open", head: { sha: sha1 } },
                etag: 'W/"open"',
                notModified: false,
              }
            : { data: { head: { sha: sha1 } }, etag: 'W/"unusable"', notModified: false },
        postComment: async (_repo, _n, body) => {
          comments.push(body);
        },
      }),
      fixPr: async (repo, n) => {
        fixed.push(`${repo}#${n}`);
        return true;
      },
      maxAttempts: 2,
    });

    for (let i = 0; i < 3; i += 1) {
      await acquirer.tick();
    }
    expect(fixed).toEqual([]);
    expect(comments).toEqual([]);
    expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(0);
    expect(workerState.getCiFixState("acme/widgets", 42).escalatedSha).toBeUndefined();
    expect(workerState.listOpenAgentPrs()).toHaveLength(1);

    usable = true;
    await acquirer.tick();
    expect(fixed).toEqual(["acme/widgets#42"]);
    expect(comments).toEqual([]);
  });

  test("an unusable PR ETag is never replayed, so a 304 cannot authorize a CI fix", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const base = makeGithub({
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(506)],
    });
    const etag = 'W/"unusable"';
    const sentEtags: (string | undefined)[] = [];
    const fixed: string[] = [];
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider({
        ...base,
        fetchPr: async (_repo, _prNumber, requestEtag) => {
          sentEtags.push(requestEtag);
          // Model a server that answers the cached unusable ETag with a
          // state-less 304. The watcher must never send it back: a 304 would
          // default `lifecycle` to "open" and let a fix run for an unconfirmed PR.
          if (requestEtag === etag) {
            return { data: null, etag, notModified: true };
          }
          return { data: { head: { sha: sha1 } }, etag, notModified: false };
        },
      }),
      fixPr: async (repo, n) => {
        fixed.push(`${repo}#${n}`);
        return true;
      },
    });

    await acquirer.tick();
    expect(fixed).toEqual([]);
    expect(sentEtags).toEqual([undefined]);
    expect(workerState.getCursor("github:cipr:acme/widgets#42")).toBeNull();

    await acquirer.tick();
    // The unusable ETag was not persisted, so the next request is
    // unconditional and observes the still-unusable payload again.
    expect(sentEtags).toEqual([undefined, undefined]);
    expect(fixed).toEqual([]);
    expect(workerState.getCursor("github:cipr:acme/widgets#42")).toBeNull();
  });

  test("fork PRs are skipped gracefully", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      headRepoFullName: "contributor/widgets-fork",
      workflowRuns: [failingRun(601)],
    };
    const { acquirer, fixed } = makeAcquirer(gh);

    await acquirer.tick();
    expect(fixed).toEqual([]);
  });

  test("ETags are stored and replayed on subsequent ticks", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [{ id: 701, name: "ok", status: "completed", conclusion: "success" }],
    };
    const { acquirer } = makeAcquirer(gh);

    await acquirer.tick();
    expect(gh.seenPrEtag).toBeUndefined();
    expect(gh.seenActionsEtag).toBeUndefined();

    gh.prEtagHit = true;
    gh.actionsEtagHit = true;
    await acquirer.tick();
    expect(gh.seenPrEtag).toBe('W/"pr-1"');
    expect(gh.seenActionsEtag).toBe('W/"actions-1"');
  });

  test("progressively backs off unchanged terminal-green PRs", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    let now = 0;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [{ id: 710, name: "ok", status: "completed", conclusion: "success" }],
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });

    await acquirer.tick(); // Fresh observation stays on the fast cadence.
    gh.prEtagHit = true;
    gh.actionsEtagHit = true;
    gh.statusEtagHit = true;
    now = 60_000;
    await acquirer.tick(); // Unchanged green → wait 5 minutes.
    expect(gh.prCalls).toBe(2);

    now = 359_999;
    await acquirer.tick();
    expect(gh.prCalls).toBe(2);
    now = 360_000;
    await acquirer.tick(); // Still green → wait 15 minutes.
    expect(gh.prCalls).toBe(3);

    now = 1_259_999;
    await acquirer.tick();
    expect(gh.prCalls).toBe(3);
    now = 1_260_000;
    await acquirer.tick(); // Still green → wait 30 minutes.
    expect(gh.prCalls).toBe(4);

    now = 3_059_999;
    await acquirer.tick();
    expect(gh.prCalls).toBe(4);
    now = 3_060_000;
    await acquirer.tick();
    expect(gh.prCalls).toBe(5);
    expect(gh.actionsCalls).toBe(5);
    expect(gh.statusCalls).toBe(5);
  });

  test("an observed CI change resets a green PR to the fast cadence", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    let now = 0;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [{ id: 720, name: "ok", status: "completed", conclusion: "success" }],
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });

    await acquirer.tick();
    gh.prEtagHit = true;
    gh.actionsEtagHit = true;
    gh.statusEtagHit = true;
    now = 60_000;
    await acquirer.tick(); // Enter 5-minute backoff.

    now = 360_000;
    gh.actionsEtagHit = false;
    gh.workflowRuns = [{ id: 721, name: "rerun", status: "in_progress", conclusion: null }];
    await acquirer.tick(); // Change observed: leave backoff.
    expect(gh.prCalls).toBe(3);

    now = 420_000;
    await acquirer.tick();
    expect(gh.prCalls).toBe(4);
  });

  test("PRs with pending or no CI stay on the configured cadence", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    let now = 0;
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
    };
    const { acquirer } = makeAcquirer(gh, { now: () => now });

    await acquirer.tick();
    gh.prEtagHit = true;
    gh.actionsEtagHit = true;
    gh.statusEtagHit = true;
    now = 60_000;
    await acquirer.tick();
    now = 120_000;
    await acquirer.tick();

    expect(gh.prCalls).toBe(3);
    expect(gh.actionsCalls).toBe(3);
    expect(gh.statusCalls).toBe(3);
  });

  test("CI success resets the retry counter", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(801)],
    };
    const { acquirer } = makeAcquirer(gh, { maxAttempts: 1 });

    await acquirer.tick(); // attempt 1 → budget exhausted
    expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(1);

    // The processed failure does not trigger another attempt or a premature
    // escalation while GitHub is still reporting the pre-push head.
    await acquirer.tick();
    expect(workerState.getCiFixState("acme/widgets", 42).escalatedSha).toBeUndefined();

    gh.workflowRuns = [{ id: 802, name: "build", status: "completed", conclusion: "success" }];
    await acquirer.tick(); // CI passed → reset
    const state = workerState.getCiFixState("acme/widgets", 42);
    expect(state.consecutiveFailures).toBe(0);
    expect(state.escalatedSha).toBeUndefined();
  });

  test("a corrupt retry counter blocks fixes for that PR while other PRs continue", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 43 });
    const raw = new Database(dbPath);
    try {
      raw.run(
        `INSERT INTO ci_fix_state (repo, pr_number, consecutive_failures, updated_at)
         VALUES ('acme/widgets', 42, -1, 1)`,
      );
    } finally {
      raw.close();
    }
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(803)],
    };
    const { acquirer, fixed } = makeAcquirer(gh);
    const warn = console.warn;
    const warnings: string[] = [];
    try {
      console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
      await acquirer.tick();
    } finally {
      console.warn = warn;
    }

    expect(fixed).toEqual(["acme/widgets#43"]);
    expect(warnings.some((message) => message.includes("ci_fix_state row"))).toBe(true);

    gh.workflowRuns = [{ id: 804, name: "build", status: "completed", conclusion: "success" }];
    await acquirer.tick();
    expect(workerState.getCiFixState("acme/widgets", 42)).toEqual({
      consecutiveFailures: 0,
      escalatedSha: undefined,
    });
  });

  test("does not reset the retry budget while another workflow is still running", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.setCiFixState("acme/widgets", 42, { consecutiveFailures: 2 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [
        { id: 810, name: "lint", status: "completed", conclusion: "success" },
        { id: 811, name: "tests", status: "in_progress", conclusion: null },
      ],
    };
    const { acquirer } = makeAcquirer(gh);
    await acquirer.tick();
    expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(2);
  });

  test("retries an invocation that made no push and then escalates", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(820)],
    };
    const { acquirer, fixed, comments } = makeAcquirer(gh, {
      maxAttempts: 2,
      fixResults: [false, false],
    });
    await acquirer.tick();
    gh.prEtagHit = true;
    gh.actionsEtagHit = true;
    gh.statusEtagHit = true;
    await acquirer.tick();
    expect(fixed).toHaveLength(2);
    expect(comments).toHaveLength(1);
    expect(workerState.getCiFixState("acme/widgets", 42).escalatedSha).toBe(sha1);
  });

  test("non-credential 403s keep the per-PR capture path", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [],
      prError: new Error("GitHub API error (403): Repository was archived so is read-only."),
    };
    const { acquirer } = makeAcquirer(gh);
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    try {
      await acquirer.tick();
      await acquirer.tick();
      // Archived repositories are not credential failures: report every tick,
      // without permission guidance.
      expect(warns).toHaveLength(2);
      expect(warns.every((line) => !line.includes("Actions: Read"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("a deferred repair preserves the retry budget and remains eligible", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(825)],
    };
    const { acquirer, fixed, comments } = makeAcquirer(gh, {
      maxAttempts: 1,
      fixResults: ["deferred", true],
    });

    await acquirer.tick();
    expect(fixed).toHaveLength(1);
    expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(0);
    expect(comments).toHaveLength(0);

    await acquirer.tick();
    expect(fixed).toHaveLength(2);
    expect(queue.hasProcessed("github:ci", `action:acme/widgets#42:${sha1}:825`)).toBe(true);
    expect(comments).toHaveLength(0);
  });

  async function captureLogs(run: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
    console.warn = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
    try {
      await run();
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
    }
    return lines;
  }

  test("an admission hold starts no repair, then the waiting failures are repaired once", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 43 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(826)],
    };
    let held = true;
    const { acquirer, fixed, comments } = makeAcquirer(gh, {
      maxAttempts: 1,
      admissionsBlocked: () => held,
    });

    const heldLogs = await captureLogs(async () => {
      await acquirer.tick();
      await acquirer.tick();
      await acquirer.reconcile("acme/widgets", 42);
    });
    expect(gh.actionsCalls).toBe(5); // CI is still observed
    expect(gh.jobLogCalls ?? 0).toBe(0);
    expect(fixed).toEqual([]);
    expect(comments).toEqual([]);
    expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(0);
    expect(queue.hasProcessed("github:ci", `action:acme/widgets#42:${sha1}:826`)).toBe(false);
    expect(heldLogs).toHaveLength(1);
    expect(heldLogs[0]).toContain("CI fixes held");

    held = false;
    await acquirer.tick();
    await acquirer.tick();
    expect([...fixed].sort()).toEqual(["acme/widgets#42", "acme/widgets#43"]);
  });

  test("a superseded repair keeps the budget, settles nothing, and logs a skip", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(826)],
    };
    const { acquirer, fixed, comments, settled } = makeAcquirer(gh, {
      fixResults: ["superseded"],
    });

    const lines = await captureLogs(() => acquirer.tick());
    expect(fixed).toHaveLength(1);
    expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(0);
    expect(comments).toHaveLength(0);
    expect(settled).toEqual([]);
    expect(lines.some((line) => line.includes("did not complete"))).toBe(false);
    expect(
      lines.some((line) =>
        line.includes(
          `head moved since the CI failure on ${sha1.slice(0, 7)}; skipping the stale repair`,
        ),
      ),
    ).toBe(true);
    // The stale head's failure is not marked processed.
    expect(queue.hasProcessed("github:ci", `action:acme/widgets#42:${sha1}:826`)).toBe(false);

    // The new head's failure gets a repair with the full budget.
    gh.headSha = sha2;
    gh.workflowRuns = [failingRun(827)];
    await captureLogs(() => acquirer.tick());
    expect(fixed).toHaveLength(2);
    expect(workerState.getCiFixState("acme/widgets", 42).consecutiveFailures).toBe(1);
    expect(queue.hasProcessed("github:ci", `action:acme/widgets#42:${sha2}:827`)).toBe(true);
  });

  test("a superseded repair at maxAttempts - 1 does not escalate", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.setCiFixState("acme/widgets", 42, { consecutiveFailures: 2 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(828)],
    };
    const { acquirer, fixed, comments, settled } = makeAcquirer(gh, {
      maxAttempts: 3,
      fixResults: ["superseded"],
    });

    await captureLogs(() => acquirer.tick());
    expect(fixed).toHaveLength(1);
    const state = workerState.getCiFixState("acme/widgets", 42);
    expect(state.consecutiveFailures).toBe(2);
    expect(state.escalatedSha).toBeUndefined();
    expect(comments).toHaveLength(0);
    expect(settled).toEqual([]);
  });

  test("a failed repair at maxAttempts - 1 still counts, settles, and escalates", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.setCiFixState("acme/widgets", 42, { consecutiveFailures: 2 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(829)],
    };
    const { acquirer, fixed, comments, settled } = makeAcquirer(gh, {
      maxAttempts: 3,
      fixResults: [false],
    });

    const lines = await captureLogs(() => acquirer.tick());
    expect(fixed).toHaveLength(1);
    const state = workerState.getCiFixState("acme/widgets", 42);
    expect(state.consecutiveFailures).toBe(3);
    expect(state.escalatedSha).toBe(sha1);
    expect(comments).toHaveLength(1);
    expect(settled).toEqual(["acme/widgets#42"]);
    expect(lines.some((line) => line.includes("did not complete"))).toBe(true);
  });

  async function escalationComment(
    readNoChangeExplanation?: (
      repo: string,
      prNumber: number,
      headSha: string,
    ) => string | undefined,
  ): Promise<string> {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    workerState.setCiFixState("acme/widgets", 42, { consecutiveFailures: 2 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(830)],
    };
    const { acquirer, comments } = makeAcquirer(gh, {
      maxAttempts: 3,
      fixResults: [false],
      readNoChangeExplanation,
    });
    await acquirer.tick();
    expect(comments).toHaveLength(1);
    expect(workerState.getCiFixState("acme/widgets", 42).escalatedSha).toBe(sha1);
    return comments[0]!;
  }

  const bareComment =
    "⚠️ I could not fix the following CI failure(s) automatically after 3 attempt(s):\n\n" +
    "- workflow-830\n\n" +
    "I have stopped retrying to avoid churn. " +
    "Push a new commit (or mention me) and I will take another look.";

  test("the escalation comment quotes the explanation for the current head", async () => {
    const lookups: string[] = [];
    const comment = await escalationComment((repo, prNumber, headSha) => {
      lookups.push(`${repo}#${prNumber}@${headSha}`);
      return "A timeout.\n\nRe-run the job.";
    });
    expect(lookups).toEqual([`acme/widgets#42@${sha1}`]);
    expect(comment).toContain(
      "The agent's assessment, from its latest attempt that made no change:\n\n" +
        "> A timeout.\n>\n> Re-run the job.\n\nI have stopped retrying",
    );
    expect(comment).toEndWith("Re-running the failed job is also an option.");
    expect(comment).not.toContain("flaky");
  });

  test("an explanation from an older head is not used", async () => {
    const runStore = new RunStore(dbPath);
    const runId = runStore.createRun({ origin: "ci_fix", repo: "acme/widgets", prNumber: 42 });
    runStore.addStage(
      runId,
      "implementation",
      "skipped",
      "explained",
      JSON.stringify({ noChangeHeadSha: sha2, report: "about another head" }),
    );
    try {
      const comment = await escalationComment((repo, prNumber, headSha) =>
        latestNoChangeExplanation(runStore, repo, prNumber, headSha),
      );
      expect(comment).toBe(bareComment);
    } finally {
      runStore.close();
    }
  });

  test("without an explanation the comment is unchanged", async () => {
    expect(await escalationComment(() => undefined)).toBe(bareComment);
  });

  test("a failed explanation read still posts the comment and records the escalation", async () => {
    const comment = await escalationComment(() => {
      throw new Error("database is locked");
    });
    expect(comment).toBe(bareComment);
  });

  test("a disabled watcher makes no GitHub requests", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(830)],
    };
    const { acquirer, fixed } = makeAcquirer(gh, { enabled: () => false });
    await acquirer.tick();
    expect(fixed).toEqual([]);
    expect(gh.seenPrEtag).toBeUndefined();
  });

  test("exhausted budget escalates once and blocks until the head moves", async () => {
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    const gh: FakeGitHubState = {
      prState: "open",
      headSha: sha1,
      workflowRuns: [failingRun(901)],
    };
    const { acquirer, fixed, comments } = makeAcquirer(gh, { maxAttempts: 2 });

    await acquirer.tick(); // attempt 1
    expect(fixed).toHaveLength(1);
    await acquirer.tick(); // new failure at new SHA? No — dedupe; nothing happens

    gh.headSha = sha2;
    gh.workflowRuns = [failingRun(902)];
    await acquirer.tick(); // attempt 2 → exhausted
    expect(fixed).toHaveLength(2);

    gh.headSha = "cccc3333cccc3333cccc3333cccc3333cccc3333";
    gh.workflowRuns = [failingRun(903)];
    await acquirer.tick(); // budget exhausted → escalate, no fix
    expect(fixed).toHaveLength(2);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("stopped retrying");

    // Still blocked at the escalation head even for brand-new failures.
    gh.workflowRuns = [failingRun(904)];
    await acquirer.tick();
    expect(fixed).toHaveLength(2);
    expect(comments).toHaveLength(1); // escalation posted exactly once

    // A human push moves the head past the escalation point → unblocked.
    gh.headSha = "dddd4444dddd4444dddd4444dddd4444dddd4444";
    gh.workflowRuns = [failingRun(905)];
    await acquirer.tick();
    expect(fixed).toHaveLength(3);
  });
});
