/**
 * The inbox's Suggestions section: rows, expanding, Dismiss with Undo, Delegate,
 * Discuss, failed and already handled actions, focus, access levels and the demo.
 */

import { afterEach, expect, test } from "bun:test";
import { act, createElement } from "react";

import {
  flush,
  NotificationHarness,
} from "@/components/notifications/notification-fixtures.test-helpers";
import { requestSuggestionsFocus } from "@/components/overview/focus";
import { AccessProvider } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import type { OpenRunSuggestion, OpenSuggestionsResponse } from "@/lib/api-suggestions";
import { onOpenAssistant } from "@/lib/assistant-bus";
import type { AssistantOpenRequest } from "@/lib/assistant-bus";
import { InboxView } from "@/views/InboxView";

let page: NotificationHarness;
const demo = import.meta.env.VITE_DASHBOARD_DEMO;

afterEach(async () => {
  import.meta.env.VITE_DASHBOARD_DEMO = demo;
  await page.close();
});

function suggestion(runId: number, title: string): OpenRunSuggestion {
  return {
    runId,
    id: `${runId}-0`,
    kind: "config",
    title,
    body: "Evidence.",
    repo: "acme/web",
    status: "open",
    automationId: "nightly-audit",
    startedAt: Date.now() - 3_600_000,
  };
}

/** Render the inbox with no notifications and the given suggestions answer. */
async function renderInbox(body: OpenSuggestionsResponse): Promise<void> {
  page = new NotificationHarness([]);
  const notifications = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    String(input) === "/api/suggestions"
      ? Response.json(body)
      : notifications(input, init)) as unknown as typeof fetch;
  await page.render(createElement(InboxView));
}

const section = () => page.body.querySelector('[aria-labelledby="inbox-suggestions-heading"]');

test("lists open suggestions under an empty list, linking each to its run", async () => {
  await renderInbox({
    suggestions: [suggestion(37, "Tighten the schedule"), suggestion(12, "Add a test")],
    total: 2,
  });
  expect(page.body.textContent).toContain("Nothing needs you");
  expect(section()?.textContent).toContain("Suggestions (2)");
  const links = [...(section()?.querySelectorAll("a") ?? [])];
  expect(links.map((link) => link.getAttribute("href"))).toEqual(["#/runs/37", "#/runs/12"]);
  expect(links.map((link) => link.textContent)).toEqual(["Run #37", "Run #12"]);
  const rows = [...(section()?.querySelectorAll("li") ?? [])];
  for (const text of ["Tighten the schedule", "Config", "acme/web", "nightly-audit", "1h"]) {
    expect(rows[0]?.textContent).toContain(text);
  }
  expect(section()?.textContent).not.toContain("not shown");

  await page.click(page.button("All"));
  expect(section()).not.toBeNull();
  await page.click(page.button("Activity"));
  expect(section()).toBeNull();
});

test("takes focus when arriving from the overview", async () => {
  requestSuggestionsFocus();
  await renderInbox({ suggestions: [suggestion(37, "Tighten the schedule")], total: 1 });
  expect(page.window.document.activeElement?.id).toBe("inbox-suggestions-heading");
});

test("says how many suggestions are not shown", async () => {
  await renderInbox({ suggestions: [suggestion(37, "Tighten the schedule")], total: 4 });
  expect(section()?.textContent).toContain("Suggestions (4)");
  expect(section()?.textContent).toContain("3 more open suggestions are not shown.");
});

test("renders nothing when there are none", async () => {
  await renderInbox({ suggestions: [], total: 0 });
  expect(section()).toBeNull();
  expect(page.body.textContent).not.toContain("Suggestions");
});

/** A tiny suggestions server: the open list, dismiss/reopen, and task creation. */
class SuggestionServer {
  open: OpenRunSuggestion[];
  posts: { url: string; body: unknown }[] = [];
  /** Answers every write with this error while set. */
  failure: { status: number; error: string } | null = null;
  private readonly all: OpenRunSuggestion[];

  constructor(suggestions: OpenRunSuggestion[]) {
    this.all = suggestions;
    this.open = suggestions;
  }

  answer(url: string, init?: RequestInit): Response | null {
    if (url === "/api/suggestions") {
      return Response.json({ suggestions: this.open, total: this.open.length });
    }
    if (url === "/api/workspace") {
      return Response.json({
        status: "ok",
        config: { repos: [{ name: "acme/api" }, { name: "acme/web" }], teams: [] },
      });
    }
    const status = /^\/api\/runs\/\d+\/suggestions\/([^/]+)\/(dismiss|reopen)$/.exec(url);
    if (init?.method !== "POST" || (!status && url !== "/api/tasks")) return null;
    const body = JSON.parse(String(init.body)) as { suggestionId?: string };
    this.posts.push({ url, body });
    if (this.failure) {
      return Response.json({ error: this.failure.error }, { status: this.failure.status });
    }
    const id = status?.[1] ?? body.suggestionId;
    const isOpen = (item: OpenRunSuggestion) =>
      item.id === id ? status?.[2] === "reopen" : this.open.includes(item);
    this.open = this.all.filter(isOpen);
    if (status) return Response.json({ suggestion: {} });
    return Response.json(
      { id: 9, taskKey: "local-9", repo: "acme/web", status: "pending", deduplicated: false },
      { status: 201 },
    );
  }
}

const task = (runId: number, title: string): OpenRunSuggestion => ({
  ...suggestion(runId, title),
  kind: "task",
  body: "Start in `retry.test.ts`.",
});

async function serve(
  suggestions: OpenRunSuggestion[],
  level: AccessLevel = "admin",
): Promise<SuggestionServer> {
  const server = new SuggestionServer(suggestions);
  page = new NotificationHarness([]);
  const notifications = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    server.answer(String(input), init) ?? notifications(input, init)) as unknown as typeof fetch;
  const me = { caller: { kind: "local" as const }, level };
  await page.render(createElement(AccessProvider, { value: me }, createElement(InboxView)));
  return server;
}

const row = (runId: number) =>
  page.body.querySelector(`[data-suggestion-key="${runId}/${runId}-0"]`) as HTMLElement;
const toggle = (runId: number) => row(runId).querySelector("[aria-expanded]") as HTMLElement;
const labels = (runId: number) =>
  [...row(runId).querySelectorAll("button:not([aria-expanded])")].map((el) => el.textContent);
const notice = () => page.body.querySelector('[data-slot="inbox-suggestion-notice"]');

/** Focus a button the way a keyboard user reaches it, then press it. */
async function press(element: HTMLElement): Promise<void> {
  element.focus();
  await page.click(element);
}

/** Run every interval {@link captureIntervals} caught, as the next poll would. */
async function poll(): Promise<void> {
  await act(async () => {
    for (const tick of ticks) tick();
    await flush();
  });
}
let ticks: (() => void)[] = [];
const realSetInterval = globalThis.setInterval;
function captureIntervals(): void {
  ticks = [];
  globalThis.setInterval = ((tick: () => void) => {
    ticks.push(tick);
    return 0;
  }) as unknown as typeof setInterval;
}
afterEach(() => {
  globalThis.setInterval = realSetInterval;
});

test("a row expands to its Markdown and stays expanded while the list polls", async () => {
  captureIntervals();
  const server = await serve([task(37, "Fix the retry test"), task(12, "Add a test")]);
  expect(toggle(37).getAttribute("aria-expanded")).toBe("false");
  expect(row(37).textContent).not.toContain("Start in");

  await press(toggle(37));
  expect(toggle(37).getAttribute("aria-expanded")).toBe("true");
  expect(row(37).querySelector("code")?.textContent).toBe("retry.test.ts");
  expect(labels(37)).toEqual(["Delegate", "Discuss", "Dismiss"]);

  server.open = [task(40, "Newer one"), ...server.open.map((item) => ({ ...item }))];
  await poll();
  expect(row(40)).not.toBeNull();
  expect(toggle(37).getAttribute("aria-expanded")).toBe("true");
  expect(toggle(12).getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle(37));
});

test("Dismiss removes the row, updates the count and focuses the next row; Undo reopens it", async () => {
  const server = await serve([task(37, "First"), task(12, "Second")]);
  await press(toggle(37));
  await press(page.button("Dismiss", row(37)));
  expect(server.posts.map((post) => post.url)).toEqual(["/api/runs/37/suggestions/37-0/dismiss"]);
  expect(row(37)).toBeNull();
  expect(section()?.textContent).toContain("Suggestions (1)");
  expect(notice()?.textContent).toContain("Dismissed “First”.");
  expect(document.activeElement).toBe(toggle(12));

  await press(page.button("Undo"));
  expect(server.posts.at(-1)?.url).toBe("/api/runs/37/suggestions/37-0/reopen");
  expect(section()?.textContent).toContain("Suggestions (2)");
  expect(document.activeElement).toBe(toggle(37));
  expect(notice()?.textContent).toContain("Reopened “First”.");
});

test("dismissing the last row focuses the heading and keeps Undo until it is closed", async () => {
  await serve([task(37, "Only one")]);
  await press(toggle(37));
  await press(page.button("Dismiss", row(37)));
  expect(section()?.textContent).toContain("Suggestions (0)");
  expect(document.activeElement?.id).toBe("inbox-suggestions-heading");
  expect(page.button("Undo")).toBeDefined();
  await press(page.button("Close message"));
  expect(section()).toBeNull();
});

test("Delegate opens the prefilled dialog, links the run and suggestion, and names the task", async () => {
  const server = await serve([task(37, "First"), task(12, "Second")]);
  await press(toggle(37));
  await press(page.button("Delegate", row(37)));
  const value = (id: string) => (page.body.querySelector(id) as HTMLInputElement).value;
  expect(value("#new-task-title")).toBe("First");
  expect(value("#new-task-body")).toBe("Start in `retry.test.ts`.");

  await press(page.button("Enqueue task"));
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0]).toMatchObject({
    url: "/api/tasks",
    body: { repo: "acme/web", title: "First", parentRunId: 37, suggestionId: "37-0" },
  });
  expect(page.body.querySelector("[role=dialog]")).toBeNull();
  expect(row(37)).toBeNull();
  expect(notice()?.textContent).toContain("Queued local-9 for acme/web.");
  expect(section()?.textContent).toContain("Suggestions (1)");
  expect(document.activeElement).toBe(toggle(12));
});

test("cancelling Delegate queues nothing and returns focus to the button", async () => {
  const server = await serve([task(37, "First")]);
  await press(toggle(37));
  const delegate = page.button("Delegate", row(37));
  await press(delegate);
  await press(page.button("Cancel"));
  expect(server.posts).toHaveLength(0);
  expect(document.activeElement).toBe(delegate);
});

test("the Delegate form stays open when a poll removes its row, and shows the refusal", async () => {
  captureIntervals();
  const server = await serve([task(37, "First")]);
  await press(toggle(37));
  await press(page.button("Delegate", row(37)));
  server.open = [];
  server.failure = { status: 409, error: "suggestion 37-0 was already delegated as local-3" };
  await poll();
  expect(section()).toBeNull();
  await press(page.button("Enqueue task"));
  expect(page.body.textContent).toContain("already delegated as local-3");
  expect(notice()).toBeNull();
});

test("an already handled suggestion shows the server's message and leaves on the next poll", async () => {
  captureIntervals();
  const server = await serve([task(37, "First"), task(12, "Second")]);
  await press(toggle(37));
  server.failure = { status: 409, error: "this suggestion was already delegated as a task" };
  await press(page.button("Dismiss", row(37)));
  expect(row(37).querySelector("[role=alert]")?.textContent).toContain("already delegated");
  expect(row(12).querySelector("[role=alert]")).toBeNull();
  expect(notice()).toBeNull();

  server.open = server.open.filter((item) => item.runId !== 37);
  await poll();
  expect(row(37)).toBeNull();
  expect(row(12)).not.toBeNull();
});

test("a failed Dismiss keeps the row, and a failed Undo keeps Undo", async () => {
  const server = await serve([task(37, "First")]);
  await press(toggle(37));
  server.failure = { status: 500, error: "database is locked" };
  await press(page.button("Dismiss", row(37)));
  expect(row(37).textContent).toContain("database is locked");
  expect(section()?.textContent).toContain("Suggestions (1)");

  server.failure = null;
  await press(page.button("Dismiss", row(37)));
  server.failure = { status: 500, error: "database is locked" };
  await press(page.button("Undo"));
  expect(notice()?.textContent).toContain("database is locked");
  expect(page.button("Undo")).toBeDefined();
});

test("Discuss opens a run chat, or the workspace assistant for a config suggestion", async () => {
  await serve([task(37, "First"), suggestion(12, "Tighten the schedule")]);
  const opened: AssistantOpenRequest[] = [];
  const stop = onOpenAssistant((request) => opened.push(request));
  for (const runId of [37, 12]) {
    await press(toggle(runId));
    await press(page.button("Discuss", row(runId)));
  }
  stop();
  expect(opened).toMatchObject([
    { kind: "ask", context: { kind: "run", runId: 37 } },
    { kind: "workspace", pageContext: { kind: "run", runId: 12 } },
  ]);
});

test("act may not discuss config; read and the demo expand rows without actions", async () => {
  const list = [task(37, "First"), suggestion(12, "Tighten the schedule")];
  await serve(list, "act");
  await press(toggle(12));
  expect(labels(12)).toEqual(["Discuss", "Dismiss"]);
  expect((page.button("Discuss", row(12)) as HTMLButtonElement).disabled).toBe(true);
  await page.close();

  await serve(list, "read");
  await press(toggle(37));
  expect(row(37).textContent).toContain("Start in");
  expect(labels(37)).toEqual([]);
  await page.close();

  import.meta.env.VITE_DASHBOARD_DEMO = "1";
  await serve(list);
  await press(toggle(37));
  expect(row(37).textContent).toContain("Start in");
  expect(labels(37)).toEqual([]);
});
