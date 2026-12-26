import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentHarness } from "@devintern/agent-harness";
import {
  generateFixPrompt,
  generateReviewPrompt,
  runAutoReviewLoop,
} from "../src/lib/review/auto-review-loop";
import type { AutoReviewLoopDeps } from "../src/lib/review/auto-review-loop";
import { SCRATCH_DIR_NOTE } from "../src/lib/prompts/scratch-dir";
import { MAX_LEDGER_CHARS, buildReviewLedger } from "../src/lib/review/review-ledger";
import type { ReviewRound } from "../src/lib/review/review-ledger";
import type { ReviewFeedback, ReviewFeedbackItem } from "../src/types/auto-review";

const fixed: ReviewFeedbackItem = {
  priority: "high",
  category: "bug",
  file: "src/queue.ts",
  line: "40",
  issue: "The retry loop never stops when `maxAttempts` is zero. It spins forever.",
  suggestion: "Treat zero as one attempt.",
};
const note: ReviewFeedbackItem = {
  priority: "low",
  category: "style",
  file: "src/queue.ts",
  issue: "Rename `tmp` to something descriptive.",
  suggestion: "Rename it.",
};
const round1: ReviewRound = {
  iteration: 1,
  feedback: { items: [note, fixed] },
  addressed: [fixed],
};

describe("auto-review ledger", () => {
  test("the fix prompt has the temp directory rule exactly once", () => {
    expect(generateFixPrompt([fixed], 1, { priorRounds: [] }).split(SCRATCH_DIR_NOTE)).toHaveLength(
      2,
    );
    expect(
      generateFixPrompt([note], 2, { priorRounds: [round1] }).split(SCRATCH_DIR_NOTE),
    ).toHaveLength(2);
  });

  test("iteration 1 has no ledger", () => {
    const review = generateReviewPrompt("owner/repo", 1, "+x", 1, { priorRounds: [] });
    const fix = generateFixPrompt([fixed], 1, { priorRounds: [] });

    expect(review).not.toContain("## Earlier Review Rounds");
    expect(fix).not.toContain("## Earlier Review Rounds");
    expect(review).not.toContain("{{");
  });

  test("iteration 2 review prompt lists earlier findings with their outcome", () => {
    const prompt = generateReviewPrompt("owner/repo", 1, "+x", 2, { priorRounds: [round1] });

    expect(prompt).toContain("## Earlier Review Rounds");
    expect(prompt).toContain(
      "- Round 1 [high] `src/queue.ts`: The retry loop never stops when `maxAttempts` is zero. (addressed by the fixer in round 1)",
    );
    expect(prompt).toContain(
      "- Round 1 [low] `src/queue.ts`: Rename `tmp` to something descriptive. (not addressed)",
    );
    expect(prompt).toContain("Do not re-raise a finding marked addressed");
    expect(prompt).toContain(
      "Do not raise the priority of a finding previously rated `low` or `info`",
    );
    expect(prompt).toContain(
      "<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: earlier auto-review findings -->",
    );
    // The ledger sits before the diff, outside the diff's untrusted block.
    expect(prompt.indexOf("## Earlier Review Rounds")).toBeLessThan(prompt.indexOf("## PR Diff"));
  });

  test("fix prompt carries the ledger and asks not to undo earlier fixes", () => {
    const prompt = generateFixPrompt([note], 2, { priorRounds: [round1] });

    expect(prompt).toContain("## Earlier Review Rounds");
    expect(prompt).toContain("(addressed by the fixer in round 1)");
    expect(prompt).toContain("Do not undo or weaken an earlier round's fix");
  });

  test("addressed findings sort before notes within a round", () => {
    const ledger = buildReviewLedger([round1]);
    expect(ledger.indexOf("[high]")).toBeLessThan(ledger.indexOf("[low]"));
  });

  test("the ledger is bounded in size", () => {
    const longIssue = "A".repeat(500);
    const rounds: ReviewRound[] = Array.from({ length: 5 }, (_, r) => {
      const items = Array.from({ length: 40 }, (_, i) => ({
        ...fixed,
        file: `src/file-${r}-${i}.ts`,
        issue: `${longIssue} ${i}`,
      }));
      return { iteration: r + 1, feedback: { items }, addressed: items.slice(0, 10) };
    });

    const ledger = buildReviewLedger(rounds);

    expect(ledger.length).toBeLessThanOrEqual(MAX_LEDGER_CHARS + 100);
    expect(ledger).toMatch(/… \d+ more earlier finding\(s\) omitted$/);
    for (const line of ledger.split("\n")) expect(line.length).toBeLessThan(250);
    // The oldest round is kept first; later rounds fall off once the budget is spent.
    expect(ledger.startsWith("- Round 1 ")).toBe(true);
  });

  test("no earlier findings yields no ledger", () => {
    expect(buildReviewLedger([{ iteration: 1, feedback: { items: [] }, addressed: [] }])).toBe("");
  });
});

describe("runAutoReviewLoop passes earlier rounds to the prompts", () => {
  let outputDir: string;
  beforeEach(() => {
    outputDir = mkdtempSync(join(tmpdir(), "devintern-auto-review-ledger-"));
  });
  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  test("the second review and fix see round 1's findings", async () => {
    const other: ReviewFeedbackItem = {
      ...fixed,
      file: "src/other.ts",
      issue: "Parser drops trailing fields.",
    };
    const verdicts: ReviewFeedback[] = [
      { summary: "one", approved: false, items: [fixed, note] },
      { summary: "two", approved: false, items: [other] },
      { summary: "ok", approved: true, items: [] },
    ];
    const reviews: string[] = [];
    const fixes: string[] = [];
    const deps: AutoReviewLoopDeps = {
      getPRDiff: () => "diff",
      runAgentPrompt: async (prompt) => {
        if (prompt.includes("**Review Iteration**")) {
          reviews.push(prompt);
          return JSON.stringify(verdicts[reviews.length - 1]);
        }
        fixes.push(prompt);
        return "applied";
      },
      assertOnExpectedBranch: () => {},
      commitChanges: () => {},
      amendCommit: () => {},
      pushChanges: () => {},
      waitForPush: async () => {},
      readHeadSha: () => undefined,
    };

    const result = await runAutoReviewLoop(
      {
        repository: "local/repo",
        prNumber: 0,
        prBranch: "feature/x",
        baseBranch: "main",
        harness: { name: "claude", displayName: "Claude" } as AgentHarness,
        executablePath: "/bin/true",
        maxIterations: 3,
        workingDir: outputDir,
        outputDir,
        skipPush: true,
      },
      deps,
    );

    expect(result.success).toBe(true);
    expect(reviews[0]).not.toContain("## Earlier Review Rounds");
    expect(fixes[0]).not.toContain("## Earlier Review Rounds");
    expect(reviews[1]).toContain("(addressed by the fixer in round 1)");
    expect(reviews[1]).toContain("Rename `tmp` to something descriptive. (not addressed)");
    expect(fixes[1]).toContain("(addressed by the fixer in round 1)");
    expect(reviews[2]).toContain("- Round 2 [high] `src/other.ts`: Parser drops trailing fields.");
  });
});
