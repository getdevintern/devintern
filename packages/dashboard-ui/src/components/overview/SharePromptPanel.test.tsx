/**
 * The Overview share slot in a real DOM: the weekly card shows only for a
 * week worth sharing, a new milestone takes its place, and Dismiss hides the
 * slot for the rest of the ISO week.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import { SharePromptPanel } from "@/components/overview/SharePromptPanel";
import type { StatsResponse } from "@/lib/api";

type Stats = NonNullable<StatsResponse["stats"]>;

const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();
const NEXT_WEEK = NOW + 7 * 24 * HOUR;

let domWindow: Window;
let root: Root;
let container: HTMLElement;

function response(mergedPrs: number, agentHours = 0): StatsResponse {
  const stats: Stats = {
    totals: { runs: 1, byStatus: {} as Stats["totals"]["byStatus"] },
    successRate: null,
    escalationRate: null,
    runsPerWeek: [],
    mergedPrs,
    mergedPrsPerWeek: [],
    medianDurationMs: null,
    byHarness: [],
    byOrigin: {} as Stats["byOrigin"],
    activity: {
      timezone: "UTC",
      cells:
        agentHours > 0
          ? [{ origin: "task", weekday: 1, hour: 10, starts: 1, busyMs: agentHours * HOUR }]
          : [],
    },
  };
  return { window: "7d", stats };
}

function memoryStorage(throws = false): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => {
      if (throws) throw new Error("blocked");
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (throws) throw new Error("blocked");
      values.set(key, value);
    },
  } as unknown as Storage;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function render(props: {
  week: StatsResponse | null;
  allTime: StatsResponse | null;
  now?: number;
  storage: Storage;
}): Promise<void> {
  await act(async () => {
    root.render(createElement(SharePromptPanel, { now: NOW, ...props }));
    await flush();
  });
}

function panel(): Element | null {
  return container.querySelector("section[data-prompt]");
}

async function clickDismiss(): Promise<void> {
  const button = container.querySelector('button[aria-label="Dismiss until next week"]');
  expect(button).toBeTruthy();
  await act(async () => {
    button!.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
  });
}

beforeEach(() => {
  domWindow = new Window({ url: "http://localhost:4400/" });
  globalThis.document = domWindow.document as unknown as Document;
  globalThis.window = domWindow as unknown as Window & typeof globalThis.window;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = domWindow.document.createElement("div") as unknown as HTMLElement;
  domWindow.document.body.appendChild(container as never);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flush();
  });
  // @ts-expect-error test teardown
  delete globalThis.document;
  // @ts-expect-error test teardown
  delete globalThis.window;
  await domWindow.happyDOM.close();
});

test("a busy week shows the weekly card with a thumbnail, Share, and the privacy note", async () => {
  await render({ week: response(6, 12), allTime: response(140, 80), storage: memoryStorage() });
  expect(panel()?.getAttribute("data-prompt")).toBe("weekly");
  expect(panel()?.textContent).toContain("Your week");
  expect(panel()?.textContent).toContain("6 PRs merged · 12h agent time in the last 7 days.");
  expect(panel()?.textContent).toContain("Totals only. Nothing is uploaded.");
  expect(panel()?.querySelector("canvas[data-slot=share-card-thumbnail]")).toBeTruthy();
  expect(
    [...(panel()?.querySelectorAll("button") ?? [])].some((b) => b.textContent === "Share"),
  ).toBe(true);
});

test("a quiet week shows nothing", async () => {
  await render({ week: response(4, 9), allTime: response(140, 80), storage: memoryStorage() });
  expect(panel()).toBe(null);
});

test("nothing shows until both stats responses load", async () => {
  await render({ week: response(6, 12), allTime: null, storage: memoryStorage() });
  expect(panel()).toBe(null);
});

test("a new milestone replaces the weekly card", async () => {
  await render({ week: response(6, 12), allTime: response(103, 80), storage: memoryStorage() });
  expect(panel()?.getAttribute("data-prompt")).toBe("milestone-prs");
  expect(panel()?.textContent).toContain("Your AI intern just got its 100th PR merged.");
  expect(panel()?.textContent).toContain("Totals only. Nothing is uploaded.");
});

test("Dismiss hides the slot until the next ISO week, and the milestone does not return", async () => {
  const storage = memoryStorage();
  const props = { week: response(6, 12), allTime: response(103, 80), storage };
  await render(props);
  await clickDismiss();
  expect(panel()).toBe(null);

  // A fresh visit the same week stays hidden.
  await act(async () => {
    root.unmount();
    await flush();
  });
  root = createRoot(container);
  await render(props);
  expect(panel()).toBe(null);

  // Next week: the weekly card is back, the milestone already fired.
  await render({ ...props, now: NEXT_WEEK });
  expect(panel()?.getAttribute("data-prompt")).toBe("weekly");
});

test("blocked storage still shows the card and Dismiss still hides it for this visit", async () => {
  await render({ week: response(6, 12), allTime: response(140, 80), storage: memoryStorage(true) });
  expect(panel()?.getAttribute("data-prompt")).toBe("weekly");
  await clickDismiss();
  expect(panel()).toBe(null);
});
