import { describe, expect, test } from "bun:test";

import {
  agentTimeCardContent,
  agentTimeSplit,
  DEFAULT_WORKING_HOURS,
  rankSteps,
  shippedCardContent,
} from "@/lib/share-card";
import type { ShippedSummary } from "@/lib/share-card";
import { decodeShareLink, shareLinkUrl, shortenShareLink } from "@/lib/share-link";
import type { ShareLinkScene } from "@/lib/share-link";

const HOUR = 3_600_000;

const summary: ShippedSummary = {
  total: 30,
  mergedPrs: 23,
  autoMerged: 20,
  teamPrsAutoMerged: 4,
  automationRuns: 3,
  weeks: [
    { weekStart: "2026-11-09", mergedPrs: 0, teamPrsAutoMerged: 0, automationRuns: 0 },
    { weekStart: "2026-11-16", mergedPrs: 10, teamPrsAutoMerged: 1, automationRuns: 2 },
    { weekStart: "2026-11-23", mergedPrs: 13, teamPrsAutoMerged: 3, automationRuns: 1 },
  ],
};

const split = agentTimeSplit(
  {
    cells: [
      { weekday: 0, hour: 2, busyMs: 30 * HOUR },
      { weekday: 1, hour: 10, busyMs: 10 * HOUR },
      { weekday: 5, hour: 14, busyMs: 5 * HOUR },
    ],
  },
  DEFAULT_WORKING_HOURS,
);

function scene(overrides: Partial<ShareLinkScene> = {}): ShareLinkScene {
  return {
    kind: "shipped",
    options: { window: "30d", showBreakdown: true, showAgentTime: true },
    summary,
    split,
    workingHours: DEFAULT_WORKING_HOURS,
    ...overrides,
  };
}

function decode(url: string) {
  return decodeShareLink(new URL(url).searchParams);
}

describe("share links", () => {
  test("a shipped card round-trips with the same copy and chart weeks", () => {
    const url = shareLinkUrl(scene());
    expect(url.startsWith("https://devintern.com/s?")).toBe(true);
    const model = decode(url);
    expect(model?.content).toEqual(
      shippedCardContent(summary, split, {
        window: "30d",
        showBreakdown: true,
        showAgentTime: true,
      }),
    );
    // Leading empty weeks are dropped, as on the card.
    expect(model?.summary.weeks.map((week) => week.weekStart)).toEqual([
      "2026-11-16",
      "2026-11-23",
    ]);
    expect(model?.summary.total).toBe(30);
    expect(model?.heatSteps).toBeNull();
  });

  test("an agent-time card carries the split, heatmap steps, and working hours", () => {
    const hours = { ...DEFAULT_WORKING_HOURS, startHour: 8, endHour: 17 };
    const options = { window: "7d", showBreakdown: false, showAgentTime: true } as const;
    const model = decode(shareLinkUrl(scene({ kind: "agent-time", options, workingHours: hours })));
    expect(model?.content).toEqual(agentTimeCardContent(split, summary, options));
    expect(model?.split?.offlineMs).toBe(split.offlineMs);
    expect(model?.split?.workingMs).toBe(split.workingMs);
    expect(model?.heatSteps).toEqual(rankSteps(split.grid.flat()));
    expect(model?.workingHours).toEqual(hours);
  });

  test("links carry no names, only numbers and enums", () => {
    const params = new URL(shareLinkUrl(scene({ kind: "agent-time" }))).searchParams;
    for (const [key, value] of params) {
      expect(`${key}=${value}`).toMatch(/^[a-z]+=[a-z0-9._-]+$/);
    }
  });

  test("malformed or empty links decode to null", () => {
    const good = new URL(shareLinkUrl(scene({ kind: "agent-time" })));
    const broken = (key: string, value: string | null) => {
      const params = new URLSearchParams(good.searchParams);
      if (value === null) params.delete(key);
      else params.set(key, value);
      return decodeShareLink(params);
    };
    expect(decodeShareLink(good.searchParams)).not.toBeNull();
    expect(broken("v", "9")).toBeNull();
    expect(broken("k", "<script>")).toBeNull();
    expect(broken("w", "1y")).toBeNull();
    expect(broken("n", "1.2.3")).toBeNull();
    expect(broken("n", "1.5.0.0")).toBeNull();
    expect(broken("n", "99999999999.0.0.0")).toBeNull();
    expect(broken("g", "0123")).toBeNull();
    expect(broken("h", "18.9")).toBeNull();
    expect(broken("t", null)).toBeNull();
    expect(decodeShareLink(new URLSearchParams("v=1&k=shipped&w=7d&n=0.0.0.0"))).toBeNull();
    expect(decodeShareLink(new URLSearchParams("v=1&k=shipped&w=7d&n=1.0.0.0&wk=bad"))).toBeNull();
  });
});

describe("short share links", () => {
  const long = "https://devintern.com/s?v=1&k=shipped&w=7d&n=1.0.0.0";
  const respond = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  test("sends only the query and returns the short link", async () => {
    let sent: unknown;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ url: "https://devintern.com/s/abcDEF1234" }));
    }) as unknown as typeof fetch;
    expect(await shortenShareLink(long, fetchImpl)).toBe("https://devintern.com/s/abcDEF1234");
    expect(sent).toEqual({ query: "v=1&k=shipped&w=7d&n=1.0.0.0" });
  });

  test("falls back to the long link on errors, odd replies, or a timeout", async () => {
    expect(await shortenShareLink(long, respond(503, { error: "x" }))).toBe(long);
    expect(await shortenShareLink(long, respond(200, { url: "https://evil.test/x" }))).toBe(long);
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await shortenShareLink(long, failing)).toBe(long);
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    expect(await shortenShareLink(long, hanging, 10)).toBe(long);
  });
});
