import { describe, expect, test } from "bun:test";

import type { StatsResponse } from "@/lib/api";
import { DEFAULT_WORKING_HOURS } from "@/lib/share-card";
import {
  bestWeek,
  dismissSharePrompt,
  EMPTY_PROMPT_STATE,
  isoWeekKey,
  pickSharePrompt,
  readPromptState,
  savePromptState,
  sharePromptCandidates,
  weeklyCardEligible,
} from "@/lib/share-prompts";
import type { SharePromptState } from "@/lib/share-prompts";

type Stats = NonNullable<StatsResponse["stats"]>;

const HOUR = 3_600_000;
// Wednesday 2026-12-02, local noon; ISO week 2026-W49 (Mon Nov 30).
const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();
const NEXT_WEEK = NOW + 7 * 24 * HOUR;

interface Fixture {
  mergedPrs?: number;
  /** Agent hours inside working hours (Tue 10:00). */
  workingHours?: number;
  /** Agent hours outside working hours (Sat 03:00). */
  offlineHours?: number;
  perWeek?: [string, number][];
  legacy?: boolean;
}

function stats({
  mergedPrs = 0,
  workingHours = 0,
  offlineHours = 0,
  perWeek = [],
  legacy = false,
}: Fixture): Stats {
  const cells = [];
  if (workingHours > 0) {
    cells.push({
      origin: "task" as const,
      weekday: 1,
      hour: 10,
      starts: 1,
      busyMs: workingHours * HOUR,
    });
  }
  if (offlineHours > 0) {
    cells.push({
      origin: "task" as const,
      weekday: 5,
      hour: 3,
      starts: 1,
      busyMs: offlineHours * HOUR,
    });
  }
  return {
    totals: { runs: 1, byStatus: {} as Stats["totals"]["byStatus"] },
    successRate: null,
    escalationRate: null,
    runsPerWeek: [],
    mergedPrs,
    mergedPrsPerWeek: perWeek.map(([weekStart, count]) => ({ weekStart, count })),
    shipped: legacy
      ? undefined
      : {
          total: mergedPrs,
          mergedPrs,
          autoMerged: 0,
          teamPrsAutoMerged: 0,
          automationRuns: 0,
          perWeek: perWeek.map(([weekStart, count]) => ({
            weekStart,
            mergedPrs: count,
            teamPrsAutoMerged: 0,
            automationRuns: 0,
          })),
        },
    medianDurationMs: null,
    byHarness: [],
    byOrigin: {} as Stats["byOrigin"],
    activity: { timezone: "UTC", cells },
  };
}

function candidates(week: Fixture, allTime: Fixture, now = NOW) {
  return sharePromptCandidates({
    week: stats(week),
    allTime: stats(allTime),
    workingHours: DEFAULT_WORKING_HOURS,
    now,
  });
}

function storage(initial: string | null = null, throws = false) {
  let value = initial;
  return {
    getItem: () => {
      if (throws) throw new Error("blocked");
      return value;
    },
    setItem: (_key: string, next: string) => {
      if (throws) throw new Error("blocked");
      value = next;
    },
    get value() {
      return value;
    },
  } as unknown as Storage & { value: string | null };
}

describe("isoWeekKey", () => {
  test("follows ISO 8601 weeks across a year boundary", () => {
    expect(isoWeekKey(NOW)).toBe("2026-W49");
    expect(isoWeekKey(new Date(2026, 0, 1, 12).getTime())).toBe("2026-W01");
    expect(isoWeekKey(new Date(2027, 0, 1, 12).getTime())).toBe("2026-W53");
    expect(isoWeekKey(new Date(2027, 0, 4, 12).getTime())).toBe("2027-W01");
  });
});

describe("weekly card", () => {
  test("needs 5 merged PRs or 10 agent hours", () => {
    expect(weeklyCardEligible(stats({ mergedPrs: 4, workingHours: 9 }))).toBe(false);
    expect(weeklyCardEligible(stats({ mergedPrs: 5 }))).toBe(true);
    expect(weeklyCardEligible(stats({ workingHours: 10 }))).toBe(true);
  });

  test("older workers without `shipped` fall back to mergedPrs", () => {
    expect(weeklyCardEligible(stats({ mergedPrs: 6, legacy: true }))).toBe(true);
  });
});

describe("milestones", () => {
  test("fire when the last 7 days crossed a round number", () => {
    const found = candidates({ mergedPrs: 3 }, { mergedPrs: 101 });
    expect(found[0]).toMatchObject({
      id: "milestone-prs:100",
      card: "shipped",
      window: "all",
      message: "Your AI intern just got its 100th PR merged.",
    });
  });

  test("do not fire for a milestone passed before this week", () => {
    expect(candidates({ mergedPrs: 3 }, { mergedPrs: 140 })).toEqual([]);
  });

  test("pick the highest milestone crossed at once", () => {
    expect(candidates({ mergedPrs: 60 }, { mergedPrs: 60 })[0]?.id).toBe("milestone-prs:50");
  });

  test("agent hours open the agent time card for all time", () => {
    const found = candidates({ workingHours: 20 }, { workingHours: 510 });
    expect(found[0]).toMatchObject({
      id: "milestone-hours:500",
      card: "agent-time",
      window: "all",
      message: "Your AI intern just passed 500 hours of work.",
    });
  });

  test("older workers without `shipped` still count merged PRs", () => {
    const found = sharePromptCandidates({
      week: stats({ mergedPrs: 4, legacy: true }),
      allTime: stats({ mergedPrs: 12, legacy: true }),
      workingHours: DEFAULT_WORKING_HOURS,
      now: NOW,
    });
    expect(found[0]?.id).toBe("milestone-prs:10");
  });
});

describe("best week", () => {
  // Last full week starts Monday 2026-11-23.
  const history: [string, number][] = [
    ["2026-10-19", 4],
    ["2026-10-26", 6],
    ["2026-11-09", 5],
    ["2026-11-16", 7],
    ["2026-11-23", 9],
  ];

  test("the last full week beats every earlier week", () => {
    expect(bestWeek(stats({ perWeek: history }), NOW)).toEqual({
      weekStart: "2026-11-23",
      mergedPrs: 9,
    });
    const found = candidates({ mergedPrs: 9 }, { mergedPrs: 31, perWeek: history });
    expect(found[0]).toMatchObject({
      kind: "best-week",
      card: "shipped",
      window: "7d",
      message: "Best week yet: 9 PRs merged.",
    });
  });

  test("quotes the rolling 7 days the card shows, and drops out once they fall below", () => {
    // Midweek the rolling 7 days lost most of the best week: title and card would disagree.
    const kinds = candidates({ mergedPrs: 3 }, { mergedPrs: 31, perWeek: history }).map(
      (prompt) => prompt.kind,
    );
    expect(kinds).not.toContain("best-week");
    const found = candidates({ mergedPrs: 11 }, { mergedPrs: 31, perWeek: history });
    expect(found[0]).toMatchObject({
      kind: "best-week",
      message: "Best week yet: 11 PRs merged.",
    });
  });

  test("a tie or a lower week is not a best week", () => {
    expect(bestWeek(stats({ perWeek: [...history.slice(0, 4), ["2026-11-23", 7]] }), NOW)).toBe(
      null,
    );
  });

  test("needs at least 4 earlier weeks of history", () => {
    expect(bestWeek(stats({ perWeek: history.slice(2) }), NOW)).toBe(null);
  });

  test("uses mergedPrsPerWeek on older workers", () => {
    expect(bestWeek(stats({ perWeek: history, legacy: true }), NOW)?.mergedPrs).toBe(9);
  });
});

describe("offline week", () => {
  test("more than 60% offline with at least 10 hours", () => {
    const found = candidates({ offlineHours: 40, workingHours: 10 }, {});
    expect(found[0]).toMatchObject({
      kind: "offline-week",
      card: "agent-time",
      window: "7d",
      message: "It worked 40h while you were offline this week.",
    });
  });

  test("not when the share or the hours are too low", () => {
    expect(candidates({ offlineHours: 6, workingHours: 4 }, {})[0]?.kind).not.toBe("offline-week");
    expect(candidates({ offlineHours: 8 }, {})).toEqual([]);
  });
});

describe("priority and once-only", () => {
  const all = candidates(
    { mergedPrs: 5, offlineHours: 40 },
    {
      mergedPrs: 52,
      perWeek: [
        ["2026-10-19", 1],
        ["2026-10-26", 1],
        ["2026-11-02", 1],
        ["2026-11-09", 1],
        ["2026-11-23", 5],
      ],
    },
  );

  test("milestone > best week > offline week > weekly card", () => {
    expect(all.map((prompt) => prompt.kind)).toEqual([
      "milestone-prs",
      "best-week",
      "offline-week",
      "weekly",
    ]);
    expect(pickSharePrompt(all, EMPTY_PROMPT_STATE, NOW).prompt?.kind).toBe("milestone-prs");
  });

  test("one prompt per week: the shown prompt sticks until the week ends", () => {
    const first = pickSharePrompt(all, EMPTY_PROMPT_STATE, NOW);
    expect(first.state.active).toEqual({ week: "2026-W49", id: "milestone-prs:50" });
    expect(first.state.seen).toContain("milestone-prs:10");
    const again = pickSharePrompt(all, first.state, NOW + HOUR);
    expect(again.prompt?.id).toBe("milestone-prs:50");
    expect(again.state).toBe(first.state);
  });

  test("each prompt fires once; the next week shows the next unseen one", () => {
    const first = pickSharePrompt(all, EMPTY_PROMPT_STATE, NOW);
    const nextWeek = pickSharePrompt(all, first.state, NEXT_WEEK);
    expect(nextWeek.prompt?.kind).toBe("best-week");
  });

  test("dismiss hides the slot, weekly card included, until the next ISO week", () => {
    const first = pickSharePrompt(all, EMPTY_PROMPT_STATE, NOW);
    const dismissed = dismissSharePrompt(first.state, NOW);
    expect(pickSharePrompt(all, dismissed, NOW).prompt).toBe(null);
    const weeklyOnly = all.filter((prompt) => prompt.kind === "weekly");
    expect(pickSharePrompt(weeklyOnly, dismissed, NOW + HOUR).prompt).toBe(null);
    expect(pickSharePrompt(weeklyOnly, dismissed, NEXT_WEEK).prompt?.kind).toBe("weekly");
  });

  test("the weekly card is the fallback and is never marked seen", () => {
    const weeklyOnly = all.filter((prompt) => prompt.kind === "weekly");
    const picked = pickSharePrompt(weeklyOnly, EMPTY_PROMPT_STATE, NOW);
    expect(picked.prompt?.kind).toBe("weekly");
    expect(picked.state).toBe(EMPTY_PROMPT_STATE);
  });
});

describe("storage", () => {
  test("round-trips the state", () => {
    const store = storage();
    const state: SharePromptState = {
      dismissedWeek: "2026-W49",
      seen: ["milestone-prs:10"],
      active: { week: "2026-W49", id: "milestone-prs:10" },
    };
    savePromptState(store, state);
    expect(readPromptState(store)).toEqual(state);
  });

  test("unavailable, empty, or corrupt storage reads as nothing dismissed or seen", () => {
    expect(readPromptState(undefined)).toEqual(EMPTY_PROMPT_STATE);
    expect(readPromptState(storage(null, true))).toEqual(EMPTY_PROMPT_STATE);
    expect(readPromptState(storage("not json"))).toEqual(EMPTY_PROMPT_STATE);
    expect(readPromptState(storage("null"))).toEqual(EMPTY_PROMPT_STATE);
    expect(readPromptState(storage('{"seen":[1,"a"],"active":{"week":3}}'))).toEqual({
      dismissedWeek: null,
      seen: ["a"],
      active: null,
    });
    expect(() => savePromptState(storage(null, true), EMPTY_PROMPT_STATE)).not.toThrow();
  });
});
