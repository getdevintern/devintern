import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentHarness } from "@devintern/agent-harness";

import { formatOpenReviewFindings, runAutoReviewLoop } from "../src/lib/review/auto-review-loop";
import {
  detectNonConvergence,
  extractIdentifiers,
  isSameFinding,
} from "../src/lib/review/convergence";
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

/** A distinct blocking finding per call, so the repeat check never fires. */
const distinct = (n: number): ReviewFeedbackItem => ({
  ...blocking,
  file: `src/file-${n}.ts`,
  issue: `Handler number${n} drops its error.`,
});
/** A review with `count` distinct blocking findings, numbered from `start`. */
const reviewWith = (count: number, start: number): ReviewFeedback => ({
  summary: `${count} blocking finding(s).`,
  approved: false,
  items: Array.from({ length: count }, (_, i) => distinct(start + i)),
});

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

  test("cap reached: the last action is a review, never an unreviewed fix", async () => {
    const last = reviewWith(1, 20);
    const { deps, actions } = fakeDeps([reviewWith(3, 0), reviewWith(2, 10), last]);
    const result = await run(deps, 3);

    expect(actions).toEqual(["review", "fix", "commit", "review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(3);
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("cap");
    expect(result.unresolved).toEqual(last.items);
    expect(result.finalFeedback).toEqual(last);
    // The final review is recorded without claiming any fix for it.
    expect(result.history.map((h) => h.addressed.length)).toEqual([3, 2, 0]);
  });

  test("a cap of one reviews once and does not run the fixer", async () => {
    const { deps, actions } = fakeDeps([unapproved]);
    const result = await run(deps, 1);

    expect(actions).toEqual(["review"]);
    expect(result.iterations).toBe(1);
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("cap");
    expect(result.unresolved).toHaveLength(1);
  });

  test("approved early: stops on the first clean review", async () => {
    const { deps, actions } = fakeDeps([unapproved, approvedClean]);
    const result = await run(deps, 5);

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(2);
    expect(result.success).toBe(true);
    expect(result.stopReason).toBe("approved");
    expect(result.unresolved).toEqual([]);
    expect(result.finalFeedback).toEqual(approvedClean);
  });

  test("approved with blocking items: the fix is reviewed before the loop ends", async () => {
    const { deps, actions } = fakeDeps([approvedWithItems, approvedClean]);
    const result = await run(deps, 3, "low");

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(2);
    expect(result.success).toBe(true);
    expect(result.finalFeedback).toEqual(approvedClean);
  });

  test("approved with blocking items at the cap is incomplete and reports them", async () => {
    const { deps, actions } = fakeDeps([approvedWithItems]);
    const result = await run(deps, 2, "low");

    expect(actions).toEqual(["review", "fix", "commit", "review"]);
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("cap");
    expect(result.unresolved).toEqual([lowItem]);
  });

  test("every iteration's verdict is saved for the run summary", async () => {
    const { deps } = fakeDeps([unapproved]);
    await run(deps, 2);
    const saved = JSON.parse(
      readFileSync(join(outputDir, "iteration-2", "feedback.json"), "utf8"),
    ) as ReviewFeedback;
    expect(saved.items).toHaveLength(1);
  });

  test("flat blocking counts stop after the second non-decreasing review", async () => {
    const { deps, actions } = fakeDeps([reviewWith(2, 0), reviewWith(2, 10), reviewWith(2, 20)]);
    const result = await run(deps, 5);

    // Review 2 matches review 1 once; review 3 makes it two in a row, so the
    // loop stops without fixing review 3's findings.
    expect(actions).toEqual(["review", "fix", "commit", "review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(3);
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("non_convergent");
    expect(result.nonConvergence).toBe("flat_blocking_count");
    expect(result.unresolved).toEqual(reviewWith(2, 20).items);
    expect(result.history.map((h) => h.addressed.length)).toEqual([2, 2, 0]);
    expect(formatOpenReviewFindings(result)).toBe(
      [
        "Auto-review stopped early after 3 review(s) because the reviews were not converging (blocking count stopped decreasing).",
        "",
        "- **medium** `src/file-20.ts:1`: Handler number20 drops its error.",
        "- **medium** `src/file-21.ts:1`: Handler number21 drops its error.",
      ].join("\n"),
    );
  });

  test("a decreasing count keeps going and reaches approval", async () => {
    const { deps } = fakeDeps([
      reviewWith(4, 0),
      reviewWith(3, 10),
      reviewWith(1, 20),
      approvedClean,
    ]);
    const result = await run(deps, 5);

    expect(result.iterations).toBe(4);
    expect(result.success).toBe(true);
    expect(result.stopReason).toBe("approved");
    expect(result.nonConvergence).toBeUndefined();
    expect(formatOpenReviewFindings(result)).toBeUndefined();
  });

  test("a decreasing count runs to the cap", async () => {
    const { deps } = fakeDeps([reviewWith(4, 0), reviewWith(3, 10), reviewWith(2, 20)]);
    const result = await run(deps, 3);

    expect(result.iterations).toBe(3);
    expect(result.stopReason).toBe("cap");
  });

  test("flat counts that reach the cap on the same review report cap", async () => {
    const { deps, actions } = fakeDeps([reviewWith(2, 0), reviewWith(2, 10), reviewWith(2, 20)]);
    const result = await run(deps, 3);

    // Review 3 is both the last allowed review and the second flat one; the cap wins.
    expect(actions).toEqual(["review", "fix", "commit", "review", "fix", "commit", "review"]);
    expect(result.stopReason).toBe("cap");
    expect(result.nonConvergence).toBeUndefined();
  });

  test("a review that mostly repeats addressed findings stops early", async () => {
    const reraised: ReviewFeedbackItem = {
      ...blocking,
      priority: "high",
      line: "9",
      issue: "Still: the exported value is never asserted.",
    };
    const second: ReviewFeedback = { summary: "Same again.", approved: false, items: [reraised] };
    const { deps, actions } = fakeDeps([reviewWith(3, 0), unapproved, second]);
    const result = await run(deps, 5);

    // Review 2's finding is new; review 3 re-raises it after it was fixed.
    expect(actions).toEqual(["review", "fix", "commit", "review", "fix", "commit", "review"]);
    expect(result.stopReason).toBe("non_convergent");
    expect(result.nonConvergence).toBe("repeated_findings");
    expect(result.unresolved).toEqual([reraised]);
  });

  test("nothing blocking without approval is reported as no_blocking", async () => {
    const lowOnly: ReviewFeedback = { summary: "Minor notes.", approved: false, items: [lowItem] };
    const { deps } = fakeDeps([lowOnly]);
    const result = await run(deps, 3);

    expect(result.success).toBe(true);
    expect(result.stopReason).toBe("no_blocking");
  });
});

describe("convergence checks", () => {
  const finding = (file: string | undefined, issue: string): ReviewFeedbackItem => ({
    ...blocking,
    file,
    issue,
  });

  test("extractIdentifiers picks up code-like names", () => {
    const ids = extractIdentifiers(
      "`filterByPriority` ignores min_priority when runAgentPrompt.retry or --auto-review is set in AutoReviewLoop",
    );
    for (const id of [
      "filterbypriority",
      "min_priority",
      "runagentprompt.retry",
      "--auto-review",
      "autoreviewloop",
    ]) {
      expect(ids.has(id)).toBe(true);
    }
  });

  test("same file plus a shared identifier is a repeat, whatever the line or priority", () => {
    const a = {
      ...finding("docs/code/pr-follow-up.md", "The `--watch` flag is undocumented."),
      line: "24",
    };
    const b = {
      ...finding("./docs/code/pr-follow-up.md", "Describe what --watch does by default."),
      priority: "low" as const,
      line: "30",
    };
    expect(isSameFinding(a, b)).toBe(true);
  });

  test("same file with mostly the same wording is a repeat", () => {
    expect(
      isSameFinding(
        finding("src/a.ts", "The exported value is never asserted."),
        finding("src/a.ts", "Exported value never asserted in tests."),
      ),
    ).toBe(true);
  });

  test("different files, unrelated issues, or no file are not repeats", () => {
    const a = finding("src/a.ts", "The `parseConfig` helper swallows errors.");
    expect(isSameFinding(a, finding("src/b.ts", "The `parseConfig` helper swallows errors."))).toBe(
      false,
    );
    expect(isSameFinding(a, finding("src/a.ts", "Missing test for the timeout branch."))).toBe(
      false,
    );
    expect(isSameFinding(finding(undefined, "x"), finding(undefined, "x"))).toBe(false);
  });

  test("abbreviations and the finding's own file name are not shared identifiers", () => {
    expect(
      extractIdentifiers("Missing null check, e.g. when input is empty, i.e. always."),
    ).toEqual(new Set());
    const pairs: Array<[string, string]> = [
      ["Missing null check, e.g. when input is empty.", "Timeout not handled, e.g. slow network."],
      ["`src/a.ts` swallows the parse error.", "`src/a.ts` has no tests for retries."],
      ["The handler in a.ts swallows errors.", "Tests in a.ts miss the retry path."],
      ["`a.ts:12` swallows the parse error.", "a.ts lacks coverage for retries."],
    ];
    for (const [first, second] of pairs) {
      expect(isSameFinding(finding("src/a.ts", first), finding("src/a.ts", second))).toBe(false);
    }
    // A real shared identifier next to the file name still matches.
    expect(
      isSameFinding(
        finding("src/a.ts", "In a.ts, `parseConfig` swallows errors."),
        finding("src/a.ts", "a.ts: parseConfig drops the cause."),
      ),
    ).toBe(true);
  });

  test("flat counts need two consecutive non-decreasing reviews", () => {
    expect(detectNonConvergence([2, 2], [], [])).toBeNull();
    expect(detectNonConvergence([3, 2, 2], [], [])).toBeNull();
    expect(detectNonConvergence([2, 2, 2], [], [])).toBe("flat_blocking_count");
    expect(detectNonConvergence([1, 2, 3], [], [])).toBe("flat_blocking_count");
    expect(detectNonConvergence([3, 3, 2], [], [])).toBeNull();
  });

  test("repeats must be more than half of the current blocking findings", () => {
    const old = finding("src/a.ts", "The `parseConfig` helper swallows errors.");
    const again = finding("src/a.ts", "`parseConfig` still swallows errors.");
    const fresh = finding("src/c.ts", "Missing test for the timeout branch.");
    expect(detectNonConvergence([2, 2], [again, fresh], [old])).toBeNull();
    expect(detectNonConvergence([3, 2], [again, again, fresh], [old])).toBe("repeated_findings");
    expect(detectNonConvergence([1], [again], [])).toBeNull();
  });
});
