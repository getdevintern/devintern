import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import { App } from "@/App";
import { SEARCH_DEBOUNCE_MS } from "@/components/RunSearchField";

/** The runs list as App drives it: filters and page come from and go to the hash. */

const TOTAL = 51;
const realFetch = globalThis.fetch;
/** DOM globals React, Radix, and the app read; taken from the test window. */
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
  "getComputedStyle",
] as const;
const GLOBALS = ["window", ...DOM_GLOBALS, "IS_REACT_ACT_ENVIRONMENT"] as const;
const realGlobals = GLOBALS.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

let dom: Window;
let root: Root;
let container: HTMLElement;
let runsRequests: string[];

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function open(hash: string): Promise<void> {
  dom = new Window({ url: `http://localhost:4400/${hash}` });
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
  container = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(container as never);
  root = createRoot(container);
  await act(async () => root.render(createElement(App)));
  await flush();
}

/** `TOTAL` runs (none succeeded), paged like the server; everything else is a 404. */
function stubFetch(): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://localhost:4400");
    if (url.pathname !== "/api/runs") return new Response("{}", { status: 404 });
    runsRequests.push(url.search);
    if (url.searchParams.get("status") === "succeeded" || url.searchParams.get("search") === "zz") {
      return Response.json({ runs: [], total: 0 });
    }
    const offset = Number(url.searchParams.get("offset"));
    const length = Math.max(0, Math.min(Number(url.searchParams.get("limit")), TOTAL - offset));
    const runs = Array.from({ length }, (_, index) => ({
      id: offset + index + 1,
      origin: "task",
      status: "failed",
      startedAt: 1_800_000_000_000,
      taskKey: `DEV-${offset + index + 1}`,
    }));
    return Response.json({ runs, total: TOTAL });
  }) as typeof fetch;
}

beforeEach(() => {
  runsRequests = [];
  stubFetch();
});

afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = realFetch;
  GLOBALS.forEach((name, index) => {
    const descriptor = realGlobals[index];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  });
  await dom.happyDOM.close();
});

const pager = (): string => container.querySelector(".runs-pager")?.textContent ?? "";

test("starts from the filters and page in the hash", async () => {
  await open("#/runs?status=failed&origin=task&class=agent&page=2");

  expect(runsRequests[0]).toBe("?limit=25&offset=25&status=failed&origin=task&outcomeClass=agent");
  expect(pager()).toContain("26–50 of 51");
});

test("paging replaces the history entry, and the Runs link clears the list", async () => {
  await open("#/runs?status=failed");
  const entries = dom.history.length;

  const next = container.querySelector<HTMLButtonElement>('[aria-label="Next page"]');
  await act(async () => next?.click());
  await flush();

  expect(dom.location.hash).toBe("#/runs?status=failed&page=2");
  expect(dom.history.length).toBe(entries);
  expect(pager()).toContain("26–50 of 51");

  await act(async () => {
    dom.location.hash = "#/runs";
  });
  await flush();

  expect(pager()).toContain("1–25 of 51");
  expect(runsRequests.at(-1)).toBe("?limit=25&offset=0");
});

test("a page past the end shows the last page", async () => {
  await open("#/runs?status=failed&page=99");

  expect(dom.location.hash).toBe("#/runs?status=failed&page=3");
  expect(pager()).toContain("51–51 of 51");
  expect(container.textContent).not.toContain("No runs yet");
});

test("a new query's page is not judged against the previous total", async () => {
  await open("#/runs?status=succeeded");

  await act(async () => {
    dom.location.hash = "#/runs?status=failed&page=3";
  });
  await flush();

  expect(dom.location.hash).toBe("#/runs?status=failed&page=3");
  expect(pager()).toContain("51–51 of 51");
});

const searchInput = (): HTMLInputElement => {
  const input = container.querySelector<HTMLInputElement>('.runs-search input[type="search"]');
  if (!input) throw new Error("no search field");
  return input;
};

function fire(target: Element, type: string): void {
  target.dispatchEvent(new dom.Event(type, { bubbles: true }) as unknown as Event);
}

/**
 * Type into the search field, leaving it focused. React DOM is first loaded
 * without a `window` here, so it uses its legacy input polyfill: it wants
 * `attachEvent`, a focus, and a key event after the value changes.
 */
async function type(value: string): Promise<void> {
  const input = searchInput();
  const legacy = input as unknown as Record<string, unknown>;
  legacy.attachEvent ??= () => {};
  legacy.detachEvent ??= () => {};
  const setValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    fire(input, "focusin");
    setValue?.call(input, value);
    fire(input, "input");
    fire(input, "keyup");
  });
}

async function pause(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50));
  });
  await flush();
}

async function click(target: Element | null | undefined): Promise<void> {
  if (!target) throw new Error("nothing to click");
  await act(async () => (target as HTMLElement).click());
  await flush();
}

const buttonNamed = (name: string): Element | undefined =>
  [...container.querySelectorAll("button")].find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  );

test("the search field has a label", async () => {
  await open("#/runs");

  const label = container.querySelector(".runs-search label");
  expect(label?.textContent).toBe("Search");
  expect(label?.getAttribute("for")).toBe(searchInput().id);
});

test("typing searches once after a pause, from page 1, in the same history entry", async () => {
  await open("#/runs?status=failed&page=2");
  const entries = dom.history.length;
  const input = searchInput();
  input.focus();

  for (const value of ["D", "DE", "DEV-7 "]) await type(value);
  expect(runsRequests).toHaveLength(1);
  expect(dom.location.hash).toBe("#/runs?status=failed&page=2");

  await pause();
  expect(runsRequests.slice(1)).toEqual(["?limit=25&offset=0&status=failed&search=DEV-7"]);
  expect(dom.location.hash).toBe("#/runs?status=failed&q=DEV-7");
  expect(dom.history.length).toBe(entries);
  // The field is the same element, still focused, with the text as typed.
  expect(searchInput()).toBe(input);
  expect(dom.document.activeElement).toBe(input as never);
  expect(input.value).toBe("DEV-7 ");
});

test("Enter searches at once", async () => {
  await open("#/runs");
  await type("DEV-7");
  await act(async () => {
    const event = new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    searchInput().dispatchEvent(event as unknown as Event);
  });
  expect(dom.location.hash).toBe("#/runs?q=DEV-7");
});

test("leaving the field searches at once, so opening a run keeps the term", async () => {
  await open("#/runs");
  await type("DEV-7");
  await act(async () => fire(searchInput(), "focusout"));
  expect(dom.location.hash).toBe("#/runs?q=DEV-7");
});

test("the clear button drops the term, keeps the filters, and refocuses the field", async () => {
  await open("#/runs?status=failed&q=DEV-7");
  expect(searchInput().value).toBe("DEV-7");

  await click(buttonNamed("Clear search"));

  expect(dom.location.hash).toBe("#/runs?status=failed");
  expect(searchInput().value).toBe("");
  expect(dom.document.activeElement).toBe(searchInput() as never);
});

test("a search without results says so and clears the search and filters", async () => {
  await open("#/runs?origin=task&q=zz");
  expect(container.textContent).toContain("No matching runs");
  expect(container.textContent).toContain("Nothing matches “zz” with these filters.");
  expect(container.textContent).not.toContain("No runs yet");

  await click(buttonNamed("Clear search and filters"));

  expect(dom.location.hash).toBe("#/runs");
  expect(searchInput().value).toBe("");
  expect(pager()).toContain("1–25 of 51");
});

test("filters without results do not claim there are no runs", async () => {
  await open("#/runs?status=succeeded");
  expect(container.textContent).toContain("No run matches these filters.");
  expect(container.textContent).not.toContain("No runs yet");
  expect(buttonNamed("Clear filters")).toBeDefined();
});

test("Back from a run restores the search term", async () => {
  await open("#/runs");
  await type("DEV-7");
  await pause();
  await click(buttonNamed("Open run DEV-1"));
  expect(dom.location.hash).toBe("#/runs/1");
  expect(container.querySelector(".runs-search")).toBeNull();

  await act(async () => dom.history.back());
  await flush();

  expect(dom.location.hash).toBe("#/runs?q=DEV-7");
  expect(searchInput().value).toBe("DEV-7");
  expect(runsRequests.at(-1)).toBe("?limit=25&offset=0&search=DEV-7");
});
