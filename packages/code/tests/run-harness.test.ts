/**
 * Behavior tests for `runAgentHarness` with a mocked agent harness.
 *
 * `spawnAgent` is the only real I/O seam: everything else the function touches
 * (tracker, git Utils, PR manager, detectors, state recorders) is stubbed via
 * `mock.module` so each test drives one exit branch and asserts the
 * resolve/reject polarity plus the tracker side effects.
 *
 * bun shares one module registry across test files, and `mock.restore()` does
 * not restore `mock.module` overrides, so we snapshot the real exports and
 * re-register them in `afterAll`.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import {
  WORKSPACE_PIPELINE_DEFAULT_ENV,
  WORKSPACE_PIPELINE_REPO_ENV,
} from "../src/lib/workspace/env";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import type { AgentHarness } from "@devintern/agent-harness";
import type { RewordCommitsInput } from "../src/lib/utils/confidential-commits";
import type { ReviewFeedback } from "../src/types/auto-review";
import type { PipelineConfig } from "../src/types/settings";
import { RUN_ORIGIN_ENV } from "../src/lib/observability/analytics";

// --- snapshot real modules before any mock.module override ---
// A run spawned by a worker inherits its origin; each test opts into worker mode explicitly.
const ambientRunOrigin = process.env[RUN_ORIGIN_ENV];
const realHarness = { ...(await import("@devintern/agent-harness")) };
const realUtils = { ...(await import("../src/lib/utils")) };
const realCodeHost = { ...(await import("../src/lib/code-host")) };
const realOutputDir = { ...(await import("../src/lib/config/output-dir")) };
const realProjectSettings = { ...(await import("../src/lib/config/project-settings")) };
const realAutoReview = { ...(await import("../src/lib/review/auto-review-loop")) };
const realRetryState = { ...(await import("../src/lib/state/retry-state")) };
const realRunRecorder = { ...(await import("../src/lib/state/run-recorder")) };
const realWorkerState = { ...(await import("../src/lib/state/worker-state")) };
const realRecordAgentPr = { ...(await import("../src/lib/state/record-agent-pr")) };
const realImplComment = { ...(await import("../src/lib/task/implementation-comment")) };
const realGitHookFixer = { ...(await import("../src/lib/agent/git-hook-fixer")) };
const realModel = { ...(await import("../src/lib/agent/model")) };
const realPlan = { ...(await import("../src/lib/agent/plan")) };
const realSandbox = { ...(await import("../src/lib/agent/sandbox")) };
const realUtilsPkg = { ...(await import("@devintern/utils")) };
const realRewordCommits = { ...(await import("../src/lib/utils/confidential-commits")) };

interface Scenario {
  stdout?: string;
  stderr?: string;
  closeCode?: number | null;
  spawnError?: NodeJS.ErrnoException;
  /** Emit `close` after this many ms (used to close after a timeout fires). */
  closeDelayMs?: number;
  maxTurns?: boolean;
  incomplete?: { incomplete: boolean; reasons: string[] };
  openQuestions?: { awaitingInput: boolean; questions: string[] };
  /** Overrides applied when the second, third, ... agent session spawns. */
  /** The branch has the same tree as its merge base and is not on origin yet. */
  emptyBranch?: boolean;
  laterSpawns?: Scenario[];
}

let scenario: Scenario;
let spawnCalls: number;
let outDir: string;
let taskFile: string;
let tracker: {
  postIncompleteImplementationComment: ReturnType<typeof mock>;
  transitionStatus: ReturnType<typeof mock>;
  postComment: ReturnType<typeof mock>;
  extractDescriptionText: () => string;
  getTask: ReturnType<typeof mock>;
};
let commitResult: { success: boolean; message: string; hookError?: string };
let commitResults: Array<typeof commitResult>;
let commitCalls: number;
let inheritedCommitCount: number;
let currentBranch: string;
let protectedBranch: boolean;
let headReads: number;
let headMovedDuringRun: boolean;
let lsRemoteFails: boolean;
let pushResult: { success: boolean; message: string; hookError?: string };
let pushResults: Array<typeof pushResult>;
let pushCallOptions: Array<{
  expectedBranch?: string;
  lease?: { branch: string; sha: string };
}>;
let hookFixerResult: boolean;
let hookFixerCalls: number;
let hookFixerArgs: Array<{
  hookType: "commit" | "push";
  cwd?: string;
  expectedBranch?: string;
  lease?: { branch: string; sha: string };
}>;
let hookResult: { success: boolean; message: string; hookError?: string };
let hookCalls: number;
let autoReviewCalls: number;
let verifyVerdicts: ReviewFeedback[];
let verifyCalls: number;
let deliveryEvents: string[];
let rewordCalls: RewordCommitsInput[];
let agentPrompts: string[];
let agentPromptLabels: Array<string | undefined>;
interface CapturedAutoReviewOptions {
  maxIterations?: number;
  minPriority?: string;
  reportedBlocker?: { reason?: string };
}
let autoReviewOptions: CapturedAutoReviewOptions[];
let pipelineConfig: PipelineConfig | undefined;
let prResult: {
  success: boolean;
  url?: string;
  message?: string;
  warnings?: string[];
  unsupportedPlatform?: boolean;
  permanent?: boolean;
};
let prCreateOptions: { artifactComment?: string; openReviewFindings?: string } | undefined;
let prImplementationSummary: string | undefined;
let postImplementationCommentMock: ReturnType<typeof mock>;
let recordedStages: Array<{ stage: string; data: unknown }>;
let recordedPrFailures: string[] = [];
let capturedErrors: string[] = [];
let autoReviewError: Error | undefined;
let autoReviewResult: Record<string, unknown> | undefined;

const HEAD_BEFORE = "1111111111111111111111111111111111111111";
const HEAD_AFTER = "2222222222222222222222222222222222222222";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
}

// Register this mock before every other one. `@devintern/utils` sits under the
// real `lib/utils` graph, and on Bun 1.5.0 a `mock.module` for it that comes
// after the `lib/utils` mock (with an earlier test file having already loaded
// the real graph) lets a later import re-evaluate the real `lib/utils`, so the
// code under test calls the real `Utils` instead of the fake.
mock.module("@devintern/utils", () => ({
  ...realUtilsPkg,
  captureError: (error: unknown) => {
    capturedErrors.push((error as Error).message);
  },
}));
mock.module("@devintern/agent-harness", () => ({
  ...realHarness,
  resolveExecutablePathWithRetry: async (path: string) => path,
  buildPromptArgs: (_harness: unknown, prompt: string) => {
    agentPrompts.push(prompt);
    return [];
  },
  reapTree: () => {},
  spawnAgent: async () => {
    spawnCalls++;
    const next = scenario.laterSpawns?.[spawnCalls - 2];
    if (next) scenario = { ...scenario, ...next };
    const child = new FakeChild();
    const emitClose = () => {
      if (scenario.stdout) child.stdout.emit("data", Buffer.from(scenario.stdout));
      if (scenario.stderr) child.stderr.emit("data", Buffer.from(scenario.stderr));
      child.emit("close", scenario.closeCode ?? 0);
    };
    if (scenario.spawnError) {
      setImmediate(() => child.emit("error", scenario.spawnError));
    } else if (scenario.closeDelayMs !== undefined) {
      setTimeout(emitClose, scenario.closeDelayMs);
    } else {
      setImmediate(emitClose);
    }
    return { child, cleanup: async () => {} };
  },
  detectMaxTurnsReached: () => scenario.maxTurns ?? false,
  findMaxTurnsReachedLine: () => undefined,
  detectIncompleteImplementation: () => scenario.incomplete ?? { incomplete: false, reasons: [] },
  detectOpenQuestions: () => scenario.openQuestions ?? { awaitingInput: false, questions: [] },
}));

mock.module("../src/lib/utils", () => ({
  GIT_CLEAN_ARGS: realUtils.GIT_CLEAN_ARGS,
  Utils: {
    runPrePushHookLocally: async () => {
      hookCalls++;
      return hookResult;
    },
    pushCurrentBranch: async (options?: {
      expectedBranch?: string;
      lease?: { branch: string; sha: string };
    }) => {
      deliveryEvents.push("push");
      pushCallOptions.push({ expectedBranch: options?.expectedBranch, lease: options?.lease });
      return pushResults.shift() ?? pushResult;
    },
    commitChanges: async () => {
      commitCalls++;
      deliveryEvents.push("commit");
      return commitResults.shift() ?? commitResult;
    },
    getCurrentBranch: async () => currentBranch,
    gitRefExists: async () => true,
    executeGitCommand: async (args: string[]) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") {
        headReads++;
        // The first read is the pre-run capture; later reads reflect any
        // commit the agent made while it was running.
        return {
          success: true,
          output: headReads === 1 || !headMovedDuringRun ? HEAD_BEFORE : HEAD_AFTER,
        };
      }
      if (args[1]?.endsWith("^{tree}")) {
        return {
          success: true,
          output: scenario.emptyBranch ? "tree-a\ntree-a" : "tree-a\ntree-b",
        };
      }
      if (args[0] === "ls-remote") {
        if (scenario.emptyBranch) return { success: true, output: "" };
        if (lsRemoteFails) {
          return { success: false, output: "", error: "connection timed out" };
        }
        // Real output is `<sha>\t<ref>`; readPublishedBranch keeps only the
        // exact ref because ls-remote also matches longer ref names.
        return {
          success: true,
          output: `${inheritedCommitCount}\trefs/heads/${currentBranch}`,
        };
      }
      return { success: true, output: String(inheritedCommitCount) };
    },
    isProtectedBranch: async () => protectedBranch,
    remoteBranchExists: async () => true,
    getMainBranchName: async () => "main",
  },
}));

// The rewording imports git directly instead of going through `Utils`, and the
// harness passes it no `cwd`: unmocked, it rewrites this checkout's commits.
// Both the confidential and the saved-WIP path end here.
mock.module("../src/lib/utils/confidential-commits", () => ({
  rewordCommitMessages: async (input: RewordCommitsInput) => {
    rewordCalls.push(input);
    return { success: true, rewritten: 0 };
  },
}));

mock.module("../src/lib/code-host", () => ({
  ...realCodeHost,
  PRManager: class {
    async getRepositoryVisibility() {
      return "public";
    }
    async createPullRequest(
      _task: unknown,
      _sourceBranch: string,
      _targetBranch: string,
      implementationSummary: string,
      options?: { artifactComment?: string; openReviewFindings?: string },
    ) {
      prCreateOptions = options;
      prImplementationSummary = implementationSummary;
      return prResult;
    }
  },
}));

mock.module("../src/lib/config/output-dir", () => ({
  resolveOutputDir: () => outDir,
  ensureOutputDir: () => outDir,
  taskOutputDir: (taskKey: string) => join(outDir, taskKey.toLowerCase()),
}));
// Pipelines come only from the workspace. A test's `pipelineConfig` stands in
// for a selected workspace pipeline; tests that pin a real workspace file
// through the env keep exercising the real selection.
const realPipelineSelection = { ...(await import("../src/lib/task/pipeline-selection")) };
mock.module("../src/lib/task/pipeline-selection", () => ({
  ...realPipelineSelection,
  selectPipelineConfig: (input: { cwd: string; env?: NodeJS.ProcessEnv }) => {
    const env = input.env ?? process.env;
    if (
      env[WORKSPACE_PIPELINE_REPO_ENV] ||
      env[WORKSPACE_PIPELINE_DEFAULT_ENV] ||
      !pipelineConfig
    ) {
      return realPipelineSelection.selectPipelineConfig(input);
    }
    return {
      config: pipelineConfig,
      scope: "workspace-repo" as const,
      sourcePath: join(input.cwd, "pipeline.json"),
      baseDir: input.cwd,
    };
  },
}));
mock.module("../src/lib/config/project-settings", () => ({
  loadProjectSettings: () => ({}),
  getTodoStatusForProject: () => "To Do",
  getPrStatusForProject: () => "In Review",
  resolveProjectKey: () => "PROJ",
}));
mock.module("../src/lib/review/auto-review-loop", () => ({
  ...realAutoReview,
  runAutoReviewLoop: async (options: CapturedAutoReviewOptions) => {
    autoReviewCalls++;
    autoReviewOptions.push(options);
    if (autoReviewError) throw autoReviewError;
    return (
      autoReviewResult ?? {
        success: true,
        iterations: 1,
        finalFeedback: [],
        unresolved: [],
        stopReason: "approved",
        history: [],
      }
    );
  },
  getPRDiff: () => "diff --git a/file b/file",
  runAgentPrompt: async (
    _prompt: string,
    _cwd: string,
    _harness: unknown,
    _path: string,
    options?: { label?: string },
  ) => {
    agentPromptLabels.push(options?.label);
    verifyCalls++;
    deliveryEvents.push("verify");
    return "verdict";
  },
  parseReviewFeedback: () =>
    verifyVerdicts.shift() ?? { summary: "approved", items: [], approved: true },
  filterByPriority: realAutoReview.filterByPriority,
}));
const recordIncompleteAttempt = mock((_taskKey: string) => {});
mock.module("../src/lib/state/retry-state", () => ({ recordIncompleteAttempt }));
mock.module("../src/lib/state/run-recorder", () => ({
  ...realRunRecorder,
  recordRunPr: () => {},
  recordRunPrFailure: (message: string) => {
    recordedPrFailures.push(message);
  },
  recordRunStage: (stage: string, data: unknown) => {
    recordedStages.push({ stage, data });
  },
  replaceRunStage: (stage: string, data: unknown) => {
    for (let i = recordedStages.length - 1; i >= 0; i -= 1) {
      if (recordedStages[i]?.stage === stage) recordedStages.splice(i, 1);
    }
    recordedStages.push({ stage, data });
  },
  hasRunStage: (stage: string) => recordedStages.some((entry) => entry.stage === stage),
  latestRunStage: (stage: string) => {
    for (let i = recordedStages.length - 1; i >= 0; i -= 1) {
      const entry = recordedStages[i];
      if (entry?.stage !== stage) continue;
      const data = entry.data as { status?: string; detail?: unknown };
      return {
        stage,
        status: data.status,
        detail: data.detail === undefined ? undefined : JSON.stringify(data.detail),
      };
    }
    return undefined;
  },
}));
mock.module("../src/lib/state/worker-state", () => ({
  ...realWorkerState,
  parseGitHubPrUrl: () => ({ repo: "o/r", prNumber: 1 }),
}));
mock.module("../src/lib/state/record-agent-pr", () => ({
  recordAgentPrFromUrl: () => {},
}));
mock.module("../src/lib/task/implementation-comment", () => ({
  postImplementationComment: (...args: unknown[]) => postImplementationCommentMock(...args),
}));
mock.module("../src/lib/agent/git-hook-fixer", () => ({
  isCommitAlreadyComplete: async () => false,
  runAgentHarnessToFixGitHook: async (
    hookType: "commit" | "push",
    _harness: unknown,
    _executablePath: string,
    _maxTurns: number,
    options?: {
      cwd?: string;
      expectedBranch?: string;
      lease?: { branch: string; sha: string };
    },
  ) => {
    hookFixerCalls++;
    hookFixerArgs.push({
      hookType,
      cwd: options?.cwd,
      expectedBranch: options?.expectedBranch,
      lease: options?.lease,
    });
    return hookFixerResult;
  },
}));
mock.module("../src/lib/agent/model", () => ({
  resolveAgentEffort: () => undefined,
  resolveAgentModel: () => undefined,
}));
mock.module("../src/lib/agent/plan", () => ({
  ...realPlan,
  createPlanImplementationPrompt: () => "prompt",
  logHookErrorToFile: () => {},
}));
mock.module("../src/lib/agent/sandbox", () => ({ ...realSandbox, getSandbox: async () => null }));

const { runAgentHarness } = await import("../src/lib/agent/run-harness");
// Resolve modules whose identity the assertions depend on (`instanceof`, shared
// registries and context) from the same registry state `run-harness` loads
// into. A static import above would be linked before the mocks exist and, when
// an earlier test file already loaded these modules, can be a different
// instance than the one the code under test sees.
const { registerStep } = await import("../src/lib/task/pipeline-registry");
const { runContext } = await import("../src/lib/cli/context");
const { parseImplementationOutcome } = await import("../src/lib/agent/implementation-outcome");
const { HarnessUnavailableError } = await import("../src/lib/agent/harness-startup");
const { listHarnessLogs } = await import("../src/lib/observability/harness-logs");
const { MarkdownTaskTrackerClient } =
  await import("../src/lib/trackers/markdown/markdown-task-tracker-client");
const { heldUsageLimit, resetHeldUsageLimits } =
  await import("../src/lib/agent/harness-limit-hold");
const { recordImplementationStage } = await import("../src/lib/task/implementation-stage");

const harness = {
  name: "claude-code",
  displayName: "Claude Code",
  buildArgs: () => ["--flag"],
  supportsMaxTurns: true,
} as unknown as AgentHarness;
const task = { key: "TASK-1" } as never;

function baseInput() {
  return {
    taskFile,
    harness,
    executablePath: "/usr/bin/agent",
    taskKey: "TASK-1",
    taskSummary: "Do the thing",
    task,
    tracker: tracker as never,
    skipComments: false,
  };
}

beforeEach(() => {
  inheritedCommitCount = 0;
  currentBranch = "feature/task-1";
  protectedBranch = false;
  headReads = 0;
  headMovedDuringRun = false;
  lsRemoteFails = false;
  scenario = {};
  spawnCalls = 0;
  commitResult = { success: true, message: "committed" };
  commitResults = [];
  commitCalls = 0;
  pushResult = { success: true, message: "pushed" };
  pushResults = [];
  pushCallOptions = [];
  hookFixerResult = false;
  hookFixerCalls = 0;
  hookFixerArgs = [];
  hookResult = { success: true, message: "hook ok" };
  hookCalls = 0;
  autoReviewCalls = 0;
  verifyVerdicts = [];
  verifyCalls = 0;
  agentPromptLabels = [];
  deliveryEvents = [];
  rewordCalls = [];
  agentPrompts = [];
  autoReviewOptions = [];
  recordedStages = [];
  recordedPrFailures = [];
  capturedErrors = [];
  autoReviewError = undefined;
  autoReviewResult = undefined;
  pipelineConfig = undefined;
  prResult = { success: true, url: "https://github.com/o/r/pull/1", warnings: [] };
  prCreateOptions = undefined;
  prImplementationSummary = undefined;
  postImplementationCommentMock = mock(async () => {});
  outDir = mkdtempSync(join(tmpdir(), "run-harness-"));
  mkdirSync(join(outDir, "task-1"), { recursive: true });
  taskFile = join(outDir, "task.md");
  writeFileSync(taskFile, "implement the thing", "utf8");
  tracker = {
    postIncompleteImplementationComment: mock(async () => {}),
    transitionStatus: mock(async () => {}),
    postComment: mock(async () => {}),
    extractDescriptionText: () => "description",
    getTask: mock(async () => task),
  };
  runContext.options = { verbose: false } as never;
  runContext.activeTaskContext = null;
  delete process.env.AGENT_HARNESS_TIMEOUT_MINUTES;
  delete process.env[RUN_ORIGIN_ENV];
  delete process.env.DEVINTERN_AUTOMATION_ID;
});

afterEach(() => {
  resetHeldUsageLimits();
  rmSync(outDir, { recursive: true, force: true });
  delete process.env.DEVINTERN_WORKSPACE_PIPELINE_REPO;
  delete process.env.DEVINTERN_WORKSPACE_PIPELINE_DEFAULT;
  delete process.env.DEVINTERN_WORKSPACE_REPO;
  delete process.env.DEVINTERN_AUTOMATION_ID;
});

afterAll(() => {
  if (ambientRunOrigin === undefined) delete process.env[RUN_ORIGIN_ENV];
  else process.env[RUN_ORIGIN_ENV] = ambientRunOrigin;
  mock.module("@devintern/agent-harness", () => ({ ...realHarness }));
  mock.module("../src/lib/utils", () => ({ ...realUtils }));
  mock.module("../src/lib/utils/confidential-commits", () => ({ ...realRewordCommits }));
  mock.module("../src/lib/code-host", () => ({ ...realCodeHost }));
  mock.module("../src/lib/config/output-dir", () => ({ ...realOutputDir }));
  mock.module("../src/lib/config/project-settings", () => ({ ...realProjectSettings }));
  mock.module("../src/lib/review/auto-review-loop", () => ({ ...realAutoReview }));
  mock.module("../src/lib/state/retry-state", () => ({ ...realRetryState }));
  mock.module("../src/lib/state/run-recorder", () => ({ ...realRunRecorder }));
  mock.module("../src/lib/state/worker-state", () => ({ ...realWorkerState }));
  mock.module("../src/lib/state/record-agent-pr", () => ({ ...realRecordAgentPr }));
  mock.module("../src/lib/task/implementation-comment", () => ({ ...realImplComment }));
  mock.module("../src/lib/agent/git-hook-fixer", () => ({ ...realGitHookFixer }));
  mock.module("../src/lib/agent/model", () => ({ ...realModel }));
  mock.module("../src/lib/agent/plan", () => ({ ...realPlan }));
  mock.module("../src/lib/agent/sandbox", () => ({ ...realSandbox }));
  mock.module("@devintern/utils", () => ({ ...realUtilsPkg }));
});

describe("runAgentHarness follow-up suggestions", () => {
  test.each([
    ["a succeeded run", []],
    ["a blocked run", ['<!-- devintern:outcome status=blocked reason="gate failed" -->']],
  ])("stores the suggestions of %s", async (_name, outcomeLines) => {
    scenario.stdout = [
      "<!-- devintern:summary:start -->",
      "## Why",
      "Audit finished.",
      "<!-- devintern:summary:end -->",
      ...outcomeLines,
      "<!-- devintern:suggestions:start -->",
      '[{"title":"Fix the gate","body":"details","kind":"task"}]',
      "<!-- devintern:suggestions:end -->",
      "That notice is from an old monitor; my summary stands.",
    ].join("\n");
    realRunRecorder.beginRun({ origin: "scheduled", taskKey: "TASK-1" });
    const runId = realRunRecorder.getActiveRunContext()!.id;
    try {
      const startedAt = Date.now();
      await runAgentHarness(baseInput());
      recordImplementationStage(join(outDir, "task-1"), startedAt, harness.displayName);

      const store = new realRunRecorder.RunStore();
      try {
        expect(store.listSuggestions(runId).map((item) => item.title)).toEqual(["Fix the gate"]);
      } finally {
        store.close();
      }
    } finally {
      realRunRecorder.endRun("succeeded");
    }
  });
});

describe("runAgentHarness early failures", () => {
  test("rejects when the task file is missing", async () => {
    await expect(
      runAgentHarness({ ...baseInput(), taskFile: join(outDir, "missing.md") }),
    ).rejects.toThrow("Task file not found");
  });

  test("rejects with install guidance on spawn ENOENT", async () => {
    scenario.spawnError = Object.assign(new Error("spawn agent ENOENT"), { code: "ENOENT" });
    await expect(runAgentHarness(baseInput())).rejects.toThrow("CLI not found");
  });

  test("rejects with UsageLimitError when the harness hits a limit", async () => {
    scenario.closeCode = 1;
    scenario.stderr = "Claude usage limit reached\nresets 10am";
    await expect(runAgentHarness(baseInput())).rejects.toThrow(realHarness.UsageLimitError);
  });

  describe("usage limit after the agent's output", () => {
    const limitLine = "You've hit your 5-hour limit · resets 1pm";
    const summary = [
      "<!-- devintern:summary:start -->",
      "## Why",
      "The bug is fixed.",
      "## Verification",
      "Tests pass.",
      "<!-- devintern:summary:end -->",
    ].join("\n");
    let savedEnv: { child?: string; file?: string };

    beforeEach(() => {
      savedEnv = {
        child: process.env.DEVINTERN_WORKER_CHILD,
        file: process.env.DEVINTERN_USAGE_LIMIT_FILE,
      };
      process.env.DEVINTERN_WORKER_CHILD = "1";
      process.env.DEVINTERN_USAGE_LIMIT_FILE = join(outDir, "hint.json");
      scenario.closeCode = 143;
    });

    afterEach(() => {
      for (const [key, value] of [
        ["DEVINTERN_WORKER_CHILD", savedEnv.child],
        ["DEVINTERN_USAGE_LIMIT_FILE", savedEnv.file],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    test("a complete summary is delivered and the limit is recorded", async () => {
      scenario.stdout = `${summary}\n${limitLine}\n`;
      await runAgentHarness({ ...baseInput(), createPr: true });

      expect(deliveryEvents).toEqual(["commit", "push"]);
      expect(prCreateOptions).toBeDefined();
      expect(recordedStages.find((entry) => entry.stage === "implementation")?.data).toMatchObject({
        status: "succeeded",
      });
      expect(heldUsageLimit(harness)).toBeDefined();
      expect(existsSync(join(outDir, "hint.json"))).toBe(true);
      expect(
        readFileSync(join(outDir, "task-1", "implementation-summary.md"), "utf8"),
      ).not.toContain(limitLine);
    });

    test("the message on stderr counts too", async () => {
      scenario.stdout = summary;
      scenario.stderr = limitLine;
      await runAgentHarness({ ...baseInput(), createPr: true });
      expect(deliveryEvents).toEqual(["commit", "push"]);
    });

    test("a verify fix is not started on the limited harness", async () => {
      scenario.stdout = `${summary}\n${limitLine}\n`;
      verifyVerdicts = [
        {
          summary: "broken",
          approved: false,
          items: [
            { priority: "high", category: "bug", issue: "still broken", suggestion: "fix it" },
          ],
        } as unknown as ReviewFeedback,
      ];
      await expect(
        runAgentHarness({ ...baseInput(), verify: { onFail: "loopback" } }),
      ).rejects.toThrow(realHarness.UsageLimitError);
      expect(deliveryEvents).toEqual(["commit", "verify"]);
      expect(spawnCalls).toBe(1);
    });

    for (const [name, retryOutput, accepted] of [
      ["a complete summary", summary, true],
      ["no summary", "Working on it.", false],
    ] as const) {
      test(`a plan retry that hit the limit after ${name}`, async () => {
        scenario.closeCode = 0;
        scenario.stdout = "I've created a plan for the requested change.";
        scenario.laterSpawns = [{ closeCode: 143, stdout: `${retryOutput}\n${limitLine}\n` }];
        commitResults = [{ success: false, message: "No changes to commit" }];

        const run = runAgentHarness({ ...baseInput(), createPr: true });
        if (accepted) {
          await run;
          expect(deliveryEvents).toContain("push");
          expect(heldUsageLimit(harness)).toBeDefined();
        } else {
          await expect(run).rejects.toThrow(realHarness.UsageLimitError);
          expect(deliveryEvents).not.toContain("push");
        }
        expect(spawnCalls).toBe(2);
      });
    }

    for (const [name, stdout] of [
      ["no summary", `Working on it.\n${limitLine}\n`],
      ["a truncated summary", `<!-- devintern:summary:start -->\n## Why\nThe bug\n${limitLine}\n`],
      [
        "a second summary left open",
        `${summary}\n<!-- devintern:summary:start -->\n## Why\n${limitLine}\n`,
      ],
    ] as const) {
      test(`${name} keeps the deferral path`, async () => {
        scenario.stdout = stdout;
        await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
          realHarness.UsageLimitError,
        );
        expect(deliveryEvents).toEqual([]);
        expect(heldUsageLimit(harness)).toBeUndefined();
        expect(existsSync(join(outDir, "hint.json"))).toBe(false);
      });
    }
  });

  test("rejects on a non-zero exit code after the agent ran", async () => {
    scenario.closeCode = 1;
    scenario.stdout = "The agent tried and failed.\n";
    await expect(runAgentHarness(baseInput())).rejects.toThrow("Agent exited with code 1");
  });

  test("includes the agent's last failure line in a non-zero exit error", async () => {
    scenario.closeCode = 1;
    scenario.stdout = "working...\n";
    scenario.stderr = "warning: transient retry\nfatal: remote repository not found\n";
    await expect(runAgentHarness(baseInput())).rejects.toThrow(
      "Agent exited with code 1: fatal: remote repository not found",
    );
  });

  test("classifies a sandbox/mise startup failure separately", async () => {
    scenario.closeCode = 1;
    scenario.stderr =
      "mise ERROR Failed to install npm:@xai-official/grok: Permission denied (os error 13)";
    await expect(runAgentHarness(baseInput())).rejects.toThrow(HarnessUnavailableError);
  });

  test("rejects when the agent times out", async () => {
    process.env.AGENT_HARNESS_TIMEOUT_MINUTES = "0";
    scenario.closeDelayMs = 20;
    await expect(runAgentHarness(baseInput())).rejects.toThrow("timed out");
  });
});

describe("runAgentHarness non-commit outcomes", () => {
  test("max-turns resolves, reports incomplete, and moves the task back to To Do", async () => {
    scenario.stdout = "partial work before the turn cap";
    scenario.maxTurns = true;

    await runAgentHarness(baseInput());

    expect(tracker.postIncompleteImplementationComment).toHaveBeenCalledTimes(1);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "To Do");
  });

  test("incomplete implementation resolves and reports without committing", async () => {
    scenario.stdout = "I could not finish this";
    scenario.incomplete = { incomplete: true, reasons: ["failure language"] };

    await runAgentHarness(baseInput());

    expect(tracker.postIncompleteImplementationComment).toHaveBeenCalledTimes(1);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "To Do");
  });

  test("open questions resolve and post the questions as a comment", async () => {
    scenario.stdout = "Which database should I use?";
    scenario.openQuestions = { awaitingInput: true, questions: ["Which database?"] };
    recordIncompleteAttempt.mockClear();

    await runAgentHarness(baseInput());

    expect(tracker.postComment).toHaveBeenCalledTimes(1);
    expect(tracker.postIncompleteImplementationComment).not.toHaveBeenCalled();
    expect(recordIncompleteAttempt).toHaveBeenCalledWith(
      "TASK-1",
      expect.any(String),
      "description",
    );
  });

  test("success without git resolves and posts no tracker comments", async () => {
    scenario.stdout = "done";

    await runAgentHarness({ ...baseInput(), enableGit: false });

    expect(tracker.postComment).not.toHaveBeenCalled();
    expect(tracker.postIncompleteImplementationComment).not.toHaveBeenCalled();
  });

  test("records the report without a late reply to a background notification", async () => {
    scenario.stdout = [
      "Implemented the parser.",
      "<!-- devintern:summary:start -->",
      "## Why",
      "Parsing failed.",
      "<!-- devintern:summary:end -->",
      "",
      "This notice is from an old monitor. My earlier summary stands.",
      "",
    ].join("\n");

    await runAgentHarness({ ...baseInput(), enableGit: false });

    const implementation = recordedStages.find((entry) => entry.stage === "implementation");
    const data = implementation?.data as { detail?: { report?: string } } | undefined;
    const report = data?.detail?.report;
    expect(report).toContain("Parsing failed.");
    expect(report).not.toContain("old monitor");
  });

  test("ignores a stale incomplete summary from a prior attempt when recording the stage", async () => {
    const taskDir = join(outDir, "task-1");
    mkdirSync(taskDir, { recursive: true });
    const stalePath = join(taskDir, "implementation-summary-incomplete.md");
    writeFileSync(stalePath, "stale halt from a prior attempt", "utf8");
    const staleSeconds = (Date.now() - 60_000) / 1000;
    utimesSync(stalePath, staleSeconds, staleSeconds);
    scenario.stdout = "Implemented the parser and its tests.";

    await runAgentHarness({ ...baseInput(), enableGit: false });

    const implementation = recordedStages.find((entry) => entry.stage === "implementation");
    const data = implementation?.data as {
      status?: string;
      detail?: { report?: string };
    };
    expect(data.status).toBe("succeeded");
    expect(data.detail?.report).toContain("Implemented the parser");
  });
});

describe("runAgentHarness git delivery", () => {
  test("records the implementation stage before auto-review can interrupt delivery", async () => {
    // The worker restart shape: the agent finished and wrote its report, then
    // auto-review hit a usage limit before the pipeline could record the stage.
    // The durable stage must already exist so session pickup can reuse it.
    scenario.stdout = "Implemented the parser and its tests.";
    autoReviewError = new realHarness.UsageLimitError();

    await expect(
      runAgentHarness({ ...baseInput(), createPr: true, autoReview: true }),
    ).rejects.toThrow(realHarness.UsageLimitError);

    const implementation = recordedStages.find((entry) => entry.stage === "implementation");
    expect(implementation).toBeDefined();
    const data = implementation?.data as {
      status?: string;
      detail?: { report?: string };
    };
    expect(data.status).toBe("succeeded");
    expect(data.detail?.report).toContain("Implemented the parser");
  });

  test.each([
    ["1", "succeeded"],
    [undefined, "failed"],
  ])(
    "a network block during auto-review (worker child: %s) leaves the implementation %s",
    async (workerChild, status) => {
      const saved = process.env.DEVINTERN_WORKER_CHILD;
      if (workerChild) process.env.DEVINTERN_WORKER_CHILD = workerChild;
      else delete process.env.DEVINTERN_WORKER_CHILD;
      scenario.stdout = "Implemented the parser and its tests.";
      autoReviewError = new realHarness.ProviderBlockedError("API Error: blocked");
      try {
        await expect(
          runAgentHarness({ ...baseInput(), createPr: true, autoReview: true }),
        ).rejects.toThrow(realHarness.ProviderBlockedError);
      } finally {
        if (saved === undefined) delete process.env.DEVINTERN_WORKER_CHILD;
        else process.env.DEVINTERN_WORKER_CHILD = saved;
      }

      const stages = recordedStages.filter((entry) => entry.stage === "implementation");
      expect(stages.map((entry) => (entry.data as { status: string }).status)).toEqual([status]);
    },
  );

  test("verifies and publishes inherited commits when pickup needs no new edits", async () => {
    scenario.stdout = "The inherited implementation is complete and validated.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 2;
    await runAgentHarness({
      ...baseInput(),
      createPr: true,
      resumeBranch: "feature/task-1",
      verify: {},
    });
    expect(deliveryEvents).toEqual(["commit", "verify", "push"]);
    expect(hookCalls).toBeGreaterThan(0);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  describe("delivery resumed after a usage limit", () => {
    const summary = "Implemented the parser before the limit hit.";

    beforeEach(() => {
      // The WIP commit is already on the branch: nothing left to commit.
      commitResult = { success: false, message: "No changes to commit" };
      inheritedCommitCount = 1;
    });

    test("starts at verify without running the implementation agent", async () => {
      await runAgentHarness({
        ...baseInput(),
        createPr: true,
        verify: {},
        resumeDelivery: { step: "verify", summary },
      });

      expect(agentPrompts).toEqual([]);
      expect(deliveryEvents).toEqual(["commit", "verify", "push"]);
      const implementation = recordedStages.find((entry) => entry.stage === "implementation");
      expect(implementation?.data).toMatchObject({
        status: "succeeded",
        detail: { report: summary },
      });
    });

    test("a limit in auto-review does not repeat the verification that passed", async () => {
      await runAgentHarness({
        ...baseInput(),
        createPr: true,
        verify: {},
        autoReview: true,
        resumeDelivery: {
          step: "auto-review",
          summary,
          checkpoint: { autoReviewOutcome: null, remainingWork: [] },
        },
      });

      expect(agentPrompts).toEqual([]);
      expect(verifyCalls).toBe(0);
      expect(autoReviewCalls).toBe(1);
      expect(deliveryEvents).toContain("push");
    });

    test("verification runs again when its earlier results were not saved", async () => {
      await runAgentHarness({
        ...baseInput(),
        createPr: true,
        verify: {},
        autoReview: true,
        resumeDelivery: { step: "auto-review", summary },
      });

      expect(verifyCalls).toBe(1);
      expect(autoReviewCalls).toBe(1);
    });

    test("an unknown step re-runs every delivery step", async () => {
      await runAgentHarness({
        ...baseInput(),
        createPr: true,
        verify: {},
        resumeDelivery: { step: "a-plugin-since-removed", summary },
      });

      expect(agentPrompts).toEqual([]);
      expect(deliveryEvents).toEqual(["commit", "verify", "push"]);
    });
  });

  test("publishes commits the agent created on a fresh run", async () => {
    scenario.stdout = "The implementation is complete.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 2;
    headMovedDuringRun = true;
    await runAgentHarness({ ...baseInput(), createPr: true, verify: {} });
    expect(deliveryEvents).toEqual(["commit", "verify", "push"]);
    expect(commitCalls).toBe(1);
    expect(hookCalls).toBeGreaterThan(0);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("passes the started branch and published lease to publish", async () => {
    scenario.stdout = "The inherited implementation is complete.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 2;

    await runAgentHarness({
      ...baseInput(),
      createPr: true,
      resumeBranch: "feature/task-1",
    });

    expect(pushCallOptions).toEqual([
      {
        expectedBranch: "feature/task-1",
        lease: { branch: "feature/task-1", sha: "2" },
      },
    ]);
  });

  test("keeps the publish guard when the remote probe fails", async () => {
    scenario.stdout = "The inherited implementation is complete.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 2;
    // `readPublishedBranch` returns undefined when `ls-remote` fails, so the
    // lease is unknown. The stray-branch guard must still name the branch the
    // run started on.
    lsRemoteFails = true;

    await runAgentHarness({
      ...baseInput(),
      createPr: true,
      resumeBranch: "feature/task-1",
    });

    expect(pushCallOptions).toEqual([{ expectedBranch: "feature/task-1", lease: undefined }]);
  });

  test("keeps the started branch and lease across a hook-fixer amend retry", async () => {
    scenario.stdout = "The inherited implementation is complete.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 2;
    // The first push fails in the pre-push hook, the fixer amends the commit,
    // and the retry must still name the branch and lease the run started from.
    hookFixerResult = true;
    pushResults = [
      { success: false, message: "hook failed", hookError: "pre-push tests failed" },
      { success: true, message: "pushed after amend" },
    ];

    await runAgentHarness({
      ...baseInput(),
      createPr: true,
      resumeBranch: "feature/task-1",
    });

    expect(hookFixerCalls).toBe(1);
    // The real verification dry-run must see the same lease publish uses, or a
    // rewritten resumed branch is rejected as non-fast-forward.
    expect(hookFixerArgs).toEqual([
      {
        hookType: "push",
        cwd: undefined,
        expectedBranch: "feature/task-1",
        lease: { branch: "feature/task-1", sha: "2" },
      },
    ]);
    expect(deliveryEvents).toEqual(["commit", "push", "push"]);
    expect(pushCallOptions).toEqual([
      { expectedBranch: "feature/task-1", lease: { branch: "feature/task-1", sha: "2" } },
      { expectedBranch: "feature/task-1", lease: { branch: "feature/task-1", sha: "2" } },
    ]);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("does not publish a clean tree when the branch has no commits ahead", async () => {
    scenario.stdout = "No additional edits needed.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 0;
    await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
      "Implementation was not committed",
    );
    expect(deliveryEvents).not.toContain("push");
    expect(tracker.transitionStatus).not.toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("marks the early implementation stage failed when delivery halts", async () => {
    scenario.stdout = "Implemented the parser and its tests.";
    commitResult = { success: false, message: "No changes to commit" };

    await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
      "Implementation was not committed",
    );

    const implementation = [...recordedStages]
      .reverse()
      .find((entry) => entry.stage === "implementation");
    const data = implementation?.data as {
      status?: string;
      detail?: { report?: string; deliveryError?: string };
    };
    expect(data.status).toBe("failed");
    expect(data.detail?.report).toContain("Implemented the parser");
    expect(data.detail?.deliveryError).toContain("Implementation was not committed");
  });

  test("does not publish agent commits on the PR target branch", async () => {
    scenario.stdout = "No additional edits needed.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 2;
    currentBranch = "main";
    await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
      "Implementation was not committed",
    );
    expect(deliveryEvents).not.toContain("push");
  });

  test("does not publish agent commits on a protected branch", async () => {
    scenario.stdout = "No additional edits needed.";
    commitResult = { success: false, message: "No changes to commit" };
    inheritedCommitCount = 2;
    protectedBranch = true;
    await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
      "Implementation was not committed",
    );
    expect(deliveryEvents).not.toContain("push");
  });

  test("does not publish a resumed branch with no inherited implementation commits", async () => {
    scenario.stdout = "No additional edits needed.";
    commitResult = { success: false, message: "No changes to commit" };
    await expect(
      runAgentHarness({ ...baseInput(), createPr: true, resumeBranch: "feature/task-1" }),
    ).rejects.toThrow("Implementation was not committed");
    expect(deliveryEvents).not.toContain("push");
  });

  test("rejects an implementation with no changes before publishing", async () => {
    scenario.stdout = "done";
    commitResult = { success: false, message: "No changes to commit" };

    await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
      "Implementation was not committed",
    );

    expect(deliveryEvents).toEqual(["commit"]);
    expect(postImplementationCommentMock).not.toHaveBeenCalled();
    expect(tracker.transitionStatus).not.toHaveBeenCalled();
  });

  test("accepts an allowed no-op, comments the summary, and does not publish", async () => {
    scenario.stdout = "main is green; no changes needed";
    commitResult = { success: false, message: "No changes to commit" };

    await runAgentHarness({ ...baseInput(), createPr: true, allowNoChanges: true });

    expect(deliveryEvents).toEqual(["commit"]);
    expect(postImplementationCommentMock).toHaveBeenCalledTimes(1);
    expect(tracker.transitionStatus).not.toHaveBeenCalled();
  });

  test("an allowed no-op posts no comment with skipComments", async () => {
    scenario.stdout = "main is green; no changes needed";
    commitResult = { success: false, message: "No changes to commit" };

    await runAgentHarness({ ...baseInput(), allowNoChanges: true, skipComments: true });

    expect(postImplementationCommentMock).not.toHaveBeenCalled();
  });

  test("still rejects an uncommitted run when allowNoChanges is off", async () => {
    scenario.stdout = "done";
    commitResult = { success: false, message: "No changes to commit" };

    await expect(
      runAgentHarness({ ...baseInput(), createPr: true, allowNoChanges: false }),
    ).rejects.toThrow("Implementation was not committed");
  });

  describe("agent-reported outcome with no changes", () => {
    const NOOP_REPORT =
      'Already merged.\n<!-- devintern:outcome status=noop reason="Already implemented by #283" -->\n';
    const BLOCKED_REPORT =
      'Could not start.\n<!-- devintern:outcome status=blocked reason="test gate failed" -->\n';
    const IN_SCOPE_RUNS: Array<{ name: string; setup: () => void }> = [
      { name: "an ad-hoc task", setup: () => (process.env[RUN_ORIGIN_ENV] = "local") },
      {
        name: "a scheduled automation run",
        setup: () => {
          process.env[RUN_ORIGIN_ENV] = "scheduled";
          process.env.DEVINTERN_AUTOMATION_ID = "nightly";
        },
      },
      {
        name: "a manual automation run",
        setup: () => {
          process.env[RUN_ORIGIN_ENV] = "manual";
          process.env.DEVINTERN_AUTOMATION_ID = "nightly";
        },
      },
    ];

    function activeContext() {
      runContext.activeTaskContext = {
        taskKey: "TASK-1",
        tracker: tracker as never,
        projectKey: "PROJ",
        movedToInProgress: false,
      };
    }

    for (const run of IN_SCOPE_RUNS) {
      test(`${run.name} with status=noop is a successful no-op without publishing`, async () => {
        run.setup();
        activeContext();
        scenario.stdout = NOOP_REPORT;
        commitResult = { success: false, message: "No changes to commit" };
        // These runs read a markdown task file, which gets no comment.
        const markdown = new MarkdownTaskTrackerClient({ tasksDirectory: tmpdir() });

        await runAgentHarness({ ...baseInput(), tracker: markdown as never, createPr: true });

        expect(deliveryEvents).toEqual(["commit"]);
        expect(hookCalls).toBe(0);
        expect(postImplementationCommentMock).not.toHaveBeenCalled();
        expect(tracker.transitionStatus).not.toHaveBeenCalled();
        expect(runContext.activeTaskContext?.noopDeliveryReason).toBe(
          "noop: Already implemented by #283",
        );
      });

      test(`${run.name} with no marker still fails at commit`, async () => {
        run.setup();
        activeContext();
        scenario.stdout = "done";
        commitResult = { success: false, message: "No changes to commit" };

        await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
          "Implementation was not committed",
        );
        expect(runContext.activeTaskContext?.noopDeliveryReason).toBeUndefined();
      });
    }

    test("a noop marker without a reason records a default noop reason", async () => {
      process.env[RUN_ORIGIN_ENV] = "local";
      activeContext();
      scenario.stdout = "Nothing to do.\n<!-- devintern:outcome status=noop -->\n";
      commitResult = { success: false, message: "No changes to commit" };

      await runAgentHarness({ ...baseInput(), createPr: true });

      expect(runContext.activeTaskContext?.noopDeliveryReason).toBe(
        "noop: the agent reported nothing to change",
      );
    });

    for (const run of IN_SCOPE_RUNS) {
      test(`${run.name} with status=done and no changes succeeds without a noop reason`, async () => {
        run.setup();
        activeContext();
        scenario.stdout = "Filed the ticket.\n<!-- devintern:outcome status=done -->\n";
        commitResult = { success: false, message: "No changes to commit" };

        await runAgentHarness({ ...baseInput(), createPr: true });

        expect(deliveryEvents).toEqual(["commit"]);
        expect(hookCalls).toBe(0);
        expect(runContext.activeTaskContext?.noopDeliveryReason).toBeUndefined();
      });
    }

    test("status=partial with no changes still fails on an ad-hoc task", async () => {
      process.env[RUN_ORIGIN_ENV] = "local";
      scenario.stdout = 'Half.\n<!-- devintern:outcome status=partial reason="half" -->\n';
      commitResult = { success: false, message: "No changes to commit" };

      await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
        "Implementation was not committed",
      );
    });

    test("status=blocked with no changes stops delivery so the run can escalate", async () => {
      process.env[RUN_ORIGIN_ENV] = "local";
      activeContext();
      scenario.stdout = BLOCKED_REPORT;
      commitResult = { success: false, message: "No changes to commit" };

      await runAgentHarness({ ...baseInput(), createPr: true });

      expect(deliveryEvents).toEqual(["commit"]);
      expect(runContext.activeTaskContext?.noopDeliveryReason).toBeUndefined();
    });

    for (const [origin, status, report] of [
      [undefined, "noop", NOOP_REPORT],
      ["worker", "noop", NOOP_REPORT],
      ["worker", "done", "Done.\n<!-- devintern:outcome status=done -->\n"],
    ] as const) {
      test(`a tracker-ticket run (origin ${origin ?? "unset"}) with status=${status} still fails`, async () => {
        if (origin) process.env[RUN_ORIGIN_ENV] = origin;
        activeContext();
        scenario.stdout = report;
        commitResult = { success: false, message: "No changes to commit" };

        await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
          "Implementation was not committed",
        );
        expect(runContext.activeTaskContext?.noopDeliveryReason).toBeUndefined();
      });
    }

    test("a tracker-ticket run with --allow-no-changes keeps its plain no-op", async () => {
      process.env[RUN_ORIGIN_ENV] = "worker";
      activeContext();
      scenario.stdout = NOOP_REPORT;
      commitResult = { success: false, message: "No changes to commit" };

      await runAgentHarness({ ...baseInput(), createPr: true, allowNoChanges: true });

      expect(deliveryEvents).toEqual(["commit"]);
      expect(postImplementationCommentMock).toHaveBeenCalledTimes(1);
      expect(runContext.activeTaskContext?.noopDeliveryReason).toBeUndefined();
    });

    test("agent commits are still delivered before the noop marker is considered", async () => {
      process.env[RUN_ORIGIN_ENV] = "local";
      activeContext();
      scenario.stdout = NOOP_REPORT;
      commitResult = { success: false, message: "No changes to commit" };
      inheritedCommitCount = 1;
      headMovedDuringRun = true;

      await runAgentHarness({ ...baseInput(), createPr: true });

      expect(deliveryEvents).toEqual(["commit", "push"]);
      expect(runContext.activeTaskContext?.noopDeliveryReason).toBeUndefined();
    });
  });

  test("a push refused by the user's setup is not reported as a DevIntern defect", async () => {
    scenario.stdout = "done";
    pushResult = { success: false, message: "Authentication failed: bad credentials" };

    const error = await runAgentHarness({ ...baseInput(), createPr: true }).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Push failed");
    expect((error as { reportToErrorTracking?: boolean }).reportToErrorTracking).toBe(false);
  });

  test("an unclassified push failure still reaches error tracking", async () => {
    scenario.stdout = "done";
    pushResult = { success: false, message: "Push rejected" };

    const error = await runAgentHarness({ ...baseInput(), createPr: true }).catch((e) => e);

    expect((error as { reportToErrorTracking?: boolean }).reportToErrorTracking).toBeUndefined();
  });

  test("rejects a failed push without posting completion or transitioning the task", async () => {
    scenario.stdout = "done";
    pushResult = { success: false, message: "Push rejected" };

    await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
      "Push failed",
    );

    expect(deliveryEvents).toEqual(["commit", "push"]);
    expect(postImplementationCommentMock).not.toHaveBeenCalled();
    expect(tracker.transitionStatus).not.toHaveBeenCalled();
  });

  test("requests a structured briefing and posts it without progress output", async () => {
    const summary = "## What changed\nImplemented the thing.\n## Verification\nTests passed.";
    scenario.stdout = `Exploring the codebase.\n<!-- devintern:summary:start -->\n${summary}\n<!-- devintern:summary:end -->`;

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(agentPrompts[0]).toContain("implement the thing");
    for (const heading of [
      "Why",
      "What changed",
      "Scope",
      "Tradeoffs",
      "Blast Radius",
      "Verification",
    ]) {
      expect(agentPrompts[0]).toContain(`## ${heading}\n`);
    }
    expect(postImplementationCommentMock).toHaveBeenCalledWith(
      tracker,
      "TASK-1",
      summary,
      "Do the thing",
    );
  });

  test("commits and posts the implementation summary when no PR is requested", async () => {
    scenario.stdout = "done";

    await runAgentHarness(baseInput());

    expect(postImplementationCommentMock).toHaveBeenCalledTimes(1);
    expect(tracker.transitionStatus).not.toHaveBeenCalled();
    // No PR requested → no PR failure recorded, so the run is not re-queueable.
    expect(recordedPrFailures).toEqual([]);
  });

  test("creates a PR and transitions the task to the PR status", async () => {
    scenario.stdout = "done";

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(postImplementationCommentMock).toHaveBeenCalledTimes(1);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
    expect(recordedPrFailures).toEqual([]);
  });

  test("flags a retryable PR failure and tells the tracker the ticket is stuck", async () => {
    scenario.stdout = "done";
    prResult = { success: false, message: "GitHub API 502 Bad Gateway" };
    runContext.activeTaskContext = {
      taskKey: "TASK-1",
      tracker: tracker as never,
      projectKey: "TASK",
      movedToInProgress: true,
    };

    const dbDir = mkdtempSync(join(tmpdir(), "run-harness-pr-retry-"));
    const originalOrigin = process.env[RUN_ORIGIN_ENV];
    const originalDb = process.env.WEBHOOK_QUEUE_DB;
    process.env[RUN_ORIGIN_ENV] = "worker";
    process.env.WEBHOOK_QUEUE_DB = join(dbDir, "queue.db");
    try {
      await runAgentHarness({ ...baseInput(), createPr: true });
    } finally {
      if (originalOrigin === undefined) delete process.env[RUN_ORIGIN_ENV];
      else process.env[RUN_ORIGIN_ENV] = originalOrigin;
      if (originalDb === undefined) delete process.env.WEBHOOK_QUEUE_DB;
      else process.env.WEBHOOK_QUEUE_DB = originalDb;
      rmSync(dbDir, { recursive: true, force: true });
    }

    expect(runContext.activeTaskContext?.prCreationFailure).toBe("GitHub API 502 Bad Gateway");
    // The run itself records the failed attempt (dashboard re-queue evidence).
    expect(recordedPrFailures).toEqual(["GitHub API 502 Bad Gateway"]);
    expect(tracker.postComment).toHaveBeenCalledTimes(1);
    const [key, content] = (tracker.postComment as ReturnType<typeof mock>).mock.calls[0] as [
      string,
      { body: string },
    ];
    expect(key).toBe("TASK-1");
    expect(content.body).toContain("Pull request could not be created");
    expect(content.body).toContain("feature/task-1");
    expect(content.body).toContain("GitHub API 502 Bad Gateway");
    expect(content.body).toContain("re-run the whole ticket on its next poll");
    expect(tracker.transitionStatus).not.toHaveBeenCalled();
  });

  test.each([
    { permanent: false, message: "GitHub API 502 Bad Gateway" },
    { permanent: true, message: "GitHub API 401 Bad credentials" },
  ])(
    "an interactive CLI PR failure comment makes no worker promises (permanent=$permanent)",
    async ({ permanent, message }) => {
      // RUN_ORIGIN_ENV is cleared in beforeEach: an interactive CLI run.
      expect(process.env[RUN_ORIGIN_ENV]).toBeUndefined();
      scenario.stdout = "done";
      prResult = { success: false, message, ...(permanent ? { permanent: true } : {}) };
      runContext.activeTaskContext = {
        taskKey: "TASK-1",
        tracker: tracker as never,
        projectKey: "TASK",
        movedToInProgress: true,
      };
      await runAgentHarness({ ...baseInput(), createPr: true });

      expect(tracker.postComment).toHaveBeenCalledTimes(1);
      const [, content] = (tracker.postComment as ReturnType<typeof mock>).mock.calls[0] as [
        string,
        { body: string },
      ];
      expect(content.body).toContain("Pull request could not be created");
      expect(content.body).toContain(message);
      expect(content.body).toContain("Re-run with `--create-pr` after fixing the cause.");
      expect(content.body.toLowerCase()).not.toContain("worker");
      expect(content.body).not.toContain("attempts");
    },
  );

  test("tells the tracker no re-run is coming on the attempt that hits the cap", async () => {
    scenario.stdout = "done";
    prResult = { success: false, message: "GitHub API 502 Bad Gateway" };
    runContext.activeTaskContext = {
      taskKey: "TASK-1",
      tracker: tracker as never,
      projectKey: "TASK",
      movedToInProgress: true,
    };
    const { actionedSourceKeyFromEnv } = await import("../src/lib/task/actioned-state");
    const { MAX_PR_DELIVERY_ATTEMPTS, prDeliveryFailuresKey } =
      await import("../src/lib/task/actioned-without-pr");
    const dbDir = mkdtempSync(join(tmpdir(), "run-harness-pr-cap-"));
    const originalOrigin = process.env[RUN_ORIGIN_ENV];
    const originalDb = process.env.WEBHOOK_QUEUE_DB;
    process.env[RUN_ORIGIN_ENV] = "worker";
    process.env.WEBHOOK_QUEUE_DB = join(dbDir, "queue.db");
    try {
      const state = new realWorkerState.WorkerState();
      state.setMeta(
        prDeliveryFailuresKey(actionedSourceKeyFromEnv(), "TASK-1"),
        String(MAX_PR_DELIVERY_ATTEMPTS - 1),
      );
      state.close();

      await runAgentHarness({ ...baseInput(), createPr: true });
    } finally {
      if (originalOrigin === undefined) delete process.env[RUN_ORIGIN_ENV];
      else process.env[RUN_ORIGIN_ENV] = originalOrigin;
      if (originalDb === undefined) delete process.env.WEBHOOK_QUEUE_DB;
      else process.env.WEBHOOK_QUEUE_DB = originalDb;
      rmSync(dbDir, { recursive: true, force: true });
    }

    const [, content] = (tracker.postComment as ReturnType<typeof mock>).mock.calls[0] as [
      string,
      { body: string },
    ];
    expect(content.body).toContain(`This was the last of ${MAX_PR_DELIVERY_ATTEMPTS} attempts`);
    expect(content.body).not.toContain("re-run the whole ticket on its next poll");
  });

  test("does not report, flag, or comment when the code host is unsupported", async () => {
    scenario.stdout = "done";
    prResult = { success: false, message: "Could not detect", unsupportedPlatform: true };
    runContext.activeTaskContext = {
      taskKey: "TASK-1",
      tracker: tracker as never,
      projectKey: "TASK",
      movedToInProgress: true,
    };

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(runContext.activeTaskContext?.prCreationFailure).toBeUndefined();
    expect(runContext.activeTaskContext?.prDeliveryFailure).toBeUndefined();
    expect(tracker.postComment).not.toHaveBeenCalled();
    expect(capturedErrors).toEqual([]);
  });

  test("comments but does not flag a permanent PR failure such as a missing token", async () => {
    scenario.stdout = "done";
    prResult = {
      success: false,
      permanent: true,
      message: "GitHub client not configured. Please set GITHUB_TOKEN",
    };
    runContext.activeTaskContext = {
      taskKey: "TASK-1",
      tracker: tracker as never,
      projectKey: "TASK",
      movedToInProgress: true,
    };
    process.env[RUN_ORIGIN_ENV] = "worker";

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(runContext.activeTaskContext?.prCreationFailure).toBeUndefined();
    expect(runContext.activeTaskContext?.prDeliveryFailure).toEqual({
      message: "GitHub client not configured. Please set GITHUB_TOKEN",
      permanent: true,
    });
    // Still recorded on the run (a failed attempt, even though the worker will
    // not re-run it), so a dependent task's gate does not read this
    // pushed-but-PR-less success as "nothing to deliver".
    expect(recordedPrFailures).toEqual(["GitHub client not configured. Please set GITHUB_TOKEN"]);
    expect(capturedErrors).toEqual(["GitHub client not configured. Please set GITHUB_TOKEN"]);
    expect(tracker.postComment).toHaveBeenCalledTimes(1);
    const [, content] = (tracker.postComment as ReturnType<typeof mock>).mock.calls[0] as [
      string,
      { body: string },
    ];
    expect(content.body).toContain("will not run this ticket again until it changes");
  });

  test("flags a retryable PR failure without commenting under --skip-comments", async () => {
    scenario.stdout = "done";
    prResult = { success: false, message: "rate limited" };
    runContext.activeTaskContext = {
      taskKey: "TASK-1",
      tracker: tracker as never,
      projectKey: "TASK",
      movedToInProgress: true,
    };

    await runAgentHarness({ ...baseInput(), createPr: true, skipComments: true });

    expect(runContext.activeTaskContext?.prCreationFailure).toBe("rate limited");
    expect(runContext.activeTaskContext?.prDeliveryFailure).toEqual({
      message: "rate limited",
      permanent: false,
    });
    expect(recordedPrFailures).toEqual(["rate limited"]);
    expect(tracker.postComment).not.toHaveBeenCalled();
  });

  test("publishes explicitly selected artifacts independently of the plugin name", async () => {
    scenario.stdout = "done";
    const name = `report-${randomUUID()}`;
    registerStep({
      name,
      create: () => ({
        name,
        run: async (context) => {
          const path = join(context.outputDir, "explanation.md");
          writeFileSync(path, "Reviewers: focus on the undo stack.");
          await context.artifacts.addFile({
            key: "explanation",
            path,
            title: "Explanation",
            kind: "explanation",
            mediaType: "text/markdown",
          });
          return { kind: "continue" };
        },
      }),
    });
    pipelineConfig = {
      artifacts: {
        publish: {
          destination: "pr-comment",
          select: [{ key: "explanation", presentation: "inline" }],
        },
      },
      steps: [{ use: "implement" }, { use: "commit" }, { use: name }, { use: "finalize" }],
    };

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(prCreateOptions?.artifactComment).toContain("Reviewers: focus on the undo stack.");
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("does not publish artifacts without an explicit publication policy", async () => {
    scenario.stdout = "done";

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(prCreateOptions?.artifactComment).toBeUndefined();
  });

  test.each([undefined, "feature/task-1"])(
    "retries a plan-only run before delivering inherited commits (%s)",
    async (resumeBranch) => {
      scenario.stdout = "I've created a plan for the requested change.";
      commitResults = [{ success: false, message: "No changes to commit" }];
      inheritedCommitCount = 2;

      await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true, resumeBranch });

      expect(commitCalls).toBe(2);
      expect(hookCalls).toBe(1);
      expect(autoReviewCalls).toBe(0);
      expect(agentPrompts[1]).toContain("## Final implementation summary");
      expect(postImplementationCommentMock).toHaveBeenCalledTimes(1);
      expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
    },
  );

  test("delivers commits the plan agent created itself", async () => {
    // Regression: the plan retry committed its own work, so the follow-up
    // pipeline commit found a clean tree and failed the run with
    // "Implementation was not committed".
    scenario.stdout = "I've created a plan for the requested change.";
    commitResults = [
      { success: false, message: "No changes to commit" },
      { success: false, message: "No changes to commit" },
    ];
    inheritedCommitCount = 2;

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(commitCalls).toBe(2);
    expect(deliveryEvents).toContain("push");
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("does not retry a completed run whose transcript mentions plans and summaries", async () => {
    // Regression for a redundant plan retry: the completion report talked
    // about the plan, a summary, and the implementation, which the old
    // generic fallback misread as plan-only behavior.
    scenario.stdout = [
      "## Summary",
      "I followed the plan from the task and finished the implementation.",
      "Implementation summary: the requested behavior now works.",
    ].join("\n");
    commitResults = [{ success: false, message: "No changes to commit" }];
    inheritedCommitCount = 2;

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(agentPrompts).toHaveLength(1);
    expect(commitCalls).toBe(1);
    expect(deliveryEvents).toContain("push");
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("retries an explicit plan-only run with no changes and no new commit", async () => {
    scenario.stdout = "I've created a plan for the requested change.";
    commitResults = [{ success: false, message: "No changes to commit" }];

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(agentPrompts).toHaveLength(2);
    expect(commitCalls).toBe(2);
    expect(deliveryEvents).toContain("push");
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("delivers a self-committed run instead of retrying it as plan-only", async () => {
    // Regression for a redundant plan retry: the agent committed its own work
    // (HEAD advanced) and left a clean tree, so the pipeline saw
    // "No changes to commit" even though the implementation was delivered.
    scenario.stdout = "I've created a plan, then implemented and committed it.";
    commitResults = [{ success: false, message: "No changes to commit" }];
    inheritedCommitCount = 1;
    headMovedDuringRun = true;

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(agentPrompts).toHaveLength(1);
    expect(commitCalls).toBe(1);
    expect(deliveryEvents).toContain("push");
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("validates hooks before and after auto-review", async () => {
    scenario.stdout = "done";

    await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true });

    expect(autoReviewCalls).toBe(1);
    expect(hookCalls).toBe(2);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("records the auto-review stop reason and open findings in the stage", async () => {
    scenario.stdout = "done";
    const open = {
      priority: "medium",
      category: "bug",
      file: "src/a.ts",
      line: "4",
      issue: "Errors are swallowed.",
      suggestion: "Rethrow.",
    };
    autoReviewResult = {
      success: false,
      iterations: 3,
      finalFeedback: { summary: "still open", items: [open], approved: false },
      unresolved: [open],
      stopReason: "non_convergent",
      nonConvergence: "flat_blocking_count",
      history: [],
    };

    await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true });

    const stage = recordedStages.find((entry) => entry.stage === "auto_review");
    const data = stage?.data as {
      status?: string;
      summary?: string;
      detail?: { stopReason?: string; nonConvergence?: string; unresolved?: unknown[] };
    };
    expect(data.status).toBe("failed");
    expect(data.detail?.stopReason).toBe("non_convergent");
    expect(data.detail?.nonConvergence).toBe("flat_blocking_count");
    expect(data.detail?.unresolved).toEqual([open]);
    expect(data.summary).toContain("stopped early, not converging, 1 unresolved");
    expect(data.summary).toContain("[medium] src/a.ts:4: Errors are swallowed.");
    // The run still delivers the PR.
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
    // The open findings go into the PR body.
    expect(prCreateOptions?.openReviewFindings).toContain("not converging");
    expect(prCreateOptions?.openReviewFindings).toContain(
      "- **medium** `src/a.ts:4`: Errors are swallowed.",
    );
  });

  test("records an errored auto-review loop with a stop reason", async () => {
    scenario.stdout = "done";
    autoReviewError = new Error("reviewer crashed");

    await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true });

    const stage = recordedStages.find((entry) => entry.stage === "auto_review");
    const data = stage?.data as { detail?: { stopReason?: string } } | undefined;
    expect(data?.detail?.stopReason).toBe("error");
  });

  describe("a blocked implementation reviewed before publishing", () => {
    const REASON = "the link check failed";
    const ORIGINAL = { status: "blocked", reason: REASON } as const;
    const confidential = { key: "TASK-1", labels: ["confidential"] } as never;

    /** An approved loop whose one fix pass committed, with or without clearing the blocker. */
    function reviewedWith(fixOutcome?: { status: "done" }) {
      return {
        success: true,
        iterations: 1,
        finalFeedback: { summary: "", items: [], approved: true },
        unresolved: [],
        stopReason: "approved",
        history: [
          {
            iteration: 1,
            feedback: { summary: "", items: [], approved: false },
            addressed: [{ priority: "high", category: "bug", issue: "Dead link", suggestion: "" }],
            ...(fixOutcome ? { fixOutcome, fixCommitted: true } : {}),
          },
        ],
      };
    }

    const savedOutcome = () =>
      parseImplementationOutcome(
        readFileSync(join(outDir, "task-1", "implementation-summary.md"), "utf8"),
      );

    beforeEach(() => {
      scenario.stdout = `Half done.\n<!-- devintern:outcome status=blocked reason="${REASON}" -->\n`;
    });

    test.each([
      ["a resolved blocker", { status: "done" } as const, { status: "done" } as const],
      ["an unresolved blocker", undefined, ORIGINAL],
    ])("%s reaches the saved summary and the PR body", async (_name, fixOutcome, expected) => {
      autoReviewResult = reviewedWith(fixOutcome);

      await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true });

      expect(autoReviewOptions.map((options) => options.reportedBlocker)).toEqual([
        { reason: REASON },
      ]);
      expect(savedOutcome()).toEqual(expected);
      expect(parseImplementationOutcome(prImplementationSummary ?? "")).toEqual(expected);
    });

    test("no blocker is passed when the implementation did not report one", async () => {
      scenario.stdout = "done";
      await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true });
      expect(autoReviewOptions).toHaveLength(1);
      expect(autoReviewOptions[0]?.reportedBlocker).toBeUndefined();
    });

    test.each([
      ["pushed once its blocker is resolved", { status: "done" } as const, ["commit", "push"]],
      ["held while its blocker stands", undefined, ["commit"]],
    ])("a confidential task is %s", async (_name, fixOutcome, events) => {
      autoReviewResult = reviewedWith(fixOutcome);

      await runAgentHarness({
        ...baseInput(),
        task: confidential,
        createPr: true,
        autoReview: true,
      });

      expect(deliveryEvents).toEqual(events);
      // An agent's own message is neutralized; nothing of the ticket is published.
      expect(rewordCalls.some((call) => call.shouldReword("quotes the ticket"))).toBe(true);
      expect(prImplementationSummary !== undefined).toBe(fixOutcome !== undefined);
    });
  });

  test("verifies the committed diff before pushing", async () => {
    scenario.stdout = "done";

    await runAgentHarness({ ...baseInput(), createPr: true, verify: {} });

    expect(deliveryEvents).toEqual(["commit", "verify", "push"]);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("halts a failed verdict and returns the ticket to To Do", async () => {
    scenario.stdout = "done";
    verifyVerdicts = [
      {
        summary: "Required behavior missing",
        approved: false,
        items: [{ priority: "high", category: "bug", issue: "Missing case", suggestion: "Fix it" }],
      },
    ];

    await runAgentHarness({ ...baseInput(), createPr: true, verify: { onFail: "halt" } });

    expect(deliveryEvents).toEqual(["commit", "verify"]);
    expect(tracker.postIncompleteImplementationComment).toHaveBeenCalledTimes(1);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "To Do");
  });

  test("repairs a failed verdict, recommits, and verifies before publishing", async () => {
    scenario.stdout = "done";
    verifyVerdicts = [
      {
        summary: "Required behavior missing",
        approved: false,
        items: [{ priority: "high", category: "bug", issue: "Missing case", suggestion: "Fix it" }],
      },
      { summary: "Approved", approved: true, items: [] },
    ];

    const savedWorkspace = process.env.DEVINTERN_WORKSPACE_DIR;
    const savedLogs = process.env.DEVINTERN_HARNESS_LOGS;
    process.env.DEVINTERN_WORKSPACE_DIR = mkdtempSync(join(tmpdir(), "run-harness-logs-"));
    delete process.env.DEVINTERN_HARNESS_LOGS;
    let labels: Array<string | undefined>;
    try {
      await runAgentHarness({ ...baseInput(), createPr: true, verify: { maxIterations: 2 } });
      // Newest first on disk; the repair is labelled after the verify round it fixes.
      labels = listHarnessLogs()
        .map((log) => log.label)
        .reverse();
    } finally {
      rmSync(process.env.DEVINTERN_WORKSPACE_DIR, { recursive: true, force: true });
      if (savedWorkspace === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
      else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspace;
      if (savedLogs !== undefined) process.env.DEVINTERN_HARNESS_LOGS = savedLogs;
    }

    expect(verifyCalls).toBe(2);
    expect(deliveryEvents).toEqual(["commit", "verify", "commit", "verify", "push"]);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
    expect(labels).toEqual(["implementation", "verify-fix-1"]);
    expect(agentPromptLabels).toEqual(["verify #1", "verify #2"]);
  });

  describe("commits that cancel out", () => {
    const NOOP = '<!-- devintern:outcome status=noop reason="The docs already match" -->';
    const REJECTED: ReviewFeedback = {
      summary: "Wrong claim",
      approved: false,
      items: [{ priority: "high", category: "bug", issue: "Not true", suggestion: "Drop it" }],
    };
    const PLUGIN = `revert-${randomUUID()}`;

    /** A verify fix that reverts the implementation and reports `report`. */
    function revertInFixRound(report: string): void {
      scenario.stdout = "Added the row.";
      scenario.laterSpawns = [{ stdout: report, emptyBranch: true }];
      verifyVerdicts = [REJECTED];
      runContext.activeTaskContext = {
        taskKey: "TASK-1",
        tracker: tracker as never,
        projectKey: "PROJ",
        movedToInProgress: false,
      };
    }

    test("a noop fix round settles the run, tickets included, without another pass", async () => {
      revertInFixRound(NOOP);

      await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true, verify: {} });

      expect(deliveryEvents).toEqual(["commit", "verify", "commit"]);
      expect(autoReviewCalls).toBe(0);
      expect(runContext.activeTaskContext?.noopDeliveryReason).toBe("noop: The docs already match");
      expect(postImplementationCommentMock).toHaveBeenCalledTimes(1);
      expect(tracker.transitionStatus).not.toHaveBeenCalled();
    });

    test("without a marker the run fails instead of publishing", async () => {
      revertInFixRound("Reverted it.");

      await expect(runAgentHarness({ ...baseInput(), createPr: true, verify: {} })).rejects.toThrow(
        "The branch has no net change against main",
      );

      expect(deliveryEvents).toEqual(["commit", "verify", "commit", "verify"]);
      expect(postImplementationCommentMock).not.toHaveBeenCalled();
      expect(tracker.transitionStatus).not.toHaveBeenCalled();
    });

    test("without a marker --allow-no-changes accepts it", async () => {
      revertInFixRound("Reverted it.");

      await runAgentHarness({ ...baseInput(), createPr: true, allowNoChanges: true, verify: {} });

      expect(deliveryEvents).toEqual(["commit", "verify", "commit"]);
      expect(runContext.activeTaskContext?.noopDeliveryReason).toBeUndefined();
    });

    test("status=done is accepted only where it is for a run without commits", async () => {
      const done = "<!-- devintern:outcome status=done -->";
      revertInFixRound(done);
      await expect(runAgentHarness({ ...baseInput(), createPr: true, verify: {} })).rejects.toThrow(
        "The branch has no net change against main",
      );

      process.env[RUN_ORIGIN_ENV] = "local";
      scenario = { stdout: done, emptyBranch: true };
      spawnCalls = 0;
      deliveryEvents = [];
      await runAgentHarness({ ...baseInput(), createPr: true, verify: {} });
      expect(deliveryEvents).toEqual(["commit"]);
    });

    test("a branch emptied after the last commit step is caught before the push", async () => {
      scenario.stdout = "Added the row.";
      registerStep({
        name: PLUGIN,
        create: () => ({
          name: PLUGIN,
          run: async () => {
            scenario.emptyBranch = true;
          },
        }),
      });
      pipelineConfig = {
        steps: [{ use: "implement" }, { use: "commit" }, { use: PLUGIN }, { use: "finalize" }],
      };

      await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
        "The branch has no net change against main",
      );
      expect(deliveryEvents).toEqual(["commit"]);
    });

    test("a run without a pull request is not checked", async () => {
      scenario.stdout = "done";
      scenario.emptyBranch = true;

      await runAgentHarness(baseInput());

      expect(postImplementationCommentMock).toHaveBeenCalledTimes(1);
    });
  });

  test("runs configured plugin and multiple verifiers before publishing", async () => {
    scenario.stdout = "done";
    const name = `review-plugin-${randomUUID()}`;
    registerStep({
      name,
      create: () => ({
        name,
        run: async (context) => {
          deliveryEvents.push("plugin");
          await context.runAgentPrompt("pick screenshots");
          await context.runAgentPrompt("explain", { label: "explainer" });
        },
      }),
    });
    pipelineConfig = {
      steps: [
        { use: "implement" },
        { use: "commit" },
        { use: "verify", onFail: "halt" },
        { use: name },
        { use: "verify", onFail: "halt" },
        { use: "finalize" },
      ],
    };

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(deliveryEvents).toEqual([
      "commit",
      "verify",
      "plugin",
      "verify",
      "verify",
      "verify",
      "push",
    ]);
    expect(agentPromptLabels).toEqual(["verify #1", name, "explainer", "verify #2"]);
    expect(tracker.transitionStatus).toHaveBeenCalledWith("TASK-1", "In Review");
  });

  test("rejects invalid pipeline settings before launching the agent", async () => {
    pipelineConfig = { steps: [{ use: "implement" }, { use: "verify" }] };

    await expect(runAgentHarness(baseInput())).rejects.toThrow("follow commit");
    expect(commitCalls).toBe(0);
  });

  test("selects the workspace per-repository pipeline file", async () => {
    scenario.stdout = "done";
    pipelineConfig = { steps: [{ use: "implement" }, { use: "verify" }] };
    const file = join(outDir, "backend-pipeline.json");
    writeFileSync(
      file,
      JSON.stringify({ steps: [{ use: "implement" }, { use: "commit" }, { use: "finalize" }] }),
    );
    process.env.DEVINTERN_WORKSPACE_PIPELINE_REPO = file;

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(deliveryEvents).toEqual(["commit", "push"]);
  });

  test("a selected workspace pipeline ignores the CLI verify fallback", async () => {
    scenario.stdout = "done";
    const file = join(outDir, "fallback-pipeline.json");
    writeFileSync(
      file,
      JSON.stringify({ steps: [{ use: "implement" }, { use: "commit" }, { use: "finalize" }] }),
    );
    process.env.DEVINTERN_WORKSPACE_PIPELINE_REPO = file;

    await runAgentHarness({ ...baseInput(), createPr: true, verify: {} });

    expect(verifyCalls).toBe(0);
    expect(deliveryEvents).toEqual(["commit", "push"]);
  });

  test("a workspace default pipeline ignores the CLI verify fallback", async () => {
    scenario.stdout = "done";
    const file = join(outDir, "default-pipeline.json");
    writeFileSync(
      file,
      JSON.stringify({ steps: [{ use: "implement" }, { use: "commit" }, { use: "finalize" }] }),
    );
    process.env.DEVINTERN_WORKSPACE_PIPELINE_DEFAULT = file;

    await runAgentHarness({ ...baseInput(), createPr: true, verify: {} });

    expect(verifyCalls).toBe(0);
    expect(deliveryEvents).toEqual(["commit", "push"]);
  });

  test("fails a missing workspace pipeline file with the routed repository", async () => {
    const file = join(outDir, "missing-workspace.json");
    process.env.DEVINTERN_WORKSPACE_PIPELINE_REPO = file;
    process.env.DEVINTERN_WORKSPACE_REPO = "backend";

    await expect(runAgentHarness(baseInput())).rejects.toThrow(/repository "backend"/);
    await expect(runAgentHarness(baseInput())).rejects.toThrow(/Cannot read pipeline file/);
    await expect(runAgentHarness(baseInput())).rejects.toThrow(/missing-workspace\.json/);
    expect(commitCalls).toBe(0);
  });

  test("names the routed repository and source when the workspace pipeline is invalid", async () => {
    const file = join(outDir, "invalid-workspace.json");
    writeFileSync(
      file,
      JSON.stringify({
        steps: [{ use: "implement" }, { use: "commit" }, { use: "nope" }, { use: "finalize" }],
      }),
    );
    process.env.DEVINTERN_WORKSPACE_PIPELINE_REPO = file;
    process.env.DEVINTERN_WORKSPACE_REPO = "backend";

    await expect(runAgentHarness(baseInput())).rejects.toThrow(/repository "backend"/);
    await expect(runAgentHarness(baseInput())).rejects.toThrow(/workspace-repo/);
    await expect(runAgentHarness(baseInput())).rejects.toThrow(/invalid-workspace\.json/);
    await expect(runAgentHarness(baseInput())).rejects.toThrow(/Unknown pipeline step/);
    expect(commitCalls).toBe(0);
  });

  test("propagates an unexpected plugin failure before commit", async () => {
    scenario.stdout = "done";
    const name = `failing-plugin-${randomUUID()}`;
    registerStep({
      name,
      create: () => ({
        name,
        run: async () => {
          throw new Error("Plugin failed unexpectedly");
        },
      }),
    });
    pipelineConfig = {
      steps: [{ use: "implement" }, { use: name }, { use: "commit" }, { use: "finalize" }],
    };

    await expect(runAgentHarness(baseInput())).rejects.toThrow("Plugin failed unexpectedly");
    expect(commitCalls).toBe(0);
  });

  test("validates hooks before publishing when auto-review is omitted", async () => {
    scenario.stdout = "done";
    pipelineConfig = {
      steps: [{ use: "implement" }, { use: "commit" }, { use: "finalize" }],
    };

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(hookCalls).toBe(1);
    expect(deliveryEvents).toEqual(["commit", "push"]);
  });

  test("stops before push if a pipeline without auto-review fails hook validation", async () => {
    scenario.stdout = "done";
    hookResult = { success: false, message: "hook failed" };
    pipelineConfig = {
      steps: [{ use: "implement" }, { use: "commit" }, { use: "finalize" }],
    };

    await expect(runAgentHarness({ ...baseInput(), createPr: true })).rejects.toThrow(
      "Pre-push validation failed",
    );

    expect(hookCalls).toBe(1);
    expect(deliveryEvents).toEqual(["commit"]);
    expect(tracker.transitionStatus).not.toHaveBeenCalled();
  });

  test("uses configured auto-review options", async () => {
    scenario.stdout = "done";
    pipelineConfig = {
      steps: [
        { use: "implement" },
        { use: "commit" },
        { use: "auto-review", maxIterations: 2, minSeverity: "high" },
        { use: "finalize" },
      ],
    };

    await runAgentHarness({ ...baseInput(), createPr: true, autoReview: true });

    expect(autoReviewOptions[0]).toMatchObject({ maxIterations: 2, minPriority: "high" });
    expect(hookCalls).toBe(2);
  });

  test("lets a plugin repeat implementation with structured feedback", async () => {
    scenario.stdout = "done";
    const name = `loopback-plugin-${randomUUID()}`;
    let runs = 0;
    registerStep({
      name,
      create: () => ({
        name,
        run: async (context) => {
          runs++;
          expect(context.results.some((record) => record.step === "commit")).toBe(true);
          if (runs === 1) {
            return {
              kind: "repeat",
              from: "implement",
              maxRepeats: 1,
              feedback: {
                summary: "Missing case",
                approved: false,
                items: [
                  {
                    priority: "high",
                    category: "bug",
                    issue: "Missing case",
                    suggestion: "Fix it",
                  },
                ],
              },
            } as const;
          }
          return { kind: "continue" } as const;
        },
      }),
    });
    pipelineConfig = {
      steps: [{ use: "implement" }, { use: "commit" }, { use: name }, { use: "finalize" }],
    };

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(runs).toBe(2);
    expect(commitCalls).toBe(2);
    expect(agentPrompts[1]).toContain("Missing case");
    expect(agentPrompts[1]).toContain("## Final implementation summary");
    expect(deliveryEvents).toEqual(["commit", "commit", "push"]);
  });

  test("lets a plugin stop without marking the task incomplete", async () => {
    scenario.stdout = "done";
    const name = `stop-plugin-${randomUUID()}`;
    registerStep({
      name,
      create: () => ({
        name,
        run: async () => ({ kind: "halt", haltKind: "stop", reason: "Manual approval needed" }),
      }),
    });
    pipelineConfig = {
      steps: [{ use: "implement" }, { use: "commit" }, { use: name }, { use: "finalize" }],
    };

    await runAgentHarness({ ...baseInput(), createPr: true });

    expect(deliveryEvents).toEqual(["commit"]);
    expect(tracker.postIncompleteImplementationComment).not.toHaveBeenCalled();
    expect(tracker.transitionStatus).not.toHaveBeenCalled();
  });

  test("offers the configured agent and diff to a custom verification step", async () => {
    scenario.stdout = "done";
    const name = `agent-plugin-${randomUUID()}`;
    let observed:
      | { diff: string; verdict: string; approved: boolean; blocking: number }
      | undefined;
    registerStep({
      name,
      create: () => ({
        name,
        run: async (context) => {
          const verdict = await context.runAgentPrompt("Check the task");
          const feedback = context.parseReviewFeedback(verdict);
          observed = {
            diff: context.getDiff(),
            verdict,
            approved: feedback.approved,
            blocking: context.filterByPriority(feedback.items, "high").length,
          };
        },
      }),
    });
    pipelineConfig = {
      steps: [{ use: "implement" }, { use: "commit" }, { use: name }, { use: "finalize" }],
    };

    await runAgentHarness(baseInput());

    expect(observed).toEqual({
      diff: "diff --git a/file b/file",
      verdict: "verdict",
      approved: true,
      blocking: 0,
    });
  });

  test("runs custom checks while Git delivery is disabled", async () => {
    scenario.stdout = "done";
    const name = `no-git-plugin-${randomUUID()}`;
    let observedWarnings: string[] = [];
    registerStep({
      name,
      create: () => ({
        name,
        run: async (context) => {
          observedWarnings = [...context.warnings];
        },
      }),
    });
    pipelineConfig = {
      steps: [
        { use: "implement" },
        { use: "commit" },
        { use: "verify" },
        { use: name },
        { use: "finalize" },
      ],
    };

    await runAgentHarness({ ...baseInput(), enableGit: false });

    expect(commitCalls).toBe(0);
    expect(verifyCalls).toBe(0);
    expect(observedWarnings).toEqual(["__verify-1: verify skipped: git workflow disabled"]);
    expect(postImplementationCommentMock).not.toHaveBeenCalled();
  });
});
