import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import { App } from "@/App";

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
    if (url.searchParams.get("status") === "succeeded") {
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
