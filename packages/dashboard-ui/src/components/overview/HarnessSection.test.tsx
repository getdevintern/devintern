/**
 * Click-through tests for the harness list's "Clear limit" action in a real
 * DOM: offered only on a usage-limited harness, confirmed inline, POSTed to the
 * harness's clear-limit endpoint, with the server's error or the persisted-only
 * notice shown on the row.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import { HarnessSection } from "@/components/overview/HarnessSection";
import { AccessProvider, READ_ONLY_HINT } from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import { QUEUE_CHANGED_EVENT } from "@/lib/api";
import type { OverviewHarnessEntry, OverviewHarnesses } from "@/lib/api-overview";

const NOW = new Date(2026, 10, 18, 12, 0, 0).getTime();
const realFetch = globalThis.fetch;

let domWindow: Window;
let root: Root;
let container: HTMLElement;
let fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
let queueChangedEvents = 0;

const limited: OverviewHarnessEntry = {
  name: "claude",
  priority: 0,
  known: true,
  active: true,
  state: "limited",
  limitedUntil: NOW + 2 * 3_600_000,
};
const healthy: OverviewHarnessEntry = {
  name: "codex",
  priority: 1,
  known: true,
  active: false,
  state: "healthy",
};
const unconfirmed: OverviewHarnessEntry = {
  name: "gemini",
  priority: 2,
  known: true,
  active: false,
  state: "unconfirmed",
  limitEndedAt: NOW - 60_000,
};

function harnesses(entries: OverviewHarnessEntry[]): OverviewHarnesses {
  return {
    source: "workspace_env",
    entries,
    active: "codex",
    allExhausted: false,
    stateAvailable: true,
  };
}

function stubFetch(status: number, payload: unknown): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    fetchCalls.push({
      url: String(url),
      method: init?.method,
      body: init?.body as string | undefined,
    });
    return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
      status,
    });
  }) as unknown as typeof fetch;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function renderSection(
  entries: OverviewHarnessEntry[],
  workerRunning: boolean = true,
  me: AccessMe | null = null,
): Promise<void> {
  const section = createElement(HarnessSection, {
    harnesses: harnesses(entries),
    workerRunning,
    busy: false,
    configMissing: false,
    queueDbMissing: false,
    now: NOW,
  });
  await act(async () => {
    root.render(createElement(AccessProvider, { value: me }, section));
    await flush();
  });
}

function harnessRow(name: string): Element | undefined {
  return [...container.querySelectorAll(".ov-harness")].find((el) =>
    el.querySelector(".truncate")?.textContent?.includes(name),
  );
}

function buttons(scope: Element | undefined, label: string): Element[] {
  return [...(scope?.querySelectorAll("button") ?? [])].filter(
    (el) => el.textContent?.trim() === label,
  );
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => {
    element!.dispatchEvent(
      new domWindow.MouseEvent("click", { bubbles: true }) as unknown as Event,
    );
    await flush();
  });
}

/** Open the inline confirmation and confirm the clear. */
async function confirmClear(name: string): Promise<void> {
  await click(buttons(harnessRow(name), "Clear limit")[0]);
  expect(harnessRow(name)?.textContent).toContain("This only clears the recorded limit");
  await click(buttons(harnessRow(name), "Clear limit")[0]);
}

beforeEach(() => {
  domWindow = new Window({ url: "http://localhost:4400/" });
  globalThis.document = domWindow.document as unknown as Document;
  globalThis.window = domWindow as unknown as Window & typeof globalThis.window;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  fetchCalls = [];
  queueChangedEvents = 0;
  domWindow.addEventListener(QUEUE_CHANGED_EVENT, () => {
    queueChangedEvents += 1;
  });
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
  await domWindow.happyDOM.close();
});

test("a harness with a reported quota shows its usage summary", async () => {
  stubFetch(200, {});
  const withQuota: OverviewHarnessEntry = {
    ...healthy,
    quota: {
      observedAt: new Date(NOW).toISOString(),
      reservePercent: 10,
      windows: [
        {
          window: "five_hour",
          label: "5h",
          utilization: 0.92,
          usedPercent: 92,
          resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
        },
      ],
      summary: "92% of 5h window, resets 2:00 PM",
      reserveReached: true,
      blockedUntil: new Date(NOW + 2 * 3_600_000).toISOString(),
    },
  };
  await renderSection([withQuota]);

  expect(harnessRow("codex")?.textContent).toContain("92% of 5h window, resets 2:00 PM");
});

test("only a usage-limited harness offers Clear limit", async () => {
  stubFetch(200, {});
  await renderSection([limited, healthy, unconfirmed]);

  expect(buttons(harnessRow("claude"), "Clear limit")).toHaveLength(1);
  expect(buttons(harnessRow("codex"), "Clear limit")).toHaveLength(0);
  expect(buttons(harnessRow("gemini"), "Clear limit")).toHaveLength(0);
  expect(fetchCalls).toEqual([]);
});

test("the button's hint says when a stopped worker applies the change", async () => {
  stubFetch(200, {});
  await renderSection([limited], true);
  expect(buttons(harnessRow("claude"), "Clear limit")[0]?.getAttribute("title")).toBe(
    "Clear the recorded usage limit",
  );

  await renderSection([limited], false);
  expect(buttons(harnessRow("claude"), "Clear limit")[0]?.getAttribute("title")).toBe(
    "Clear the recorded usage limit; the next worker start applies it",
  );
});

test("keeping the limit in the confirmation sends nothing", async () => {
  stubFetch(200, {});
  await renderSection([limited]);

  await click(buttons(harnessRow("claude"), "Clear limit")[0]);
  await click(buttons(harnessRow("claude"), "Keep limit")[0]);

  expect(harnessRow("claude")?.textContent).not.toContain("This only clears the recorded limit");
  expect(buttons(harnessRow("claude"), "Clear limit")).toHaveLength(1);
  expect(fetchCalls).toEqual([]);
  expect(queueChangedEvents).toBe(0);
});

test("a confirmed clear posts to the harness endpoint and refreshes the overview", async () => {
  stubFetch(200, {
    harness: "claude",
    cleared: true,
    workerRunning: true,
    activeHarness: "claude",
    message: "Cleared the usage limit for claude",
  });
  await renderSection([limited]);

  await confirmClear("claude");

  expect(fetchCalls).toEqual([
    { url: "/api/harnesses/claude/clear-limit", method: "POST", body: "{}" },
  ]);
  // The confirmation closes; a live worker needs no persisted-only notice.
  expect(harnessRow("claude")?.textContent).not.toContain("This only clears the recorded limit");
  expect(harnessRow("claude")?.querySelector('[role="status"]')).toBeNull();
  expect(queueChangedEvents).toBe(1);
});

test("with no worker running the persisted-only message is shown", async () => {
  stubFetch(200, {
    harness: "claude",
    cleared: true,
    workerRunning: false,
    message: "Cleared the recorded limit; the next worker start applies it",
  });
  await renderSection([limited], false);

  await confirmClear("claude");

  expect(harnessRow("claude")?.querySelector('[role="status"]')?.textContent).toBe(
    "Cleared the recorded limit; the next worker start applies it",
  );
  expect(queueChangedEvents).toBe(1);
});

test("a refused clear keeps the confirmation open with the server's error", async () => {
  stubFetch(404, { error: "Unknown harness: claude" });
  await renderSection([limited]);

  await confirmClear("claude");

  const row = harnessRow("claude");
  expect(row?.querySelector(".text-danger")?.textContent).toBe("Unknown harness: claude");
  expect(row?.textContent).toContain("This only clears the recorded limit");
  // Both buttons are enabled again so the user can retry or back out.
  expect(buttons(row, "Clear limit")[0]?.hasAttribute("disabled")).toBe(false);
  expect(buttons(row, "Keep limit")[0]?.hasAttribute("disabled")).toBe(false);
  expect(queueChangedEvents).toBe(0);
});

test("a refusal without a JSON error falls back to the HTTP status", async () => {
  stubFetch(503, "Service Unavailable");
  await renderSection([limited]);

  await confirmClear("claude");

  expect(harnessRow("claude")?.querySelector(".text-danger")?.textContent).toBe("HTTP 503");
  expect(queueChangedEvents).toBe(0);
});

test("a network failure is shown as the error", async () => {
  globalThis.fetch = (async () => {
    throw new Error("Failed to fetch");
  }) as unknown as typeof fetch;
  await renderSection([limited]);

  await confirmClear("claude");

  expect(harnessRow("claude")?.querySelector(".text-danger")?.textContent).toBe("Failed to fetch");
  expect(queueChangedEvents).toBe(0);
});

test("the harness name is URL-encoded in the endpoint", async () => {
  stubFetch(200, { harness: "my agent", cleared: true, workerRunning: true, message: "ok" });
  await renderSection([{ ...limited, name: "my agent" }]);

  await confirmClear("my agent");

  expect(fetchCalls[0]?.url).toBe("/api/harnesses/my%20agent/clear-limit");
});

test("Clear limit needs act access", async () => {
  stubFetch(200, {});
  const clearButton = () => buttons(harnessRow("claude"), "Clear limit")[0];
  const caller: AccessMe["caller"] = { kind: "tailscale", login: "a@b.c", name: "A" };

  await renderSection([limited], true, { caller, level: "read" });
  expect(clearButton()?.hasAttribute("disabled")).toBe(true);
  expect(clearButton()?.getAttribute("title")).toBe(READ_ONLY_HINT);

  for (const me of [
    { caller, level: "act" },
    { caller: { kind: "local" }, level: "admin" },
  ] satisfies AccessMe[]) {
    await renderSection([limited], true, me);
    expect(clearButton()?.hasAttribute("disabled")).toBe(false);
    expect(clearButton()?.getAttribute("title")).toBe("Clear the recorded usage limit");
  }
});
