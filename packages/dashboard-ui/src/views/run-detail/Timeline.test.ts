import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { RunRecord, RunStageRecord } from "@/lib/api";
import { roundsFromStageDetail } from "@/lib/self-review-rounds";
import { orderStages, stageRounds } from "./helpers";
import { RoundBody } from "./SelfReviewRounds";
import { Timeline, visibleStages } from "./Timeline";

function stage(overrides: Partial<RunStageRecord>): RunStageRecord {
  return {
    id: 1,
    runId: 1,
    stage: "outcome",
    status: "succeeded",
    createdAt: 0,
    ...overrides,
  };
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 1,
    origin: "task",
    status: "succeeded",
    startedAt: 0,
    ...overrides,
  };
}

test("hides a succeeded outcome stage that has nothing to say", () => {
  const implementation = stage({ id: 1, stage: "implementation", summary: "implemented" });
  const outcome = stage({ id: 2 });
  expect(visibleStages([implementation, outcome])).toEqual([implementation]);
});

test("keeps outcome stages that carry a summary or a non-success status", () => {
  const withSummary = stage({ id: 2, summary: "merged" });
  const failed = stage({ id: 3, status: "failed" });
  expect(visibleStages([withSummary, failed])).toEqual([withSummary, failed]);
});

test("keeps an empty outcome when it is the only stage", () => {
  const only = stage({ id: 1 });
  expect(visibleStages([only])).toEqual([only]);
});

const VERIFIED = "393ffda60123456789abcdef0123456789abcdef";
const HEAD = "06f893b611111111111111111111111111111111";

function driftStages(): RunStageRecord[] {
  return [
    stage({
      id: 2,
      stage: "verify",
      detail: JSON.stringify({ approved: true, summary: "Tests pass.", commitSha: VERIFIED }),
    }),
    stage({
      id: 3,
      stage: "auto_review",
      detail: JSON.stringify({
        iterations: 2,
        success: true,
        commitSha: HEAD,
        rounds: [
          { iteration: 1, commitSha: VERIFIED },
          { iteration: 3, commitSha: HEAD },
        ],
        finalFeedback: { summary: "Approved.", items: [] },
      }),
    }),
    stage({
      id: 4,
      stage: "delivery",
      detail: JSON.stringify({ commitSha: HEAD, commitsAfterVerify: 2 }),
    }),
  ];
}

function render(stages: RunStageRecord[], r: RunRecord = run()): string {
  return renderToStaticMarkup(createElement(Timeline, { run: r, stages }));
}

test("shows the short commit SHA on verification, self-review, and delivery stages", () => {
  const html = render(driftStages());
  expect(html).toContain(">393ffda6</code>");
  expect(html).toContain(">06f893b6</code>");
  expect(html).toContain(
    "Verified at 393ffda6; 2 commits added after verification (reviewed by self-review round 3)",
  );
});

test("renders old stage records without a SHA exactly as before", () => {
  const html = render([
    stage({ id: 2, stage: "verify", detail: JSON.stringify({ approved: true }) }),
  ]);
  expect(html).not.toContain("Verified at");
  expect(html).not.toContain("<code");
});

test("does not show the note when verification matched the delivered head", () => {
  const stages = driftStages();
  stages[0] = stage({
    id: 2,
    stage: "verify",
    detail: JSON.stringify({ approved: true, summary: "Tests pass.", commitSha: HEAD }),
  });
  const html = render(stages);
  expect(html).not.toContain("Verified at");
});

test("orders stages by when their work began, not when the record was written", () => {
  // The implementation record is replaced at the end of the run but started first.
  const stages = [
    stage({ id: 1, stage: "feasibility", createdAt: 100, startedAt: 50 }),
    stage({ id: 3, stage: "verify", createdAt: 400, startedAt: 300 }),
    stage({ id: 4, stage: "auto_review", createdAt: 600, startedAt: 450 }),
    stage({ id: 5, stage: "implementation", createdAt: 700, startedAt: 120 }),
    stage({ id: 6, stage: "outcome", summary: "done", createdAt: 800 }),
  ];
  expect(visibleStages(stages).map((s) => s.stage)).toEqual([
    "feasibility",
    "implementation",
    "verify",
    "auto_review",
    "outcome",
  ]);
});

test("old records without a start fall back to creation time less the reported duration", () => {
  const stages = [
    stage({ id: 1, stage: "feasibility", createdAt: 100 }),
    stage({ id: 2, stage: "verify", createdAt: 400 }),
    // Replaced at the end; its duration spans the run.
    stage({
      id: 3,
      stage: "implementation",
      createdAt: 900,
      detail: JSON.stringify({ harness: "Claude", durationMs: 750 }),
    }),
    stage({ id: 4, stage: "outcome", summary: "done", createdAt: 950 }),
  ];
  expect(visibleStages(stages).map((s) => s.stage)).toEqual([
    "feasibility",
    "implementation",
    "verify",
    "outcome",
  ]);
  // Same start: record order wins.
  const tie = [stage({ id: 7, stage: "verify" }), stage({ id: 8, stage: "delivery" })];
  expect(orderStages(tie).map((s) => s.id)).toEqual([7, 8]);
});

test("numbers repeated stages as rounds and leaves single stages unnumbered", () => {
  const html = render([
    stage({ id: 1, stage: "implementation", createdAt: 1, summary: "implemented" }),
    stage({ id: 2, stage: "verify", status: "failed", createdAt: 2, summary: "blocking" }),
    stage({ id: 3, stage: "verify", createdAt: 3, summary: "passes" }),
  ]);
  expect(html).toContain("Verification<span");
  expect(html).toContain(" · round 1");
  expect(html).toContain(" · round 2");
  expect(html).not.toMatch(/Implementation<span[^>]*> · round/);
  expect(stageRounds([stage({ id: 1, stage: "verify" })]).size).toBe(0);
});

function selfReview(): RunStageRecord {
  return stage({
    id: 9,
    stage: "auto_review",
    status: "failed",
    summary: "2 fix cycle(s), incomplete, 1 unresolved",
    detail: JSON.stringify({
      iterations: 2,
      success: false,
      stopReason: "cap",
      rounds: [
        {
          iteration: 1,
          approved: false,
          summary: "Two problems.",
          blocking: 2,
          total: 3,
          items: [{ priority: "high", category: "bug", issue: "Null deref in parser." }],
          fixed: 2,
          fixSummary: "Guarded the parser.",
        },
        {
          iteration: 2,
          approved: false,
          summary: "One left.",
          blocking: 1,
          total: 2,
          items: [
            { priority: "medium", category: "testing", issue: "No test for empty input." },
            { priority: "low", category: "style", issue: "Long function." },
          ],
        },
      ],
      finalFeedback: { summary: "One left.", items: [] },
      unresolved: [],
    }),
  });
}

test("self-review shows each round collapsed with its counts", () => {
  // Failed stages open by default, so the rounds list renders.
  const html = render([selfReview()]);
  expect(html).toContain("Round 1");
  expect(html).toContain("2 blocking · 3 findings · 2 sent to fix");
  expect(html).toContain("1 blocking · 2 findings · left open");
  expect(html).toContain('aria-expanded="false"');
  // Collapsed: findings are not rendered until a round is opened.
  expect(html).not.toContain("Null deref in parser.");
});

test("an opened round shows findings and the fix pass; the final round marks findings left open", () => {
  const rounds = roundsFromStageDetail(selfReview().detail)!;
  const first = renderToStaticMarkup(createElement(RoundBody, { round: rounds[0]! }));
  expect(first).toContain("Null deref in parser.");
  expect(first).toContain("showing 1 of 3");
  expect(first).toContain("Fix pass");
  expect(first).toContain("Guarded the parser.");
  expect(first).not.toContain("left open");

  const last = renderToStaticMarkup(createElement(RoundBody, { round: rounds[1]! }));
  expect(last.match(/left open/g)).toHaveLength(2);
  expect(last).not.toContain("Fix pass");
});

test("old self-review records render their final feedback without rounds", () => {
  const html = render([
    stage({
      id: 9,
      stage: "auto_review",
      status: "failed",
      detail: JSON.stringify({
        iterations: 3,
        success: false,
        finalFeedback: {
          summary: "Still open.",
          items: [{ priority: "high", category: "bug", issue: "Race in cache." }],
        },
      }),
    }),
  ]);
  expect(html).toContain("Race in cache.");
  expect(html).not.toContain("Rounds");
});
