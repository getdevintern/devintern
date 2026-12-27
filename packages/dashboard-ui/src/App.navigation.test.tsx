import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import { App } from "@/App";
import { HARNESS_SECTION_ID, queuedItemDomId } from "@/components/overview/focus";
import type { QueuedWorkItem, QueuedWorkResponse, WorkerResponse } from "@/lib/api";
import type { OverviewResponse } from "@/lib/api-overview";
import { RESTORE_LIMIT_MS, ScrollMemory } from "@/lib/scroll-memory";

/**
 * Scroll position and browser title across Back, Forward, and links.
 * happy-dom has no layout, so `resizePage` stands in for content arriving.
 */

const realFetch = globalThis.fetch;
const DOM_GLOBALS = [
  "document",
  "navigator",
  "history",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLFormElement",
  "DocumentFragment",
  "MutationObserver",
  "ResizeObserver",
  "getComputedStyle",
] as const;
const GLOBALS = ["window", ...DOM_GLOBALS, "IS_REACT_ACT_ENVIRONMENT"] as const;
const realGlobals = GLOBALS.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

let dom: Window;
let root: Root | null;
/** The furthest the page can scroll. */
let maxScroll: number;
let scrollY: number;
let resizeCallbacks: Set<() => void>;
let followingLink: boolean;
/** API bodies by path; any other request gets a 404. */
let responses: Record<string, unknown>;

/** Change the page's height the way a browser does: cut the position, then notify. */
function resizePage(max: number): void {
  maxScroll = max;
  scrollY = Math.min(scrollY, max);
  for (const callback of resizeCallbacks) callback();
}

class FakeResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe(): void {
    resizeCallbacks.add(this.callback);
  }
  disconnect(): void {
    resizeCallbacks.delete(this.callback);
  }
}

beforeEach(() => {
  root = null;
  maxScroll = 5000;
  scrollY = 0;
  resizeCallbacks = new Set();
  dom = new Window({ url: "http://localhost:4400/#/logs" });
  // A browser gives an entry opened by a link no state; happy-dom copies the last one.
  followingLink = false;
  dom.addEventListener("hashchange", () => {
    if (followingLink) dom.history.replaceState(null, "");
    followingLink = false;
  });
  Object.defineProperty(dom, "scrollY", { get: () => scrollY, configurable: true });
  Object.defineProperty(dom, "scrollTo", {
    value: ({ top }: { top: number }) => {
      scrollY = Math.min(top, maxScroll);
    },
    configurable: true,
  });
  Object.defineProperty(dom, "ResizeObserver", { value: FakeResizeObserver, configurable: true });
  const values: Record<string, unknown> = { window: dom, IS_REACT_ACT_ENVIRONMENT: true };
  for (const name of DOM_GLOBALS) values[name] = (dom as unknown as Record<string, unknown>)[name];
  values.getComputedStyle = dom.getComputedStyle.bind(dom);
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      value: values[name],
      configurable: true,
      writable: true,
    });
  }
  responses = { "/api/runs": { runs: [], total: 0 } };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const body = responses[String(input).split("?")[0] ?? ""];
    return body ? Response.json(body) : new Response("{}", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  jest.useRealTimers();
  await act(async () => root?.unmount());
  globalThis.fetch = realFetch;
  GLOBALS.forEach((name, index) => {
    const descriptor = realGlobals[index];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  });
  await dom.happyDOM.close();
});

async function navigate(change: () => void): Promise<void> {
  await act(async () => {
    change();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openApp(): Promise<void> {
  const container = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(container as never);
  const created = createRoot(container);
  root = created;
  await navigate(() => created.render(createElement(App)));
}

const link = (hash: string) =>
  navigate(() => {
    followingLink = true;
    dom.location.hash = hash;
  });
const back = () => navigate(() => dom.history.back());
const forward = () => navigate(() => dom.history.forward());

/** Leave the logs page at 1200 and come back to it while it is still short. */
async function returnToShortPage(): Promise<void> {
  await openApp();
  scrollY = 1200;
  await link("#/workspace");
  maxScroll = 100;
  await back();
}

test("Back returns to the position once late data makes the page tall enough", async () => {
  await returnToShortPage();
  expect(scrollY).toBe(100);
  resizePage(3000);
  expect(scrollY).toBe(1200);
});

test("late content that shifts a page already tall enough does not move it", async () => {
  await openApp();
  scrollY = 1200;
  await link("#/workspace");
  await back();
  expect(scrollY).toBe(1200);
  scrollY = 1370; // the browser's scroll anchoring
  resizePage(4000);
  expect(scrollY).toBe(1200);
});

test.each(["wheel", "touchstart", "pointerdown", "keydown"])(
  "%s stops the restoration",
  async (type) => {
    await returnToShortPage();
    dom.dispatchEvent(new dom.Event(type));
    resizePage(3000);
    expect(scrollY).toBe(100);
    expect(resizeCallbacks.size).toBe(0);
  },
);

test("a list that became shorter ends at its new bottom", async () => {
  await returnToShortPage();
  resizePage(700);
  expect(scrollY).toBe(700);
});

test("a link opens the page at the top, and Forward returns to its position", async () => {
  await openApp();
  scrollY = 1200;
  await link("#/workspace");
  expect(scrollY).toBe(0);
  expect(resizeCallbacks.size).toBe(0);

  scrollY = 340;
  await back();
  expect(scrollY).toBe(1200);
  await forward();
  expect(scrollY).toBe(340);
});

test("two visits to one URL keep separate positions", async () => {
  await openApp();
  scrollY = 1200;
  await link("#/workspace");
  await link("#/logs");
  expect(scrollY).toBe(0);
  scrollY = 300;
  await link("#/inbox");

  await back();
  expect(scrollY).toBe(300);
  await back();
  await back();
  expect(scrollY).toBe(1200);
});

test("changing the runs filters keeps the history entry's position", async () => {
  await openApp();
  await link("#/runs?status=failed&page=2");
  const state: unknown = dom.history.state;
  const clear = [...dom.document.querySelectorAll("button")].find((button) =>
    /clear/i.test(button.textContent ?? ""),
  );
  expect(clear).toBeDefined();
  await navigate(() => clear?.click());
  expect(dom.location.hash).toBe("#/runs");
  expect(dom.history.state as unknown).toEqual(state);
  expect(state).not.toBeNull();
});

test("the browser title follows links, Back, and Forward", async () => {
  await openApp();
  expect(dom.document.title).toBe("Worker logs · DevIntern");
  await link("#/runs/162");
  expect(dom.document.title).toBe("Run #162 · DevIntern");
  await back();
  expect(dom.document.title).toBe("Worker logs · DevIntern");
  await forward();
  expect(dom.document.title).toBe("Run #162 · DevIntern");
  await link("#/no-such-page");
  expect(dom.document.title).toBe("Overview · DevIntern");
});

/** Where `scrollIntoView` puts the page: the position of the section a link asks for. */
const SECTION_TOP = 2400;

/** An Overview with a limited harness and a queued task that waits for another queued one. */
function serveOverview(): void {
  const now = Date.now();
  const queued = (id: string, taskKey: string): QueuedWorkItem => ({
    id,
    kind: "ad-hoc",
    title: taskKey,
    taskKey,
    createdAt: now,
  });
  const dependent: QueuedWorkItem = {
    ...queued("ad-hoc:1", "local-dependent"),
    dependsOn: ["local-dependency"],
    dependencyState: "waiting",
    dependencyLinks: [{ key: "local-dependency", status: "pending", queuedItemId: "ad-hoc:2" }],
  };
  responses["/api/queue"] = {
    items: [dependent, queued("ad-hoc:2", "local-dependency")],
    total: 2,
  } satisfies QueuedWorkResponse;
  responses["/api/overview"] = {
    generatedAt: now,
    worker: { status: "running", pid: 1 },
    config: { status: "ok", path: "/w/workspace.toml" },
    capacity: {
      running: 0,
      maxConcurrency: 1,
      slotRuns: 0,
      waiting: 0,
      overCapacity: false,
      perRepo: [],
      unattributed: 0,
      runs: [],
    },
    harnesses: {
      source: "workspace_env",
      entries: [
        {
          name: "codex",
          priority: 0,
          known: true,
          active: false,
          state: "limited",
          limitedUntil: now + 3_600_000,
        },
        { name: "opencode", priority: 1, known: true, active: true, state: "healthy" },
      ],
      active: "opencode",
      allExhausted: false,
      stateAvailable: true,
    },
    trackers: { mode: "none", sources: [] },
  } satisfies OverviewResponse;
  responses["/api/worker"] = {
    worker: { status: "running", pid: 1 },
    queue: {
      pending: 0,
      processing: 0,
      failed: 0,
      injected: { pending: 2, running: 0 },
      retries: { pending: 0, running: 0 },
    },
    agentPrs: { open: 0, closed: 0 },
    schedule: null,
    cursors: [],
    dbPath: "/w/runs.db",
    dbMissing: false,
    queueDbPath: "/w/queue.db",
    queueDbMissing: false,
  } satisfies WorkerResponse;
  Object.defineProperty(dom.HTMLElement.prototype, "scrollIntoView", {
    value: () => {
      scrollY = SECTION_TOP;
    },
    configurable: true,
  });
}

/** Click a link, which must exist, the way a person does: its handler runs, then the hash changes. */
const clickLink = (selector: string) =>
  navigate(() => {
    const anchor = dom.document.querySelector(selector);
    if (!anchor) throw new Error(`No link matches ${selector}`);
    followingLink = true;
    (anchor as unknown as HTMLElement).click();
  });

test.each(["", "#/", "#/no-such-page"])(
  "a dependency link on an Overview opened at '%s' lands on the queued row",
  async (hash) => {
    dom.happyDOM.setURL(`http://localhost:4400/${hash}`);
    serveOverview();
    await openApp();
    scrollY = 446;
    await clickLink('.aq-dep a[href="#/"]');
    expect(dom.location.hash).toBe("#/");
    expect(dom.document.activeElement?.id).toBe(queuedItemDomId("ad-hoc:2"));
    expect(scrollY).toBe(SECTION_TOP);
  },
);

test("Back from a section link on the bare URL returns to the position it left", async () => {
  dom.happyDOM.setURL("http://localhost:4400/");
  serveOverview();
  await openApp();
  await clickLink('.aq-dep a[href="#/"]');
  scrollY = 3100;
  await back();
  expect(dom.location.hash).toBe("");
  expect(scrollY).toBe(SECTION_TOP);
});

test("a section link followed from another page lands on the section", async () => {
  serveOverview();
  await openApp();
  scrollY = 1200;
  await clickLink('a.harness-pill[href="#/"]');
  expect(dom.location.hash).toBe("#/");
  expect(dom.document.activeElement?.id).toBe(HARNESS_SECTION_ID);
  expect(scrollY).toBe(SECTION_TOP);
});

/** The store alone: `arrive` and `rendered` around a changed history state. */
function visit(memory: ScrollMemory, state: unknown): void {
  dom.history.replaceState(state, "");
  memory.arrive();
  memory.rendered();
}

test("gives up after the limit, so polling never moves the page later", () => {
  jest.useFakeTimers();
  const memory = new ScrollMemory();
  memory.stamp();
  const list: unknown = dom.history.state;
  scrollY = 1200;
  visit(memory, null);
  maxScroll = 100;
  visit(memory, list);
  jest.advanceTimersByTime(RESTORE_LIMIT_MS);
  resizePage(3000);
  expect(scrollY).toBe(100);
});

test("leaving before the page was restored keeps the position it was going to", () => {
  const memory = new ScrollMemory();
  memory.stamp();
  const list: unknown = dom.history.state;
  scrollY = 1200;
  visit(memory, null);
  const detail: unknown = dom.history.state;
  maxScroll = 100;
  visit(memory, list);
  visit(memory, detail);
  maxScroll = 3000;
  visit(memory, list);
  expect(scrollY).toBe(1200);
  memory.cancel();
});

test("a link to the page already open keeps its entry's position", () => {
  const memory = new ScrollMemory();
  memory.stamp();
  const list: unknown = dom.history.state;
  dom.history.replaceState(null, "");
  memory.popped();
  expect(dom.history.state as unknown).toEqual(list);
});

test("an entry from before a reload starts at the top", () => {
  const memory = new ScrollMemory();
  memory.stamp();
  scrollY = 1200;
  visit(memory, { scrollKey: "from-an-earlier-load" });
  expect(scrollY).toBe(0);
});
