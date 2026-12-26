import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { RunOrigin, StatsResponse } from "@/lib/api";
import {
  AutoMergeSummary,
  InterruptedSummary,
  StatsContent,
  SummaryRow,
  rateCounts,
} from "@/views/StatsView";

type Stats = NonNullable<StatsResponse["stats"]>;

const ORIGINS: RunOrigin[] = [
  "task",
  "error_monitor",
  "pr_mention",
  "ci_fix",
  "conflict_resolution",
  "auto_merge",
  "scheduled",
  "estimate",
  "manual",
  "local",
];

function stats(overrides: Partial<Stats> = {}): Stats {
  const zero = { succeeded: 0, failed: 0, escalated: 0, abandoned: 0 };
  return {
    totals: {
      runs: 14,
      byStatus: {
        in_progress: 0,
        succeeded: 9,
        failed: 1,
        deferred: 0,
        escalated: 4,
        abandoned: 0,
      },
    },
    successRate: 8 / 9,
    escalationRate: 0,
    rateBasis: { terminal: 9, succeeded: 8, escalated: 0 },
    runsPerWeek: [{ weekStart: "2026-11-16", count: 14 }],
    medianDurationMs: null,
    byHarness: [],
    byOrigin: Object.fromEntries(
      ORIGINS.map((o) => [o, o === "task" ? 9 : o === "auto_merge" ? 5 : 0]),
    ) as Record<RunOrigin, number>,
    byOriginStatus: Object.fromEntries(
      ORIGINS.map((o) => [
        o,
        o === "task"
          ? { ...zero, succeeded: 8, failed: 1 }
          : o === "auto_merge"
            ? { ...zero, succeeded: 1, escalated: 4 }
            : zero,
      ]),
    ) as Stats["byOriginStatus"],
    ...overrides,
  };
}

test("summary details use the non-auto-merge counts behind the rates", () => {
  const html = renderToStaticMarkup(createElement(SummaryRow, { stats: stats() }));
  expect(html).toContain("8 of 9 finished");
  expect(html).toContain("0 handed to a human");
});

test("summary shows the merged-PR count, or a dash when the worker omits it", () => {
  const reported = renderToStaticMarkup(
    createElement(SummaryRow, { stats: stats({ mergedPrs: 12 }) }),
  );
  expect(reported).toContain("PRs merged");
  expect(reported).toContain(">12</div>");
  const older = renderToStaticMarkup(createElement(SummaryRow, { stats: stats() }));
  expect(older).toContain("PRs merged");
  expect(older).toContain("–");
});

test("a window with merges but no run starts still shows the PRs merged metric", () => {
  const mergedOnly = stats({
    totals: {
      runs: 0,
      byStatus: {
        in_progress: 0,
        succeeded: 0,
        failed: 0,
        deferred: 0,
        escalated: 0,
        abandoned: 0,
      },
    },
    successRate: null,
    escalationRate: null,
    rateBasis: { terminal: 0, succeeded: 0, escalated: 0 },
    runsPerWeek: [],
    mergedPrs: 1,
    mergedPrsPerWeek: [{ weekStart: "2026-11-23", count: 1 }],
  });
  const html = renderToStaticMarkup(
    createElement(StatsContent, {
      data: { window: "7d", hostTimeZone: "UTC", stats: mergedOnly },
      error: null,
      stats: mergedOnly,
      hostZone: "UTC",
      viewerZone: "UTC",
      zone: "worker",
      onZoneChange: () => {},
      window: "7d",
      onWindowChange: () => {},
    }),
  );
  expect(html).not.toContain("No runs in this window");
  expect(html).toContain("PRs merged");
  expect(html).toContain(">1</div>");
  expect(html).toContain("Share");
});

test("the share button is hidden for an empty window", () => {
  const empty = stats({
    totals: {
      runs: 0,
      byStatus: {
        in_progress: 0,
        succeeded: 0,
        failed: 0,
        deferred: 0,
        escalated: 0,
        abandoned: 0,
      },
    },
    runsPerWeek: [],
    mergedPrs: 0,
  });
  const html = renderToStaticMarkup(
    createElement(StatsContent, {
      data: { window: "7d", hostTimeZone: "UTC", stats: empty },
      error: null,
      stats: empty,
      hostZone: "UTC",
      viewerZone: "UTC",
      zone: "worker",
      onZoneChange: () => {},
      window: "7d",
      onWindowChange: () => {},
    }),
  );
  expect(html).toContain("No runs in this window");
  expect(html).not.toContain(">Share<");
});

test("auto-merge summary shows merged and left-for-review counts", () => {
  const html = renderToStaticMarkup(createElement(AutoMergeSummary, { stats: stats() }));
  expect(html).toContain("Rates exclude auto-merge decisions");
  expect(html).toMatch(/>1<\/span> merged/);
  expect(html).toMatch(/>4<\/span> left\s+for review/);
});

test("auto-merge summary is omitted without auto-merge runs", () => {
  const s = stats();
  const html = renderToStaticMarkup(
    createElement(AutoMergeSummary, {
      stats: { ...s, byOrigin: { ...s.byOrigin, auto_merge: 0 } },
    }),
  );
  expect(html).toBe("");
});

test("interrupted-by-stop line appears only when the count is above zero", () => {
  const shown = renderToStaticMarkup(
    createElement(InterruptedSummary, { stats: stats({ interruptedByStop: 3 }) }),
  );
  expect(shown).toContain('data-slot="stats-interrupted"');
  expect(shown).toMatch(/>3<\/span> runs interrupted by a worker stop/);
  const single = renderToStaticMarkup(
    createElement(InterruptedSummary, { stats: stats({ interruptedByStop: 1 }) }),
  );
  expect(single).toMatch(/>1<\/span> run interrupted/);
  expect(
    renderToStaticMarkup(
      createElement(InterruptedSummary, { stats: stats({ interruptedByStop: 0 }) }),
    ),
  ).toBe("");
  // Older workers omit the field.
  expect(renderToStaticMarkup(createElement(InterruptedSummary, { stats: stats() }))).toBe("");
});

test("rateCounts falls back to totals for older workers", () => {
  expect(rateCounts(stats({ rateBasis: undefined }))).toEqual({
    terminal: 14,
    succeeded: 9,
    escalated: 4,
  });
});

test("By automation follows By harness, and is absent when the server sends no automations", () => {
  const render = (overrides: Partial<Stats>) => {
    const body = stats({
      byHarness: [
        {
          harness: "claude-code",
          runs: 9,
          succeeded: 8,
          failed: 1,
          escalated: 0,
          medianDurationMs: null,
        },
      ],
      agentUsage: { calls: 0, callsWithTokens: 0, groups: [] },
      ...overrides,
    });
    return renderToStaticMarkup(
      createElement(StatsContent, {
        data: { window: "7d", stats: body },
        error: null,
        stats: body,
        hostZone: "UTC",
        viewerZone: "UTC",
        zone: "worker",
        onZoneChange: () => {},
        window: "7d",
        onWindowChange: () => {},
      }),
    );
  };
  const automation = {
    id: "docs-drift",
    runs: 2,
    failed: 0,
    escalated: 0,
    prs: 1,
    mergedPrs: 1,
    tasks: 2,
    runMs: 60_000,
  };
  const html = render({ automations: [automation] });
  const headings = [...html.matchAll(/<h2[^>]*>([^<]+)/g)].map(([, title]) => title);
  expect(headings.indexOf("By automation")).toBe(headings.indexOf("By harness") + 1);
  expect(html).toContain("docs-drift");
  expect(render({})).not.toContain("By automation");
});
