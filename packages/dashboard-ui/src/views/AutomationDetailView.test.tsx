import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import type { AutomationSchedule } from "@/lib/api";
import { AutomationDetailView } from "@/views/AutomationDetailView";

const DOM_GLOBALS = [
  "document",
  "navigator",
  "history",
  "Node",
  "Element",
  "HTMLElement",
  "DocumentFragment",
  "MutationObserver",
] as const;
const GLOBALS = ["window", ...DOM_GLOBALS, "IS_REACT_ACT_ENVIRONMENT"] as const;
const realGlobals = GLOBALS.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
const realFetch = globalThis.fetch;

let dom: Window;
let root: Root;

async function open(job: Partial<AutomationSchedule> & { id: string }): Promise<HTMLElement> {
  dom = new Window({ url: "http://localhost:4400/" });
  const values: Record<string, unknown> = { window: dom, IS_REACT_ACT_ENVIRONMENT: true };
  for (const name of DOM_GLOBALS) values[name] = (dom as unknown as Record<string, unknown>)[name];
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      value: values[name],
      configurable: true,
      writable: true,
    });
  }
  globalThis.fetch = (async (input: string | URL | Request) => {
    const { pathname } = new URL(String(input), "http://localhost:4400");
    if (pathname === "/api/automations") {
      return Response.json({ automations: [{ enabled: true, prompt: "Work.", ...job }] });
    }
    if (pathname === "/api/runs") return Response.json({ runs: [], total: 0 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const container = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(container as never);
  root = createRoot(container);
  await act(async () => root.render(createElement(AutomationDetailView, { automationId: job.id })));
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toContain("Recent runs");
  return container;
}

function allRunsHref(container: HTMLElement): string | null | undefined {
  return [...container.querySelectorAll("a")]
    .find((link) => link.textContent === "All runs")
    ?.getAttribute("href");
}

afterEach(async () => {
  await act(async () => root.unmount());
  await dom.happyDOM.close();
  globalThis.fetch = realFetch;
  GLOBALS.forEach((name, index) => {
    const descriptor = realGlobals[index];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
});

test("Recent runs links to all runs of the automation", async () => {
  expect(allRunsHref(await open({ id: "docs-drift" }))).toBe("#/runs?q=docs-drift");
});

test("an estimation sweep links by the id its runs carry, not its namespaced job id", async () => {
  const job = { id: "estimation:sizes", kind: "estimation" as const, title: "sizes" };
  expect(allRunsHref(await open(job))).toBe("#/runs?q=sizes");
});

test("a job without an automation id has no such link", async () => {
  const job = { id: "workspace:auto-merge", kind: "auto_merge" as const };
  expect(allRunsHref(await open(job))).toBeUndefined();
});
