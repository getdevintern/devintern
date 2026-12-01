import { describe, expect, test } from "bun:test";

import type { RunActivity, StatsResponse } from "@/lib/api";
import {
  agentTimeCardContent,
  agentTimeSplit,
  availableKinds,
  DEFAULT_WORKING_HOURS,
  defaultKind,
  formatCardHours,
  sharePostText,
  shippedCardContent,
  shippedSummary,
  xIntentUrl,
} from "@/lib/share-card";
import { chartWeeks, rankSteps } from "@/lib/share-card-render";

type Stats = NonNullable<StatsResponse["stats"]>;

const HOUR = 3_600_000;
const NBSP = " ";

function stats(overrides: Partial<Stats> = {}): Stats {
  return {
    totals: {
      runs: 10,
      byStatus: {
        succeeded: 8,
        failed: 1,
        deferred: 0,
        escalated: 1,
        in_progress: 0,
        abandoned: 0,
      },
    },
    successRate: 0.8,
    escalationRate: 0.1,
    runsPerWeek: [],
    medianDurationMs: null,
    byHarness: [],
    byOrigin: {} as Stats["byOrigin"],
    ...overrides,
  };
}

const shipped: NonNullable<Stats["shipped"]> = {
  total: 30,
  mergedPrs: 23,
  autoMerged: 7,
  teamPrsAutoMerged: 4,
  automationRuns: 3,
  perWeek: [{ weekStart: "2026-11-23", mergedPrs: 8, teamPrsAutoMerged: 2, automationRuns: 1 }],
};

/** Mon 03:00 offline, Tue 10:00 working, Sat 11:00 offline (weekend). */
const activity: RunActivity = {
  timezone: "UTC",
  cells: [
    { origin: "task", weekday: 0, hour: 3, starts: 1, busyMs: 6 * HOUR },
    { origin: "task", weekday: 1, hour: 10, starts: 1, busyMs: 4 * HOUR },
    { origin: "scheduled", weekday: 5, hour: 11, starts: 1, busyMs: 2 * HOUR },
  ],
};

const options = { window: "30d" as const, showBreakdown: true, showAgentTime: true };

describe("shippedSummary", () => {
  test("uses the deduplicated shipped metric when the worker sends it", () => {
    const summary = shippedSummary(stats({ shipped, mergedPrs: 23 }));
    expect(summary).toMatchObject({ total: 30, autoMerged: 7 });
    expect(summary.weeks).toHaveLength(1);
  });

  test("falls back to merged PRs alone from older workers", () => {
    const summary = shippedSummary(
      stats({ mergedPrs: 5, mergedPrsPerWeek: [{ weekStart: "2026-11-23", count: 5 }] }),
    );
    expect(summary).toMatchObject({ total: 5, mergedPrs: 5, automationRuns: 0 });
    expect(summary.weeks[0]).toEqual({
      weekStart: "2026-11-23",
      mergedPrs: 5,
      teamPrsAutoMerged: 0,
      automationRuns: 0,
    });
  });
});

describe("agentTimeSplit", () => {
  test("splits agent time by working hours, weekends counted as offline", () => {
    const split = agentTimeSplit(activity, DEFAULT_WORKING_HOURS);
    expect(split.totalMs).toBe(12 * HOUR);
    expect(split.workingMs).toBe(4 * HOUR);
    expect(split.offlineMs).toBe(8 * HOUR);
    expect(split.offlineShare).toBeCloseTo(2 / 3);
    expect(split.grid[0]?.[3]).toBe(6 * HOUR);
  });

  test("custom hours move the boundary", () => {
    const split = agentTimeSplit(activity, { ...DEFAULT_WORKING_HOURS, startHour: 2 });
    expect(split.workingMs).toBe(10 * HOUR);
  });

  test("ignores out-of-range cells and reports no share without time", () => {
    const split = agentTimeSplit(
      {
        timezone: "UTC",
        cells: [{ origin: "task", weekday: 9, hour: 3, starts: 1, busyMs: HOUR }],
      },
      DEFAULT_WORKING_HOURS,
    );
    expect(split.totalMs).toBe(0);
    expect(split.offlineShare).toBe(0);
  });
});

describe("card content", () => {
  test("shipped card headline and breakdown, auto-merges noted once", () => {
    const summary = shippedSummary(stats({ shipped }));
    const content = shippedCardContent(
      summary,
      agentTimeSplit(activity, DEFAULT_WORKING_HOURS),
      options,
    );
    expect(content.headline).toEqual({
      before: "My AI intern got ",
      emphasis: `23${NBSP}PRs`,
      after: " merged.",
    });
    expect(content.body).toBe(
      `It merged 7 of them itself once checks passed. It also auto-merged 4${NBSP}teammate PRs and ran 3${NBSP}automations.`,
    );
    expect(content.pill).toBe("12h agent time");
  });

  test("older workers say merged PRs with no breakdown", () => {
    const summary = shippedSummary(stats({ mergedPrs: 1 }));
    const content = shippedCardContent(summary, null, options);
    expect(content.headline.before).toBe("My AI intern got ");
    expect(content.headline.emphasis).toBe(`1${NBSP}PR`);
    expect(content.body).toBe("");
    expect(content.pill).toBeNull();
  });

  test("hiding the breakdown and agent time", () => {
    const summary = shippedSummary(stats({ shipped }));
    const content = shippedCardContent(summary, agentTimeSplit(activity, DEFAULT_WORKING_HOURS), {
      ...options,
      showBreakdown: false,
      showAgentTime: false,
    });
    expect(content.body).toBe("");
    expect(content.pill).toBeNull();
  });

  test("agent-time pill names the offline share only above half", () => {
    const summary = shippedSummary(stats({ shipped }));
    const mostlyOffline = agentTimeSplit(activity, DEFAULT_WORKING_HOURS);
    expect(agentTimeCardContent(mostlyOffline, summary, options).pill).toBe(
      "☾ 67% of it while I was offline",
    );
    const mostlyWorking = agentTimeSplit(activity, { startHour: 0, endHour: 24, days: [0, 1, 5] });
    expect(agentTimeCardContent(mostlyWorking, summary, options).pill).toBe("12h agent time");
  });

  test("agent-time body summarizes what shipped", () => {
    const summary = shippedSummary(stats({ shipped }));
    const content = agentTimeCardContent(
      agentTimeSplit(activity, DEFAULT_WORKING_HOURS),
      summary,
      options,
    );
    expect(content.headline.emphasis).toBe("12h");
    expect(content.body).toBe(
      `It also got 23${NBSP}PRs merged, auto-merged 4${NBSP}teammate PRs and ran 3${NBSP}automations.`,
    );
  });

  test("leads with automations when nothing merged", () => {
    const summary = shippedSummary(
      stats({
        shipped: {
          ...shipped,
          total: 2,
          mergedPrs: 0,
          autoMerged: 0,
          teamPrsAutoMerged: 0,
          automationRuns: 2,
        },
      }),
    );
    const content = shippedCardContent(summary, null, options);
    expect(content.headline.before).toBe("My AI intern ran ");
    expect(content.headline.emphasis).toBe(`2${NBSP}automations`);
    expect(content.body).toBe("");
  });
});

describe("card choice", () => {
  test("opens on agent time when most of it was offline", () => {
    const summary = shippedSummary(stats({ shipped }));
    const split = agentTimeSplit(activity, DEFAULT_WORKING_HOURS);
    expect(availableKinds(summary, split)).toEqual(["shipped", "agent-time"]);
    expect(defaultKind(summary, split)).toBe("agent-time");
  });

  test("opens on shipped otherwise, and offers nothing for an empty window", () => {
    const summary = shippedSummary(stats({ shipped }));
    const split = agentTimeSplit(activity, { startHour: 0, endHour: 24, days: [0, 1, 5] });
    expect(defaultKind(summary, split)).toBe("shipped");
    expect(defaultKind(shippedSummary(stats()), null)).toBeNull();
  });
});

describe("formatting and links", () => {
  test("hours", () => {
    expect(formatCardHours(25 * 60_000)).toBe("25m");
    expect(formatCardHours(3515 * HOUR)).toBe("3,515h");
  });

  test("post text uses plain spaces and the window", () => {
    const content = shippedCardContent(shippedSummary(stats({ shipped })), null, options);
    expect(sharePostText(content)).toBe(
      "My AI intern got 23 PRs merged in the last 30 days. It runs on DevIntern:",
    );
    const url = new URL(xIntentUrl("hi"));
    expect(url.searchParams.get("url")).toBe("https://devintern.com/?ref=share-card");
  });
});

describe("render helpers", () => {
  test("rankSteps spreads non-zero values over four steps", () => {
    expect(rankSteps([0, 10, 10, 10, 10])).toEqual([0, 1, 1, 1, 1]);
    expect(rankSteps([0, 1, 2, 3, 4])).toEqual([0, 1, 2, 3, 4]);
    expect(rankSteps([0, 0])).toEqual([0, 0]);
  });

  test("chartWeeks drops leading empty weeks and keeps twelve at most", () => {
    const week = (n: number, total: number) => ({
      weekStart: `w${n}`,
      mergedPrs: total,
      teamPrsAutoMerged: 0,
      automationRuns: 0,
    });
    expect(chartWeeks([week(1, 0), week(2, 3), week(3, 0)]).map((w) => w.weekStart)).toEqual([
      "w2",
      "w3",
    ]);
    const many = Array.from({ length: 20 }, (_, i) => week(i, 1));
    expect(chartWeeks(many)).toHaveLength(12);
  });
});
