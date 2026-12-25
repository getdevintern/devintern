import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  deliveredVerificationCaveats,
  renderDeliveryOutput,
} from "../src/lib/agent/delivery-summary";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunRecord, RunStageRecord } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import {
  buildDelegatedTaskResult,
  formatTaskResultLines,
  MAX_RESULT_SUMMARY_CHARS,
  readDelegatedTaskResult,
  taskResultOptions,
} from "../src/lib/workspace/task-result";

const REPORT = `Done.

<!-- devintern:summary:start -->
## Why
Users could not log in with SSO.
## What changed
Fixed the callback URL in \`auth/sso.ts\`.
## Scope
Only SSO.
## Tradeoffs
None.
## Blast Radius
Login.
## Verification
- bun run test passes
- knip could not run in the sandbox
<!-- devintern:summary:end -->`;

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 7,
    origin: "local",
    tracker: "local",
    taskKey: "local-fix-sso",
    repo: "backend",
    harness: "claude-code",
    branch: "feature/local-fix-sso",
    status: "succeeded",
    startedAt: 1_000,
    finishedAt: 61_000,
    ...overrides,
  };
}

function implementationStage(detail: Record<string, unknown>): RunStageRecord {
  return {
    id: 1,
    runId: 7,
    stage: "implementation",
    status: "succeeded",
    detail: JSON.stringify(detail),
    createdAt: 2_000,
  };
}

describe("buildDelegatedTaskResult", () => {
  test("a PR that leaves work for another repository says so", () => {
    const report = renderDeliveryOutput(REPORT, [], REPORT, [
      {
        requirement: "Add the pricing page",
        needs: "other-repository",
        nextStep: "Open a ticket for the website repo.",
        evidence: { file: "AGENTS.md", quote: "The marketing site lives elsewhere." },
      },
    ]);
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run({ prUrl: "https://github.com/acme/backend/pull/12", prNumber: 12 }),
      stages: [implementationStage({ report })],
    });
    expect(result.remainingWork).toEqual(["Add the pricing page (needs another repository)"]);
    expect(formatTaskResultLines(result).join("\n")).toContain(
      "Not fully resolved, remaining work outside this repository:\n     - Add the pricing page (needs another repository)",
    );
  });

  test("a published run drops a pass's interim Not pushed sentence from its caveats", () => {
    const report = [
      "<!-- devintern:summary:start -->",
      "## Why\nWhy.",
      "## What changed\nChanged.",
      "## Verification",
      "- Committed as 73827b9 without `--no-verify`. Not pushed.",
      "- typecheck did not run. Not pushed.",
      "<!-- devintern:summary:end -->",
    ].join("\n");
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run({ prUrl: "https://github.com/acme/backend/pull/12", prNumber: 12 }),
      stages: [implementationStage({ report })],
    });
    expect(result.verification).toEqual(["typecheck did not run."]);
  });

  test("a PR opened carries the PR, summary, caveats, timing, harness, and model", () => {
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run({ prUrl: "https://github.com/acme/backend/pull/12", prNumber: 12 }),
      stages: [implementationStage({ report: REPORT, model: "opus" })],
      prState: "open",
      baseBranch: "main",
      dashboardBaseUrl: "http://localhost:4280",
    });
    expect(result).toEqual({
      outcome: "pr_opened",
      prUrl: "https://github.com/acme/backend/pull/12",
      prNumber: 12,
      prState: "open",
      branch: "feature/local-fix-sso",
      baseBranch: "main",
      summary:
        "## Why\nUsers could not log in with SSO.\n\n## What changed\nFixed the callback URL in `auth/sso.ts`.",
      verification: ["knip could not run in the sandbox"],
      runId: 7,
      startedAt: 1_000,
      finishedAt: 61_000,
      durationMs: 60_000,
      harness: "claude-code",
      model: "opus",
      dashboardUrl: "http://localhost:4280/#/runs/7",
    });
  });

  test("a PR an earlier run already recorded is pr_updated", () => {
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run({ prUrl: "https://github.com/acme/backend/pull/12" }),
      prExistedBefore: true,
    });
    expect(result.outcome).toBe("pr_updated");
  });

  test("a successful run without a PR is no_changes", () => {
    const result = buildDelegatedTaskResult({ task: { status: "done" }, run: run() });
    expect(result.outcome).toBe("no_changes");
    expect(result.verification).toEqual([]);
    expect(result).not.toHaveProperty("dashboardUrl");
    expect(result).not.toHaveProperty("prState");
  });

  test("a pushed branch without a PR is branch_pushed", () => {
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run(),
      stages: [{ id: 2, runId: 7, stage: "delivery", status: "succeeded", createdAt: 3_000 }],
    });
    expect(result.outcome).toBe("branch_pushed");
    expect(formatTaskResultLines(result)[0]).toBe(
      "   Outcome: branch pushed (no PR) — branch feature/local-fix-sso",
    );
  });

  test("a failed task reports the row's message as error", () => {
    expect(
      buildDelegatedTaskResult({
        task: { status: "failed", message: "verify: tests failed" },
        run: run({ status: "failed" }),
      }),
    ).toMatchObject({ outcome: "failed", error: "verify: tests failed", runId: 7 });
    expect(buildDelegatedTaskResult({ task: { status: "failed" } })).toEqual({
      outcome: "failed",
      verification: [],
      error: "task pipeline did not complete cleanly",
    });
  });

  test("a done run whose PR creation failed is reported as failed", () => {
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run({ prFailure: "422 Validation Failed" }),
    });
    expect(result).toMatchObject({
      outcome: "failed",
      error: "PR creation failed: 422 Validation Failed",
    });
  });

  test("a handed-back run says why and how to reply; other outcomes do not", () => {
    const steps = { workspaceDir: "/w", configPath: "/w/workspace.toml", home: "/home/x" };
    const blocked = run({ status: "escalated", outcomeReason: "blocked: lint fails on main" });
    const result = buildDelegatedTaskResult({ task: { status: "done" }, run: blocked, steps });
    expect(result.stopReason).toBe("blocked: lint fails on main");
    expect(result.nextSteps).toEqual([
      {
        id: "reply-task",
        message: expect.stringContaining(
          'devintern worker add --resume local-fix-sso --message "<your reply>" --workspace /w/workspace.toml',
        ),
        command: "devintern worker task show local-fix-sso --json --workspace /w/workspace.toml",
      },
    ]);
    const lines = formatTaskResultLines(result).join("\n");
    expect(lines).toContain("Handed back: blocked: lint fails on main");
    expect(lines).toContain('--message "<your reply>"');

    for (const other of [
      buildDelegatedTaskResult({ task: { status: "done" }, run: run(), steps }),
      buildDelegatedTaskResult({ task: { status: "failed" }, run: blocked, steps }),
    ]) {
      expect(other.stopReason).toBeUndefined();
      expect(other.nextSteps).toBeUndefined();
    }
  });

  test("a cancelled task is cancelled, without an error", () => {
    const result = buildDelegatedTaskResult({ task: { status: "cancelled" } });
    expect(result).toEqual({ outcome: "cancelled", verification: [] });
  });

  test("the summary is bounded and flagged when cut", () => {
    const long = "word ".repeat(1_000);
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run(),
      stages: [
        implementationStage({
          report: `## Why\n${long}\n## What changed\n${long}\n## Verification\nall passes`,
        }),
      ],
    });
    expect(result.summary!.length).toBeLessThanOrEqual(MAX_RESULT_SUMMARY_CHARS);
    expect(result.summary!.endsWith("…")).toBe(true);
    expect(result.summaryTruncated).toBe(true);
  });

  test("the latest implementation stage wins", () => {
    const result = buildDelegatedTaskResult({
      task: { status: "done" },
      run: run(),
      stages: [
        implementationStage({ report: "## Why\nold" }),
        implementationStage({ report: "## Why\nnew", model: "sonnet" }),
      ],
    });
    expect(result.summary).toBe("## Why\nnew");
    expect(result.model).toBe("sonnet");
  });
});

describe("deliveredVerificationCaveats", () => {
  test("carries caveats lifted by the delivery summary and drops superseded ones", () => {
    const output = renderDeliveryOutput(
      REPORT,
      [
        {
          label: "Auto-review fix 1",
          summary: "## What changed\nRenamed.\n## Verification\n- typecheck could not run offline",
        },
        {
          label: "Auto-review fix 2",
          summary: "## What changed\nMore.\n## Verification\n- knip passes",
        },
      ],
      "",
    );
    const verification = output.slice(output.indexOf("## Verification") + "## Verification".length);
    expect(deliveredVerificationCaveats(verification)).toEqual([
      "Auto-review fix 1: typecheck could not run offline",
    ]);
  });

  test("keeps --no-verify and ignores sections without caveats", () => {
    expect(deliveredVerificationCaveats("- committed with --no-verify\n- lint passes")).toEqual([
      "committed with --no-verify",
    ]);
    expect(deliveredVerificationCaveats("- all checks pass")).toEqual([]);
    expect(deliveredVerificationCaveats(undefined)).toEqual([]);
  });
});

describe("formatTaskResultLines", () => {
  test("prints the outcome, PR, caveats, and duration", () => {
    expect(
      formatTaskResultLines({
        outcome: "pr_opened",
        prUrl: "https://github.com/acme/backend/pull/12",
        prState: "merged",
        verification: ["knip could not run"],
        durationMs: 252_000,
      }),
    ).toEqual([
      "   Outcome: PR opened — https://github.com/acme/backend/pull/12 (merged)",
      "   Verification caveats:",
      "     - knip could not run",
      "   Duration: 4m 12s",
    ]);
  });
});

describe("readDelegatedTaskResult", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "task-result-"));
    dbPath = workspaceDbPath(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function claimTask(store: InjectedTaskStore, taskKey: string) {
    store.enqueue({
      taskKey,
      repo: "backend",
      title: taskKey,
      body: "",
      taskFile: join(dir, `${taskKey}.md`),
    });
    return store.claimNext()!;
  }

  test("reads the claim's run, the PR state from the registry, and makes no network call", () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    const store = new InjectedTaskStore(dbPath);
    const runs = new RunStore(dbPath);
    const state = new WorkerState(dbPath);
    try {
      const prUrl = "https://github.com/acme/backend/pull/12";
      // An earlier run (before this claim) opened the PR.
      const earlier = runs.createRun({
        origin: "local",
        tracker: "local",
        taskKey: "local-a",
        repo: "backend",
      });
      runs.setRunPr(earlier, { url: prUrl, prNumber: 12 });
      runs.finishRun(earlier, "succeeded");
      const claimed = claimTask(store, "local-a");
      const id = runs.createRun({
        origin: "local",
        tracker: "local",
        taskKey: "local-a",
        repo: "backend",
        branch: "feature/local-a",
        harness: "codex",
      });
      runs.setRunPr(id, { url: prUrl, prNumber: 12 });
      runs.addStage(
        id,
        "implementation",
        "succeeded",
        "ok",
        JSON.stringify({ report: REPORT, model: "gpt-5" }),
      );
      runs.finishRun(id, "succeeded");
      store.finish(claimed.id, "done");
      state.recordAgentPr({
        repo: "acme/backend",
        prNumber: 12,
        branch: "feature/local-a",
        taskKey: "local-a",
      });
      state.markAgentPrClosed("acme/backend", 12, "merged");

      const task = store.getByTaskKey("local-a")!;
      const result = readDelegatedTaskResult(dbPath, task, {
        dashboardBaseUrl: "http://localhost:4280",
        defaultBranch: "main",
      });
      expect(result).toMatchObject({
        outcome: "pr_updated",
        prUrl,
        prNumber: 12,
        branch: "feature/local-a",
        baseBranch: "main",
        runId: id,
        harness: "codex",
        model: "gpt-5",
        verification: ["knip could not run in the sandbox"],
        dashboardUrl: `http://localhost:4280/#/runs/${id}`,
      });
      expect(result.prState).toBe("merged");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      state.close();
      runs.close();
      store.close();
    }
  });

  test("ignores a run from before the latest claim", () => {
    const store = new InjectedTaskStore(dbPath);
    const runs = new RunStore(dbPath);
    try {
      const stale = runs.createRun({
        origin: "local",
        tracker: "local",
        taskKey: "local-b",
        repo: "backend",
      });
      runs.finishRun(stale, "succeeded");
      const claimed = claimTask(store, "local-b");
      store.finish(claimed.id, "failed", "agent_start: harness missing");
      // Push the stale run before the claim.
      const task = { ...store.getByTaskKey("local-b")!, startedAt: Date.now() + 60_000 };
      expect(readDelegatedTaskResult(dbPath, task)).toEqual({
        outcome: "failed",
        verification: [],
        error: "agent_start: harness missing",
      });
    } finally {
      runs.close();
      store.close();
    }
  });

  test("a missing database still reports the outcome", () => {
    expect(
      readDelegatedTaskResult(join(dir, "missing.db"), {
        taskKey: "local-x",
        repo: "backend",
        status: "cancelled",
      }),
    ).toEqual({ outcome: "cancelled", verification: [] });
  });

  test("taskResultOptions reads the dashboard and default branch from workspace.toml", () => {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[workspace]\ndashboard = true\ndashboard_port = 4999\n\n[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"\ndefault_branch = "develop"\n`,
    );
    expect(taskResultOptions(dir, "backend")).toEqual({
      dashboardBaseUrl: "http://localhost:4999",
      defaultBranch: "develop",
      steps: { workspaceDir: dir, configPath: join(dir, "workspace.toml") },
    });
  });
});
