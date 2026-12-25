import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SplitComparisonSection } from "@/components/SplitComparison";
import type { SizedPrOutcomes, SplitComparisons, SplitModelOutcomes } from "@/lib/api-stats";

const noPrs: SizedPrOutcomes = {
  prs: 0,
  merged: 0,
  closed: 0,
  open: 0,
  unknownOutcome: 0,
  ciFixPrs: 0,
  feedbackPrs: 0,
  verify: { prs: 0, rounds: 0 },
  timeToMerge: { prs: 0, medianMs: null },
  bySize: [],
};

const opusPrs = { ...noPrs, prs: 40, merged: 37, closed: 3, ciFixPrs: 10 };

const opus: SplitModelOutcomes = {
  harness: "claude-code",
  model: "opus",
  tasks: 50,
  running: 2,
  withoutPr: 8,
  withPr: 40,
  switched: { tasks: 3, known: 49 },
  verify: { tasks: 48, firstApproved: 41, rounds: 60 },
  implementation: { tasks: 47, medianMs: 1_080_000 },
  prs: { ...opusPrs, bySize: [{ size: "up-to-150", ...opusPrs }] },
  tokensPerMergedPr: [
    {
      harness: "claude-code",
      mergedPrs: 37,
      prsWithTokens: 30,
      average: { inputTokens: 1_200, outputTokens: 3_400, cachedInputTokens: 21_000 },
    },
  ],
};
/** Offered by the split, but without a task yet. */
const sonnet: SplitModelOutcomes = {
  ...opus,
  model: "sonnet",
  tasks: 0,
  running: 0,
  withoutPr: 0,
  withPr: 0,
  switched: { tasks: 0, known: 0 },
  verify: { tasks: 0, firstApproved: 0, rounds: 0 },
  implementation: { tasks: 0, medianMs: null },
  prs: noPrs,
  tokensPerMergedPr: [],
};

function render(comparisons: SplitComparisons | undefined): string {
  return renderToStaticMarkup(createElement(SplitComparisonSection, { comparisons }));
}

test("shows counts beside every rate, and nothing as a number that is unknown", () => {
  const html = render({
    minFinishedTasks: 30,
    rules: [
      {
        rule: "trial",
        weights: [{ opus: 50, sonnet: 50 }],
        tooFewTasks: true,
        models: [opus, sonnet],
      },
    ],
  });
  for (const text of ["trial", "50 tasks", "of 49", "85%", "41 of 48", "47 tasks", "10 of 40"]) {
    expect(html).toContain(text);
  }
  expect(html).toContain("Weights: opus 50, sonnet 50.");
  expect(html).toContain("fewer than 30 finished tasks");
  expect(html).toContain("from 30 of 37 PRs");
  // Cache writes were not reported.
  expect(html).toContain("unknown");
  expect(html).not.toContain("NaN");
  // By name: the order ranks nothing.
  expect(html.indexOf(">opus<")).toBeLessThan(html.indexOf(">sonnet<"));
});

test("says when the weights changed, and drops the note with enough tasks", () => {
  const html = render({
    minFinishedTasks: 30,
    rules: [
      {
        rule: "trial",
        weights: [
          { opus: 50, sonnet: 50 },
          { opus: 20, sonnet: 80 },
        ],
        tooFewTasks: false,
        models: [opus],
      },
    ],
  });
  expect(html).toContain("weights changed between these tasks: opus 50, sonnet 50; then opus 20");
  expect(html).not.toContain("Too little data");
});

test("renders nothing without splits", () => {
  expect(render(undefined)).toBe("");
  expect(render({ minFinishedTasks: 30, rules: [] })).toBe("");
});
