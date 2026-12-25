import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { openedWeeks, PrOutcomesSection, rowsForSize } from "@/components/PrOutcomes";
import type { PrOutcomeCounts, PrOutcomeGroup, PrOutcomes } from "@/lib/api-stats";

function counts(prs: number, overrides: Partial<PrOutcomeCounts> = {}): PrOutcomeCounts {
  return {
    prs,
    merged: 0,
    closed: 0,
    open: prs,
    unknownOutcome: 0,
    ciFixPrs: 0,
    feedbackPrs: 0,
    verify: { prs: 0, rounds: 0 },
    timeToMerge: { prs: 0, medianMs: null },
    ...overrides,
  };
}

const opus: PrOutcomeGroup = {
  harness: "claude-code",
  model: "opus",
  ...counts(8, {
    merged: 5,
    open: 2,
    unknownOutcome: 1,
    ciFixPrs: 2,
    verify: { prs: 4, rounds: 6 },
    timeToMerge: { prs: 5, medianMs: 7_200_000 },
  }),
  bySize: [
    { size: "up-to-150", ...counts(1) },
    { size: "unknown", ...counts(7) },
  ],
  perWeek: [
    { weekStart: "2026-11-02", count: 3 },
    { weekStart: "2026-11-23", count: 5 },
  ],
};
const unknown: PrOutcomeGroup = {
  harness: "pi",
  ...counts(3),
  bySize: [{ size: "up-to-150", ...counts(3) }],
  perWeek: [{ weekStart: "2026-11-09", count: 3 }],
};

function render(outcomes: PrOutcomes | undefined): string {
  return renderToStaticMarkup(createElement(PrOutcomesSection, { outcomes }));
}

test("shows the PRs behind every rate, and unknown models apart", () => {
  const html = render({
    prs: 11,
    groups: [opus, unknown],
    tokensPerMergedPr: [
      {
        harness: "claude-code",
        mergedPrs: 5,
        prsWithTokens: 4,
        average: { inputTokens: 1_200, outputTokens: 3_400, cacheWriteTokens: 21_000 },
      },
    ],
  });
  expect(html).toContain("11 PRs opened in this window.");
  for (const text of ["25%", "2 of 8", "1.5", "4 PRs", "2h", "5 PRs", "+1 unknown"]) {
    expect(html).toContain(text);
  }
  expect(html).toContain("unknown model");
  expect(html).toContain("from 4 of 5 PRs");
  expect(html).toContain("Cache write");
  expect(html).toContain('<span title="21,000">21K</span>');
  expect(html).toContain("Week of 2026-11-23: 5 PRs");
  // Only the sizes that occur are offered.
  expect(html).toContain("Up to 150");
  expect(html).toContain("Unknown size");
  expect(html).not.toContain("Over 900");
});

test("one size shows only the models with such PRs, most first", () => {
  const rows = (size: "up-to-150" | "unknown") =>
    rowsForSize([opus, unknown], size).map(({ group, counts: { prs } }) => [group.model, prs]);
  expect(rows("up-to-150")).toEqual([
    [undefined, 3],
    ["opus", 1],
  ]);
  expect(rows("unknown")).toEqual([["opus", 7]]);
});

test("weeks without PRs are filled, and only the latest 26 are kept", () => {
  expect(openedWeeks([opus, unknown])).toEqual([
    "2026-11-02",
    "2026-11-09",
    "2026-11-16",
    "2026-11-23",
  ]);
  const old = { ...opus, perWeek: [{ weekStart: "2025-01-06", count: 1 }, ...opus.perWeek] };
  const weeks = openedWeeks([old]);
  expect(weeks).toHaveLength(26);
  expect(weeks.at(-1)).toBe("2026-11-23");
  expect(openedWeeks([])).toEqual([]);
});

test("says when no PR was opened, and hides for older workers", () => {
  const html = render({ prs: 0, groups: [], tokensPerMergedPr: [] });
  expect(html).toContain("No agent PRs opened in this window.");
  expect(html).not.toContain("<table");
  expect(render(undefined)).toBe("");
});
