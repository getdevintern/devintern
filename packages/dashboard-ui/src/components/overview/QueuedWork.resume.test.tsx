/**
 * Click-through tests for the "Recently cancelled" rows' Resume action in a
 * real DOM: Details fetches the task, Resume appears only for a resumable
 * task, and the POST's success or refusal is shown under the row.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import { QueuedWork } from "@/components/overview/QueuedWork";
import { QUEUE_CHANGED_EVENT } from "@/lib/api";
import type { CancelledTaskItem, QueuedWorkItem } from "@/lib/api";
import type { TaskDetails } from "@/lib/api-tasks";

const NOW = new Date(2026, 10, 18, 12, 0, 0).getTime();
const realFetch = globalThis.fetch;

let domWindow: Window;
let root: Root;
let container: HTMLElement;
let fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
let queueChangedEvents = 0;

const cancelled: CancelledTaskItem = {
  id: "ad-hoc:9",
  taskKey: "local-fix-login",
  title: "Fix the login redirect",
  repo: "acme/web",
  createdAt: NOW - 3_600_000,
  cancelledAt: NOW - 60_000,
  cancelledBy: "dashboard",
};

function details(overrides: Partial<TaskDetails> = {}): TaskDetails {
  return {
    taskKey: "local-fix-login",
    status: "cancelled",
    title: "Fix the login redirect",
    body: "The redirect drops the query string.",
    repo: "acme/web",
    editCount: 0,
    resumable: true,
    resumableReason: "branch feature/fix-login has commits",
    dependsOn: [],
    runs: [],
    ...overrides,
  };
}

/** Route GET task details and POST resume to canned responses. */
function stubFetch(
  taskDetails: TaskDetails | null,
  resume: { status: number; payload?: unknown; raw?: string } = { status: 200, payload: {} },
): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    fetchCalls.push({ url: String(url), method, body: init?.body as string | undefined });
    if (method === "POST") {
      return new Response(resume.raw ?? JSON.stringify(resume.payload), { status: resume.status });
    }
    if (!taskDetails) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(taskDetails), { status: 200 });
  }) as unknown as typeof fetch;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function renderQueue(items: QueuedWorkItem[], recent: CancelledTaskItem[]): Promise<void> {
  await act(async () => {
    root.render(
      createElement(QueuedWork, { items, total: items.length, cancelled: recent, now: NOW }),
    );
    await flush();
  });
}

function cancelledRow(): Element | null {
  return container.querySelector(".aq-cancelled-row");
}

function button(scope: Element | null, label: string): Element | undefined {
  return [...(scope?.querySelectorAll("button") ?? [])].find(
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

test("pending rows offer no Resume; a cancelled row fetches nothing until Details", async () => {
  stubFetch(details());
  const pending: QueuedWorkItem = {
    id: "ad-hoc:1",
    kind: "ad-hoc",
    title: "Pending task",
    taskKey: "local-pending",
    repo: "acme/web",
    createdAt: NOW - 60_000,
  };
  const running: QueuedWorkItem = {
    ...pending,
    id: "ad-hoc:2",
    title: "Running task",
    taskKey: "local-running",
    cancelling: true,
  };
  await renderQueue([pending, running], [cancelled]);

  for (const row of container.querySelectorAll(".aq-item")) {
    expect(button(row, "Resume")).toBeUndefined();
  }
  expect(button(cancelledRow(), "Resume")).toBeUndefined();
  expect(fetchCalls).toEqual([]);
});

test("Details on a resumable task shows its reason and a Resume action", async () => {
  stubFetch(details());
  await renderQueue([], [cancelled]);

  await click(button(cancelledRow(), "Details"));

  expect(fetchCalls).toEqual([{ url: "/api/tasks/local-fix-login", method: "GET" }]);
  expect(cancelledRow()?.textContent).toContain(
    "Resumable: yes (branch feature/fix-login has commits)",
  );
  const resume = button(cancelledRow(), "Resume");
  expect(resume?.getAttribute("title")).toBe("branch feature/fix-login has commits");
  expect(button(cancelledRow(), "Hide details")).toBeDefined();
});

test("a task that is not resumable gets no Resume action", async () => {
  stubFetch(details({ resumable: false, resumableReason: "no branch was pushed" }));
  await renderQueue([], [cancelled]);

  await click(button(cancelledRow(), "Details"));

  expect(cancelledRow()?.textContent).toContain("Resumable: no (no branch was pushed)");
  expect(button(cancelledRow(), "Resume")).toBeUndefined();
});

test("task details that cannot be loaded offer no Resume", async () => {
  stubFetch(null);
  await renderQueue([], [cancelled]);

  await click(button(cancelledRow(), "Details"));

  expect(cancelledRow()?.textContent).toContain("Loading details…");
  expect(button(cancelledRow(), "Resume")).toBeUndefined();
});

test("Resume posts to the task's resume endpoint, confirms, and refreshes the queue", async () => {
  stubFetch(details(), { status: 200, payload: { status: "pending" } });
  await renderQueue([], [cancelled]);
  await click(button(cancelledRow(), "Details"));
  fetchCalls = [];

  await click(button(cancelledRow(), "Resume"));

  expect(fetchCalls).toEqual([
    { url: "/api/tasks/local-fix-login/resume", method: "POST", body: "{}" },
  ]);
  expect(cancelledRow()?.textContent).toContain(
    "Re-queued; the worker resumes this branch on its next poll.",
  );
  expect(queueChangedEvents).toBe(1);
});

test("a refused resume shows the server's error and does not refresh the queue", async () => {
  stubFetch(details(), { status: 409, payload: { error: "local-fix-login is already pending" } });
  await renderQueue([], [cancelled]);
  await click(button(cancelledRow(), "Details"));

  await click(button(cancelledRow(), "Resume"));

  expect(cancelledRow()?.textContent).toContain("local-fix-login is already pending");
  expect(cancelledRow()?.textContent).not.toContain("Re-queued");
  expect(queueChangedEvents).toBe(0);
  // The action stays available to try again.
  expect(button(cancelledRow(), "Resume")).toBeDefined();
});

test("a refusal without a JSON error falls back to the HTTP status", async () => {
  stubFetch(details(), { status: 500, raw: "Internal Server Error" });
  await renderQueue([], [cancelled]);
  await click(button(cancelledRow(), "Details"));

  await click(button(cancelledRow(), "Resume"));

  expect(cancelledRow()?.textContent).toContain("HTTP 500");
  expect(queueChangedEvents).toBe(0);
});

test("a delegated task's details link back to the run it came from", async () => {
  stubFetch(details({ parentRunId: 871 }));
  await renderQueue([], [cancelled]);
  await click(button(cancelledRow(), "Details"));
  const link = cancelledRow()?.querySelector('a[href="#/runs/871"]');
  expect(link?.textContent).toContain("From run #871");
});

test("a task without a source run shows no run link", async () => {
  stubFetch(details());
  await renderQueue([], [cancelled]);
  await click(button(cancelledRow(), "Details"));
  expect(cancelledRow()?.querySelector('a[href^="#/runs/"]')).toBeNull();
});
