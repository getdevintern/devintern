/**
 * What a run being stopped (or interrupted) must not do: settle as delivered,
 * report to the tracker, push its unfinished work, or open a pull request.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { publishImplementation } from "../src/lib/agent/run-harness-finalize";
// oxlint-disable-next-line import/no-namespace -- spied on by the hook-fix test
import * as gitHookFixer from "../src/lib/agent/git-hook-fixer";
// oxlint-disable-next-line import/no-namespace -- spied on by the hook-fix test
import * as plan from "../src/lib/agent/plan";
import { createGitHelpers } from "../src/lib/agent/run-harness-git";
import { PRManager } from "../src/lib/code-host";
import { Utils } from "../src/lib/utils";
import { runContext } from "../src/lib/cli/context";
import { beginShutdown, isShuttingDown, resetShutdownState } from "../src/lib/cli/shutdown-state";
import { RUN_ORIGIN_ENV } from "../src/lib/observability/analytics";
import { getRetryState, recordIncompleteAttempt } from "../src/lib/state/retry-state";
import {
  RunStore,
  beginRun,
  getActiveRunContext,
  recordRunStage,
  resetRunRecorder,
} from "../src/lib/state/run-recorder";
import { settleImplementationRun } from "../src/lib/task/pipeline";
import { finishUnfinishedRun, preserveUnfinishedWork } from "../src/lib/task/preserve-work";
import { handleTaskFailure } from "../src/lib/task/task-failure";
import type { TaskTrackerClient } from "../src/lib/trackers/client";

const originalOrigin = process.env[RUN_ORIGIN_ENV];
const originalOptions = runContext.options;
const originalQueueDb = process.env.WEBHOOK_QUEUE_DB;
const dirs: string[] = [];

/** Tracker that records every method the code under test reaches for. */
function recordingTracker(calls: string[]): TaskTrackerClient {
  return new Proxy({} as TaskTrackerClient, {
    get: (_target, name) => async () => {
      calls.push(String(name));
    },
  });
}

function startRun(taskKey: string, tracker: TaskTrackerClient): number {
  beginRun({ origin: "task", taskKey });
  runContext.activeTaskContext = { taskKey, tracker, projectKey: "ENG", movedToInProgress: true };
  return getActiveRunContext()!.id;
}

function runStatus(runId: number): string | undefined {
  const store = new RunStore();
  try {
    return store.getRun(runId)?.status;
  } finally {
    store.close();
  }
}

/** "pending" when the promise is still unsettled after a short wait. */
function settlement(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(
      () => "resolved",
      () => "rejected",
    ),
    Bun.sleep(200).then(() => "pending"),
  ]);
}

beforeEach(() => {
  // A queue of its own: the shared one may not survive earlier test files.
  resetRunRecorder();
  const stateDir = mkdtempSync(join(tmpdir(), "stopped-run-state-"));
  dirs.push(stateDir);
  process.env.WEBHOOK_QUEUE_DB = join(stateDir, "queue.db");
  process.env[RUN_ORIGIN_ENV] = "worker";
  runContext.options = { git: true } as typeof runContext.options;
});

afterEach(() => {
  resetRunRecorder();
  resetShutdownState();
  mock.restore();
  runContext.options = originalOptions;
  runContext.activeTaskContext = null;
  process.env.WEBHOOK_QUEUE_DB = originalQueueDb;
  if (originalOrigin === undefined) delete process.env[RUN_ORIGIN_ENV];
  else process.env[RUN_ORIGIN_ENV] = originalOrigin;
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

describe("stopped run", () => {
  test("never settles as delivered, keeps its retry state, and can be abandoned", async () => {
    const calls: string[] = [];
    const tracker = recordingTracker(calls);
    const runId = startRun("ENG-STOP", tracker);
    recordIncompleteAttempt("ENG-STOP", "linear", "description");
    beginShutdown();

    // What a stop during verification leaves behind: no halt recorded.
    const settled = settleImplementationRun({
      tracker,
      task: { key: "ENG-STOP" } as never,
      workflowKey: "ENG-STOP",
      taskDir: tmpdir(),
      incomplete: false,
      outcome: undefined,
    });

    expect(await settlement(settled)).toBe("pending");
    expect(calls).toEqual([]);
    expect(runStatus(runId)).toBe("in_progress");
    expect(getRetryState("ENG-STOP")).not.toBeNull();
    const store = new RunStore();
    try {
      expect(store.cancelRunForTask("ENG-STOP", { reason: "stopped from Linear" })).toBe(runId);
    } finally {
      store.close();
    }
    expect(runStatus(runId)).toBe("abandoned");
  });

  test("a failure raised by the stop is not reported on the ticket", async () => {
    const calls: string[] = [];
    const runId = startRun("ENG-FAIL", recordingTracker(calls));
    beginShutdown();

    // Two tasks, so a regression rejects instead of exiting the test process.
    const handled = handleTaskFailure(new Error("Agent exited with code 143"), {
      taskKey: "ENG-FAIL",
      taskIndex: 0,
      totalTasks: 2,
    });

    expect(await settlement(handled)).toBe("pending");
    expect(calls).toEqual([]);
    expect(runStatus(runId)).toBe("in_progress");
  });

  test.each([
    { stopped: true, pushed: "" },
    { stopped: false, pushed: "refs/heads/feature/eng-work" },
  ])("unfinished work is pushed unless the run is stopped: %p", async ({ stopped, pushed }) => {
    const root = mkdtempSync(join(tmpdir(), "stopped-run-"));
    dirs.push(root);
    const repo = join(root, "repo");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git(root, "init", "--bare", "remote.git");
    git(root, "init", "--initial-branch", "main", "repo");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "config", "core.hooksPath", "/dev/null");
    git(repo, "commit", "--allow-empty", "-m", "base");
    git(repo, "remote", "add", "origin", join(root, "remote.git"));
    git(repo, "push", "origin", "main");
    git(repo, "checkout", "-b", "feature/eng-work");
    writeFileSync(join(repo, "work.txt"), "unfinished\n");
    // preserve-work passes this to every git call; tests may not chdir.
    spyOn(process, "cwd").mockReturnValue(repo);
    startRun("ENG-WORK", recordingTracker([]));
    recordRunStage("implementation", { startedAt: Date.now(), status: "failed" });
    if (stopped) beginShutdown();

    await finishUnfinishedRun("escalated", "handed back");

    const refs = git(repo, "ls-remote", "origin", "refs/heads/feature/*");
    expect(refs.trim().split("\t")[1] ?? "").toBe(pushed);
  });

  test.each([
    { stopDuring: "rev-parse", pushes: 0, push: undefined },
    { stopDuring: "push", pushes: 1, push: { branch: "feature/eng-keep", sha: "abc123" } },
    {
      stopDuring: "never",
      pushes: 1,
      push: { branch: "feature/eng-keep", sha: "abc123", confirmed: true },
    },
  ])("the preservation push is recorded and re-checks for a stop: %p", async (row) => {
    const cwd = mkdtempSync(join(tmpdir(), "stopped-run-preserve-"));
    dirs.push(cwd);
    execFileSync("git", ["init", "--quiet", cwd]);
    beginRun({ origin: "task", taskKey: "ENG-KEEP" });
    const runId = getActiveRunContext()!.id;
    let pushes = 0;
    await preserveUnfinishedWork({
      taskKey: "ENG-KEEP",
      cwd,
      git: async (args) => {
        const command = args[0]!;
        if (command === row.stopDuring) beginShutdown();
        if (command === "push") pushes++;
        const output =
          { branch: "feature/eng-keep", "rev-list": "1", "rev-parse": "abc123" }[command] ?? "";
        // A push the stop killed: git never reported success.
        const success = !(command === "push" && row.stopDuring === "push");
        return { success, output, error: "" };
      },
    });

    expect(pushes).toBe(row.pushes);
    const store = new RunStore();
    try {
      expect(store.getRun(runId)?.push).toEqual(row.push);
    } finally {
      store.close();
    }
  });

  test.each([
    { stopped: true, creates: 0 },
    { stopped: false, creates: 1 },
  ])("a stop after the pre-PR check is honored before the create request: %p", async (row) => {
    const originalFetch = globalThis.fetch;
    const originalToken = process.env.GITHUB_TOKEN;
    const creates: string[] = [];
    process.env.GITHUB_TOKEN = "test-token";
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (init?.method === "POST") creates.push(String(input));
      return Response.json({ message: "stub" }, { status: 400 });
    }) as typeof fetch;
    spyOn(Utils, "getCurrentBranch").mockResolvedValue("feature/eng-late");
    spyOn(Utils, "isProtectedBranch").mockResolvedValue(false);
    // The last thing awaited before the create request.
    spyOn(Utils, "remoteBranchExists").mockImplementation(async () => {
      if (row.stopped) beginShutdown();
      return true;
    });
    spyOn(PRManager.prototype, "detectRepository").mockResolvedValue({
      platform: "github",
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: "acme/api",
      repository: "acme/api",
    });
    beginRun({ origin: "task", taskKey: "ENG-LATE" });
    const runId = getActiveRunContext()!.id;
    try {
      const { createPrAndTransition } = createGitHelpers({
        task: { key: "ENG-LATE", summary: "Add search" },
        prTargetBranch: "main",
        prTargetBranchExplicit: true,
        skipComments: true,
      } as unknown as Parameters<typeof createGitHelpers>[0]);
      await createPrAndTransition("done");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = originalToken;
    }

    expect(creates).toHaveLength(row.creates);
    const store = new RunStore();
    try {
      // A called-off create is not a PR failure; a rejected one is.
      expect(store.getRun(runId)?.prFailure !== undefined).toBe(!row.stopped);
    } finally {
      store.close();
    }
  });

  test.each([
    { platform: "github", lost: false },
    { platform: "github", lost: true },
    { platform: "gitlab", lost: false },
    { platform: "bitbucket", lost: false },
  ] as const)("a stop while a create is being retried sends no second one: %p", async (row) => {
    const originalFetch = globalThis.fetch;
    const env = { ...process.env };
    Object.assign(process.env, {
      GITHUB_TOKEN: "test",
      GITLAB_CODE_HOST_TOKEN: "test",
      BITBUCKET_TOKEN: "test",
      DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
    });
    delete process.env.DEVINTERN_FETCH_MAX_RETRIES;
    let creates = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        creates++;
        beginShutdown();
        if (row.lost) throw new TypeError("fetch failed");
        return new Response("{}", { status: 503, headers: { "Retry-After": "0" } });
      }
      if (String(input).endsWith("/version")) return Response.json({ version: "18.0.0" });
      return Response.json({
        id: 1,
        name: "main",
        default_branch: "main",
        path_with_namespace: "acme/api",
        web_url: "https://gitlab.com/acme/api",
      });
    }) as typeof fetch;
    const manager = new PRManager();
    spyOn(manager, "detectRepository").mockResolvedValue({
      platform: row.platform,
      provider: row.platform,
      instanceUrl: `https://${row.platform}.com`,
      projectPath: "acme/api",
      repository: row.platform === "bitbucket" ? "api" : "acme/api",
      workspace: "acme",
    } as never);
    try {
      const result = await manager.createPullRequest(
        { key: "ENG-RETRY", summary: "Add search" } as never,
        "feature/eng-retry",
        "main",
        "done",
        { isCancelled: isShuttingDown },
      );
      expect(result).toMatchObject({ success: false, cancelled: true });
      expect(creates).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
      Object.assign(process.env, env);
    }
  });

  test.each([
    { succeeds: true, after: { confirmed: true } },
    { succeeds: false, after: {} },
  ])("the push is recorded before it starts and confirmed after: %p", async (row) => {
    beginRun({ origin: "task", taskKey: "ENG-PUSH" });
    const runId = getActiveRunContext()!.id;
    const read = () => {
      const store = new RunStore();
      try {
        return store.getRun(runId)?.push;
      } finally {
        store.close();
      }
    };
    let during: unknown;
    spyOn(Utils, "getCurrentBranch").mockResolvedValue("feature/eng-push");
    spyOn(Utils, "pushCurrentBranch").mockImplementation(async () => {
      during = read();
      return { success: row.succeeds, message: "stub" };
    });
    const { pushWithHookRetry } = createGitHelpers({
      hookRetries: 0,
    } as unknown as Parameters<typeof createGitHelpers>[0]);

    await pushWithHookRetry();

    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dir,
      encoding: "utf8",
    }).trim();
    expect(during).toEqual({ branch: "feature/eng-push", sha });
    expect(read()).toEqual({ branch: "feature/eng-push", sha, ...row.after });
  });

  test("the push intent is recorded before a hook-fix agent that may push", async () => {
    beginRun({ origin: "task", taskKey: "ENG-HOOK" });
    const runId = getActiveRunContext()!.id;
    let during: unknown;
    spyOn(Utils, "getCurrentBranch").mockResolvedValue("feature/eng-hook");
    spyOn(Utils, "runPrePushHookLocally").mockResolvedValue({
      success: false,
      message: "hook failed",
      hookError: "lint",
    });
    spyOn(gitHookFixer, "runAgentHarnessToFixGitHook").mockImplementation(async () => {
      const store = new RunStore();
      try {
        during = store.getRun(runId)?.push;
      } finally {
        store.close();
      }
      return false;
    });
    spyOn(plan, "logHookErrorToFile").mockImplementation(() => {});
    const { validatePrePushHook } = createGitHelpers({
      hookRetries: 1,
      publishedBeforeRun: { branch: "feature/eng-hook", sha: "earlier" },
    } as unknown as Parameters<typeof createGitHelpers>[0]);

    await validatePrePushHook("test");

    expect(during).toMatchObject({ branch: "feature/eng-hook", before: "earlier" });
    expect(during).not.toHaveProperty("confirmed");
  });

  test("a stop that arrives during the push opens no pull request", async () => {
    const calls: string[] = [];
    const result = await publishImplementation({
      hookValidated: true,
      context: {
        enableGit: true,
        taskKey: "ENG-1",
        taskSummary: "Add search",
        createPr: true,
        prTargetBranch: "no-such-base",
        task: {},
        skipComments: true,
      },
      helpers: {
        pushWithHookRetry: async () => {
          calls.push("push");
          beginShutdown();
          return { success: true };
        },
        createPrAndTransition: async () => calls.push("pr"),
      },
    } as unknown as Parameters<typeof publishImplementation>[0]);

    expect(result).toMatchObject({ kind: "halt", haltKind: "stop" });
    expect(calls).toEqual(["push"]);
  });
});
