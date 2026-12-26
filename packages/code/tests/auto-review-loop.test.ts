import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentHarness } from "@devintern/agent-harness";

import { runAutoReviewLoop } from "../src/lib/review/auto-review-loop";
import { autoReviewStage, formatOpenReviewFindings } from "../src/lib/review/auto-review-result";
import { MAX_DETAIL_LENGTH } from "../src/lib/state/run-recorder";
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
    readHeadSha: () => undefined,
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
    reportedBlocker?: { reason?: string },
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
        reportedBlocker,
      },
      deps,
    );

  describe("with a blocker the implementation reported", () => {
    const DONE = "Fixed.\n<!-- devintern:outcome status=done -->";

    /** One fix, then an approval; the fix moves HEAD unless told otherwise. */
    async function fixOnce(input: {
      output?: string;
      moveHead?: boolean;
      commitFails?: boolean;
      blocker?: { reason?: string };
    }) {
      const { deps } = fakeDeps([unapproved, approvedClean]);
      const prompts: string[] = [];
      let head = "before";
      const { runAgentPrompt } = deps;
      const result = await run(
        {
          ...deps,
          runAgentPrompt: async (prompt, ...rest) => {
            const output = await runAgentPrompt(prompt, ...rest);
            if (output !== "applied") return output;
            prompts.push(prompt);
            if (input.moveHead !== false) head = "after";
            return input.output ?? DONE;
          },
          commitChanges: () => {
            if (input.commitFails) throw new Error("hook failed");
          },
          readHeadSha: () => head,
        },
        2,
        "medium",
        input.blocker,
      );
      expect(result.stopReason).toBe("approved");
      return { prompt: prompts[0]!, fix: result.history[0]! };
    }

    const blocker = { reason: "the link check failed" };

    test("tells the fix pass the reason and records its committed report", async () => {
      const { prompt, fix } = await fixOnce({ blocker });
      expect(prompt).toContain("## Reported blocker");
      expect(prompt).toContain("the link check failed");
      expect(fix).toMatchObject({ fixOutcome: { status: "done" }, fixCommitted: true });
    });

    test("a report without a commit is recorded as uncommitted", async () => {
      expect((await fixOnce({ blocker, moveHead: false })).fix.fixCommitted).toBe(false);
      expect((await fixOnce({ blocker, commitFails: true })).fix.fixCommitted).toBe(false);
    });

    test("a missing or invalid marker records no outcome", async () => {
      for (const output of ["Fixed.", "<!-- devintern:outcome status=fixed -->"]) {
        expect((await fixOnce({ blocker, output })).fix).not.toHaveProperty("fixOutcome");
      }
    });

    test("without a blocker the prompt and history stay as they are", async () => {
      const { prompt, fix } = await fixOnce({});
      expect(prompt).not.toContain("Reported blocker");
      expect(prompt).not.toContain("devintern:outcome");
      expect(fix).not.toHaveProperty("fixOutcome");
    });
  });

  test("cap reached: N fix cycles, each followed by a review", async () => {
    const last = reviewWith(1, 20);
    const { deps, actions } = fakeDeps([reviewWith(3, 0), reviewWith(2, 10), last]);
    const result = await run(deps, 2);

    expect(actions).toEqual(["review", "fix", "commit", "review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(2);
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("cap");
    expect(result.unresolved).toEqual(last.items);
    expect(result.finalFeedback).toEqual(last);
    // The confirming review is recorded without claiming any fix for it.
    expect(result.history.map((h) => h.addressed.length)).toEqual([3, 2, 0]);
  });

  test("labels each review and fix transcript with its round", async () => {
    const { deps } = fakeDeps([reviewWith(2, 0), reviewWith(1, 10), approvedClean]);
    const labels: Array<string | undefined> = [];
    const runAgent = deps.runAgentPrompt;
    deps.runAgentPrompt = async (prompt, cwd, harness, path, options) => {
      labels.push(options?.label);
      return runAgent(prompt, cwd, harness, path, options);
    };
    await run(deps, 3);

    expect(labels).toEqual([
      "review #1",
      "review fix #1",
      "review #2",
      "review fix #2",
      "review #3",
    ]);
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
    expect(result.stopReason).toBe("cap");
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
    expect(result.stopReason).toBe("approved");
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
    expect(result.stopReason).toBe("cap");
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

  test("flat blocking counts stop after the second non-decreasing review", async () => {
    // Review 3 re-raises one finding fixed after review 1, next to a new one.
    const third: ReviewFeedback = {
      summary: "2 blocking finding(s).",
      approved: false,
      items: [distinct(0), distinct(21)],
    };
    const { deps, actions } = fakeDeps([reviewWith(2, 0), reviewWith(2, 10), third]);
    const result = await run(deps, 5);

    // Review 2 matches review 1 once; review 3 makes it two in a row, so the
    // loop stops without fixing review 3's findings.
    expect(actions).toEqual(["review", "fix", "commit", "review", "fix", "commit", "review"]);
    expect(result.iterations).toBe(2);
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("non_convergent");
    expect(result.nonConvergence).toBe("flat_blocking_count");
    expect(result.unresolved).toEqual(third.items);
    expect(result.history.map((h) => h.addressed.length)).toEqual([2, 2, 0]);
    expect(formatOpenReviewFindings(result)).toBe(
      [
        "Auto-review stopped early after 3 review(s) and 2 fix cycle(s) because the reviews were not converging (blocking count stopped decreasing).",
        "",
        "- **medium** `src/file-0.ts:1`: Handler number0 drops its error.",
        "- **medium** `src/file-21.ts:1`: Handler number21 drops its error.",
      ].join("\n"),
    );
  });

  test("flat counts of new findings keep fixing until the cap", async () => {
    // One new blocking finding per review, each fixed: the count is flat but
    // the fixer resolves everything it is given.
    const { deps, actions } = fakeDeps([
      reviewWith(1, 0),
      reviewWith(1, 10),
      reviewWith(1, 20),
      reviewWith(1, 30),
    ]);
    const result = await run(deps, 3);

    expect(actions.filter((action) => action === "review")).toHaveLength(4);
    expect(actions.filter((action) => action === "fix")).toHaveLength(3);
    expect(result.stopReason).toBe("cap");
    expect(result.nonConvergence).toBeUndefined();
  });

  test("a decreasing count keeps going and reaches approval", async () => {
    const { deps } = fakeDeps([
      reviewWith(4, 0),
      reviewWith(3, 10),
      reviewWith(1, 20),
      approvedClean,
    ]);
    const result = await run(deps, 5);

    expect(result.iterations).toBe(3);
    expect(result.success).toBe(true);
    expect(result.stopReason).toBe("approved");
    expect(result.nonConvergence).toBeUndefined();
    expect(formatOpenReviewFindings(result)).toBeUndefined();
  });

  test("a decreasing count runs to the cap", async () => {
    const { deps } = fakeDeps([reviewWith(4, 0), reviewWith(3, 10), reviewWith(2, 20)]);
    const result = await run(deps, 2);

    expect(result.iterations).toBe(2);
    expect(result.stopReason).toBe("cap");
  });

  test("flat counts that reach the cap on the same review report cap", async () => {
    const { deps, actions } = fakeDeps([reviewWith(2, 0), reviewWith(2, 10), reviewWith(2, 20)]);
    const result = await run(deps, 2);

    // Review 3 both confirms the last allowed fix and is the second flat one; the cap wins.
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

  test("records the final review when a branch mismatch stops the loop", async () => {
    // The review that found the next round's findings still ran; drifting off
    // the branch stops the fixes, not the review. The history entry keeps its
    // SHA so the recorded stage names the commit that review examined instead
    // of falling back to the previous round's pre-fix commit.
    const { deps } = fakeDeps([reviewWith(1, 0), reviewWith(1, 10)]);
    const shas = ["a".repeat(40), "b".repeat(40)];
    let round = 0;
    deps.readHeadSha = () => shas[Math.min(round, shas.length - 1)];
    const agent = deps.runAgentPrompt;
    deps.runAgentPrompt = async (prompt, ...rest) => {
      if (!prompt.includes("**Review Iteration**")) round++;
      return agent(prompt, ...rest);
    };
    let branchChecks = 0;
    deps.assertOnExpectedBranch = () => {
      branchChecks++;
      if (branchChecks === 2) {
        throw new Error("Worktree HEAD is on 'tracking-test' but expected 'feature/x'.");
      }
    };

    const result = await run(deps, 2);

    expect(result.stopReason).toBe("branch_mismatch");
    expect(result.commitSha).toBe(shas[1]);
    expect(result.history.map((entry) => entry.commitSha)).toEqual(shas);
    // The stopped round claimed no fix: its fixes were never committed.
    expect(result.history.at(-1)?.addressed).toEqual([]);
    expect(autoReviewStage(result).detail).toMatchObject({
      commitSha: shas[1],
      rounds: [
        { iteration: 1, commitSha: shas[0] },
        { iteration: 2, commitSha: shas[1] },
      ],
    });
  });

  test("nothing blocking without approval is reported as no_blocking", async () => {
    const lowOnly: ReviewFeedback = { summary: "Minor notes.", approved: false, items: [lowItem] };
    const { deps } = fakeDeps([lowOnly]);
    const result = await run(deps, 3);

    expect(result.success).toBe(true);
    expect(result.stopReason).toBe("no_blocking");
  });

  test("records the commit each review round examined", async () => {
    const { deps } = fakeDeps([unapproved, approvedClean]);
    const shas = ["a".repeat(40), "b".repeat(40)];
    let round = 0;
    deps.readHeadSha = () => shas[Math.min(round, shas.length - 1)];
    const agent = deps.runAgentPrompt;
    deps.runAgentPrompt = async (prompt, ...rest) => {
      // A fix pass moves HEAD; the next review examines the new commit.
      if (!prompt.includes("**Review Iteration**")) round++;
      return agent(prompt, ...rest);
    };

    const result = await run(deps, 1);

    expect(result.history.map((entry) => entry.commitSha)).toEqual(shas);
    expect(result.commitSha).toBe(shas[1]);
    expect(autoReviewStage(result).detail).toMatchObject({
      commitSha: shas[1],
      rounds: [
        { iteration: 1, commitSha: shas[0] },
        { iteration: 2, commitSha: shas[1] },
      ],
    });
  });

  test("records each review round's verdict, findings, and fix report", async () => {
    const { deps } = fakeDeps([unapproved, approvedWithItems]);
    const result = await run(deps, 2, "medium");
    const detail = autoReviewStage(result).detail;

    expect(detail.rounds).toEqual([
      {
        iteration: 1,
        approved: false,
        summary: "One blocking finding remains.",
        blocking: 1,
        total: 1,
        items: [
          {
            priority: "medium",
            category: "code-quality",
            file: "src/a.ts",
            line: "1",
            issue: "The exported value is never asserted.",
          },
        ],
        fixed: 1,
        fixSummary: "applied",
      },
      {
        iteration: 2,
        approved: true,
        summary: "Approve; one small note.",
        blocking: 0,
        total: 1,
        items: [
          {
            priority: "low",
            category: "code-quality",
            file: "src/a.ts",
            line: "1",
            issue: "Rename the helper.",
          },
        ],
      },
    ]);
  });

  test("drops round findings oldest first to keep the stage detail parseable", async () => {
    const huge = (n: number): ReviewFeedback => ({
      summary: `Round ${n}.`,
      approved: false,
      items: Array.from({ length: 25 }, (_, i) => ({
        ...distinct(n * 100 + i),
        issue: `${"x".repeat(300)} ${n}-${i}`,
      })),
    });
    const { deps } = fakeDeps([huge(1), huge(2), huge(3), huge(4)]);
    // Repeated-finding detection must not stop the loop early here.
    const result = await run(deps, 3, "medium");
    const detail = autoReviewStage(result).detail;

    expect(JSON.stringify(detail).length).toBeLessThan(MAX_DETAIL_LENGTH);
    expect(detail.rounds?.[0]?.items).toBeUndefined();
    expect(detail.rounds?.at(-1)?.items?.length).toBe(25);
    expect(detail.rounds?.map((round) => round.total)).toEqual(detail.rounds?.map(() => 25));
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

  test("same file plus a shared identifier and some shared wording is a repeat, whatever the line or priority", () => {
    const a = {
      ...finding("docs/code/pr-follow-up.md", "The `--watch` flag is undocumented."),
      line: "24",
    };
    const b = {
      ...finding("./docs/code/pr-follow-up.md", "Describe what the --watch flag does by default."),
      priority: "low" as const,
      line: "30",
    };
    expect(isSameFinding(a, b)).toBe(true);
  });

  test("two different bugs in the same function are not repeats", () => {
    const old = finding(
      "src/lib/review/auto-review-loop.ts",
      "`runAutoReviewLoop` never sets stopReason when the reviewer returns invalid JSON.",
    );
    const fresh = finding(
      "src/lib/review/auto-review-loop.ts",
      "`runAutoReviewLoop` pushes before waitForPush so a force push can race the reviewer.",
    );
    expect(isSameFinding(old, fresh)).toBe(false);
    expect(detectNonConvergence([3, 1], [fresh], [old])).toBeNull();
    // Two shared identifiers are enough on their own.
    expect(
      isSameFinding(
        finding("src/a.ts", "`runAutoReviewLoop` ignores `stopReason` on retry."),
        finding("src/a.ts", "stopReason is dropped by runAutoReviewLoop."),
      ),
    ).toBe(true);
  });

  test("same file with mostly the same wording is a repeat", () => {
    expect(
      isSameFinding(
        finding("src/a.ts", "The exported value is never asserted."),
        finding("src/a.ts", "Exported value never asserted in tests."),
      ),
    ).toBe(true);
  });

  test("formulaic findings that ask for different things are not repeats", () => {
    const timeout = finding("src/a.ts", "Missing test for the timeout branch.");
    const retry = finding("src/a.ts", "Missing test for the retry branch.");
    expect(isSameFinding(timeout, retry)).toBe(false);
    // The fixer added the timeout test; the reviewer now asks for the retry test.
    expect(detectNonConvergence([1, 1], [retry], [timeout])).toBeNull();
    expect(
      isSameFinding(
        finding("src/a.ts", "Missing error handling for the timeout in the parser."),
        finding("src/a.ts", "Missing error handling for the retry in the parser."),
      ),
    ).toBe(false);
    // One shared substantive word ("timeout") is not enough on its own; the
    // loop errs toward running to the cap rather than stopping on a guess.
    expect(
      isSameFinding(
        timeout,
        finding("src/a.ts", "Still no test covering the timeout branch of the request parser."),
      ),
    ).toBe(false);
    // The same request raised again with two or more shared words still matches.
    expect(
      isSameFinding(
        finding("src/a.ts", "Missing test for the request timeout fallback."),
        finding("src/a.ts", "No test covers the request timeout fallback yet."),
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
        finding("src/a.ts", "a.ts: parseConfig swallows the cause."),
      ),
    ).toBe(true);
  });

  test("flat counts need two consecutive non-decreasing reviews and a repeat", () => {
    const old = finding("src/a.ts", "The `parseConfig` helper swallows errors.");
    const again = finding("src/a.ts", "`parseConfig` still swallows errors.");
    const fresh = finding("src/c.ts", "Missing test for the timeout branch.");
    const other = finding("src/d.ts", "Retry count is off by one.");
    const current = [again, fresh, other];
    expect(detectNonConvergence([3, 3], current, [old])).toBeNull();
    expect(detectNonConvergence([4, 3, 3], current, [old])).toBeNull();
    expect(detectNonConvergence([3, 3, 3], current, [old])).toBe("flat_blocking_count");
    expect(detectNonConvergence([1, 2, 3], current, [old])).toBe("flat_blocking_count");
    expect(detectNonConvergence([3, 3, 2], current.slice(0, 2), [old])).toBeNull();
    // A flat count of brand-new findings is not stuck.
    expect(detectNonConvergence([1, 1, 1], [fresh], [old])).toBeNull();
    expect(detectNonConvergence([2, 2, 2], [], [])).toBeNull();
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

describe("autoReviewStage with a thrown value", () => {
  test("a non-Error throw is recorded as a failed stage instead of throwing", () => {
    expect(autoReviewStage("boom", 1)).toEqual({
      status: "failed",
      summary: "loop errored: boom",
      detail: { stopReason: "error" },
      startedAt: 1,
    });
    expect(autoReviewStage({ code: 1 }).summary).toBe("loop errored: [object Object]");
    expect(autoReviewStage(undefined).status).toBe("failed");
  });

  test("an Error keeps its message", () => {
    expect(autoReviewStage(new Error("spawn failed")).summary).toBe("loop errored: spawn failed");
  });
});
