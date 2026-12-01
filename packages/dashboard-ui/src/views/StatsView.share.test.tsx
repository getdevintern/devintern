/**
 * `#/stats?share=…&window=…` in a real DOM: Stats opens on the linked window
 * with the share dialog showing the linked card.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import type { StatsResponse } from "@/lib/api";
import { StatsView } from "@/views/StatsView";

type Stats = NonNullable<StatsResponse["stats"]>;

const realFetch = globalThis.fetch;
let domWindow: Window;
let root: Root;
let container: HTMLElement;
let urls: string[] = [];
const saved = new Map<string, unknown>();
const DIALOG_GLOBALS = [
  "MutationObserver",
  "ResizeObserver",
  "HTMLElement",
  "Node",
  "Event",
  "CustomEvent",
  "FocusEvent",
  "KeyboardEvent",
  "NodeFilter",
  "HTMLInputElement",
  "Element",
  "DocumentFragment",
  "navigator",
  "HTMLCanvasElement",
  "getComputedStyle",
] as const;

const stats: Stats = {
  totals: { runs: 3, byStatus: { succeeded: 3 } as Stats["totals"]["byStatus"] },
  successRate: 1,
  escalationRate: 0,
  runsPerWeek: [{ weekStart: "2026-11-30", count: 3 }],
  mergedPrs: 3,
  mergedPrsPerWeek: [{ weekStart: "2026-11-30", count: 3 }],
  medianDurationMs: null,
  byHarness: [],
  byOrigin: { task: 3 } as Stats["byOrigin"],
  activity: {
    timezone: "UTC",
    cells: [{ origin: "task", weekday: 5, hour: 3, starts: 1, busyMs: 5 * 3_600_000 }],
  },
};

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  domWindow = new Window({ url: "http://localhost:4400/#/stats?share=shipped&window=7d" });
  globalThis.document = domWindow.document as unknown as Document;
  globalThis.window = domWindow as unknown as Window & typeof globalThis.window;
  // Radix dialogs (focus scope, focus events, sizing) use these DOM globals.
  const g = globalThis as Record<string, unknown>;
  const w = domWindow as unknown as Record<string, unknown>;
  for (const key of DIALOG_GLOBALS) {
    saved.set(key, g[key]);
    g[key] = key === "getComputedStyle" ? domWindow.getComputedStyle.bind(domWindow) : w[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  urls = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ window: "7d", stats }), { status: 200 });
  }) as unknown as typeof fetch;
  container = domWindow.document.createElement("div") as unknown as HTMLElement;
  domWindow.document.body.appendChild(container as never);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flush();
  });
  globalThis.fetch = realFetch;
  // @ts-expect-error test teardown
  delete globalThis.document;
  // @ts-expect-error test teardown
  delete globalThis.window;
  for (const key of DIALOG_GLOBALS) {
    const value = saved.get(key);
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = value;
  }
  await domWindow.happyDOM.close();
});

function pressed(): string[] {
  return [...domWindow.document.querySelectorAll('[role="dialog"] [data-state="on"]')].map(
    (el) => el.textContent ?? "",
  );
}

test("the deep link opens the share dialog on the linked card and window", async () => {
  await act(async () => {
    root.render(createElement(StatsView, { share: { kind: "shipped", window: "7d" } }));
    await flush();
  });
  expect(domWindow.document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Share your results",
  );
  // The agent-time card would be the default here (all of it offline); the link wins.
  expect(pressed()).toEqual(["Shipped"]);
  expect(urls.every((url) => url.includes("window=7d"))).toBe(true);
  expect(domWindow.document.body.textContent).toContain("Totals only.");
});

test("without a link Stats opens on 30 days with no dialog", async () => {
  await act(async () => {
    root.render(createElement(StatsView, {}));
    await flush();
  });
  expect(domWindow.document.querySelector('[role="dialog"]')).toBe(null);
  expect(urls[0]).toContain("window=30d");
});
