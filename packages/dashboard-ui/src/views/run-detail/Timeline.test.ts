import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { RunRecord, RunStageRecord } from "@/lib/api";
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
