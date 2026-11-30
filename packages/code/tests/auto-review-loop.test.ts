import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentHarness } from "@devintern/agent-harness";

import { runAutoReviewLoop } from "../src/lib/review/auto-review-loop";
import type { AutoReviewLoopDeps } from "../src/lib/review/auto-review-loop";
import type { ReviewFeedback, ReviewFeedbackItem, ReviewPriority } from "../src/types/auto-review";

const blocking: ReviewFeedbackItem = {
  priority: "medium",
  confidence: "high",
  category: "code-quality",
  file: "src/a.ts",
  line: "1",
  issue: "The exported value is never asserted.",
  evidence: "tests/a.test.ts:3 checks only a prefix",
  suggestion: "Assert the exact value.",
};

const unapproved: ReviewFeedback = {
  summary: "One blocking finding remains.",
  approved: false,
  items: [blocking],
};
const approvedClean: ReviewFeedback = { summary: "Looks good.", approved: true, items: [] };
// The parser rejects an approval that lists findings at or above `medium`, so
// an approval with items to address only occurs when the loop's threshold is
// below that, e.g. `minPriority: "low"`.
const lowItem: ReviewFeedbackItem = { ...blocking, priority: "low", issue: "Rename the helper." };
const approvedWithItems: ReviewFeedback = {
  summary: "Approve; one small note.",
  approved: true,
  items: [lowItem],
};

/** Stand-in for the side-effecting steps; records each action in order. */
function fakeDeps(verdicts: ReviewFeedback[]): {
  deps: AutoReviewLoopDeps;
  actions: string[];
} {
  const actions: string[] = [];
  let reviews = 0;
  const deps: AutoReviewLoopDeps = {
    getPRDiff: () => "diff --git a/src/a.ts b/src/a.ts",
    runAgentPrompt: async (prompt) => {
      if (prompt.includes("**Review Iteration**")) {
        const verdict = verdicts[Math.min(reviews, verdicts.length - 1)];
        reviews++;
        actions.push("review");
        return JSON.stringify(verdict);
      }
      actions.push("fix");
      return "applied";
    },
    assertOnExpectedBranch: () => {},
    commitChanges: () => {
      actions.push("commit");
    },
    amendCommit: () => {
      actions.push("commit");
    },
    pushChanges: () => {
      actions.push("push");
    },
    waitForPush: async () => {},
  };
  return { deps, actions };
}

describe("runAutoReviewLoop", () => {
  let outputDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(join(tmpdir(), "devintern-auto-review-loop-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  const run = (
    deps: AutoReviewLoopDeps,
    maxIterations: number,
    minPriority: ReviewPriority = "medium",
  ) =>
    runAutoReviewLoop(
      {
        repository: "local/repo",
        prNumber: 0,
        prBranch: "feature/x",
        baseBranch: "main",
        harness: { name: "claude", displayName: "Claude" } as AgentHarness,
        executablePath: "/bin/true",
        maxIterations,
        minPriority,
        workingDir: outputDir,
        outputDir,
        skipPush: true,
      },
      deps,
    );

  test("cap reached: N fix cycles, each followed by a review", async () => {
    const { deps, actions } = fakeDeps([unapproved]);
    const result = await run(deps, 2);

    expect(actions).toEqual(["review", "fix", "commit", "review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(2);
    expect(result.success).toBe(false);
    expect(result.unresolved).toEqual([blocking]);
    expect(result.finalFeedback).toEqual(unapproved);
    // The confirming review is recorded without claiming any fix for it.
    expect(result.history.map((h) => h.addressed.length)).toEqual([1, 1, 0]);
  });

  test("records each fix pass's summary and asks the fixer for one", async () => {
    const { deps } = fakeDeps([unapproved, approvedClean]);
    const prompts: string[] = [];
    const review = deps.runAgentPrompt;
    deps.runAgentPrompt = async (prompt, ...rest) => {
      prompts.push(prompt);
      if (prompt.includes("**Review Iteration**")) return review(prompt, ...rest);
      return [
        "progress noise",
        "<!-- devintern:summary:start -->",
        "## What changed",
        "Asserted the exact value.",
        "## Verification",
        "knip could not run; committed with --no-verify.",
        "<!-- devintern:summary:end -->",
      ].join("\n");
    };
    const result = await run(deps, 2);

    const fixPrompt = prompts.find((prompt) => !prompt.includes("**Review Iteration**"))!;
    expect(fixPrompt).toContain("<!-- devintern:summary:start -->");
    expect(fixPrompt).toContain("--no-verify");
    expect(result.history[0].fixSummary).toBe(
      "## What changed\nAsserted the exact value.\n## Verification\nknip could not run; committed with --no-verify.",
    );
    expect(result.history[1].fixSummary).toBeUndefined();
  });

  test("keeps only a bounded tail of a fix pass without a summary block", async () => {
    const { deps } = fakeDeps([unapproved, approvedClean]);
    const review = deps.runAgentPrompt;
    deps.runAgentPrompt = async (prompt, ...rest) =>
      prompt.includes("**Review Iteration**") ? review(prompt, ...rest) : "fixed it; e2e skipped";
    const result = await run(deps, 2);

    expect(result.history[0].fixSummary).toBeUndefined();
    expect(result.history[0].fixOutputTail).toBe("fixed it; e2e skipped");
  });

  test("a cap of one still runs the fixer, then reviews the fix", async () => {
    const { deps, actions } = fakeDeps([unapproved]);
    const result = await run(deps, 1);

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(1);
    expect(result.history).toHaveLength(2);
    expect(result.success).toBe(false);
    expect(result.unresolved).toHaveLength(1);
  });

  test("a cap of one succeeds when the fix resolves the findings", async () => {
    const { deps, actions } = fakeDeps([unapproved, approvedClean]);
    const result = await run(deps, 1);

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(1);
    expect(result.success).toBe(true);
  });

  test("approved early: stops on the first clean review", async () => {
    const { deps, actions } = fakeDeps([unapproved, approvedClean]);
    const result = await run(deps, 5);

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(1);
    expect(result.success).toBe(true);
    expect(result.unresolved).toEqual([]);
    expect(result.finalFeedback).toEqual(approvedClean);
  });

  test("approved with blocking items: the fix is reviewed before the loop ends", async () => {
    const { deps, actions } = fakeDeps([approvedWithItems, approvedClean]);
    const result = await run(deps, 3, "low");

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(1);
    expect(result.success).toBe(true);
    expect(result.finalFeedback).toEqual(approvedClean);
  });

  test("approved with blocking items at the cap is incomplete and reports them", async () => {
    const { deps, actions } = fakeDeps([approvedWithItems]);
    const result = await run(deps, 1, "low");

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.success).toBe(false);
    expect(result.unresolved).toEqual([lowItem]);
  });

  test("every iteration's verdict is saved for the run summary", async () => {
    const { deps } = fakeDeps([unapproved]);
    await run(deps, 1);
    const saved = JSON.parse(
      readFileSync(join(outputDir, "iteration-2", "feedback.json"), "utf8"),
    ) as ReviewFeedback;
    expect(saved.items).toHaveLength(1);
  });
});
