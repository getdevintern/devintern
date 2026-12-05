/**
 * Run suggestions on the run page: cards, Delegate (prefilled New task
 * dialog that links the run and suggestion), Delegate selected with and
 * without chaining, Discuss (a run page chat with the suggestion quoted, or
 * the workspace assistant for config), Dismiss/Reopen, and read-only callers.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { AccessProvider } from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import type { CreateTaskInput, CreateTaskResult } from "@/lib/api-create-task";
import type { RunRecord } from "@/lib/api";
import type { RunSuggestion } from "@/lib/api-suggestions";
import { onOpenAssistant } from "@/lib/assistant-bus";
import type { AssistantOpenRequest } from "@/lib/assistant-bus";

import {
  delegateSuggestions,
  isBulkDelegable,
  SuggestionsSection,
  suggestionQuote,
} from "./Suggestions";

const ADMIN: AccessMe = { caller: { kind: "local" }, level: "admin" };
const ACT: AccessMe = { caller: { kind: "tailscale", login: "a@x.io", name: "A" }, level: "act" };
const READ: AccessMe = { caller: { kind: "tailscale", login: "r@x.io", name: "R" }, level: "read" };

const RUN: RunRecord = {
  id: 42,
  origin: "scheduled",
  status: "succeeded",
  automationId: "weekly-audit",
  startedAt: 1_800_000_000_000,
};

function suggestion(overrides: Partial<RunSuggestion> = {}): RunSuggestion {
  return {
    runId: 42,
    id: "42-0",
    kind: "task",
    title: "Fix the flaky retry test",
    body: "It fails once in twenty runs.\nStart in `retry.test.ts`.",
    repo: "backend",
    status: "open",
    ...overrides,
  };
}

const SUGGESTIONS: RunSuggestion[] = [
  suggestion(),
  suggestion({ id: "42-1", title: "Second task", body: "Do the second thing.", repo: "web" }),
  suggestion({ id: "42-2", kind: "config", title: "Tighten the policy", repo: undefined }),
  suggestion({ id: "42-3", kind: "note", title: "FYI the cache is cold", repo: undefined }),
  suggestion({ id: "42-4", title: "Done already", status: "delegated", taskKey: "local-done" }),
  suggestion({ id: "42-5", title: "Not now", status: "dismissed" }),
];

const asMe = (me: AccessMe, element: ReactElement) =>
  createElement(AccessProvider, { value: me }, element);
const section = (suggestions: RunSuggestion[] | undefined, me: AccessMe = ACT) =>
  renderToStaticMarkup(
    asMe(me, createElement(SuggestionsSection, { run: RUN, suggestions, onChanged: () => {} })),
  );

describe("suggestion helpers", () => {
  test("quotes the suggestion as a Markdown block quote", () => {
    const quote = suggestionQuote(suggestion());
    expect(quote).toContain("run #42");
    expect(quote).toContain("> **Fix the flaky retry test** (task)");
    expect(quote).toContain("> Start in `retry.test.ts`.");
    expect(quote.endsWith("\n\n")).toBe(true);
  });

  test("only open task suggestions with a repo are delegable in bulk", () => {
    expect(SUGGESTIONS.filter(isBulkDelegable).map((s) => s.id)).toEqual(["42-0", "42-1"]);
  });
});

describe("delegateSuggestions", () => {
  const stub = () => {
    const calls: CreateTaskInput[] = [];
    let failOn: string | undefined;
    const create = async (input: CreateTaskInput): Promise<CreateTaskResult> => {
      calls.push(input);
      if (input.suggestionId === failOn) return { ok: false, error: "boom" };
      return {
        ok: true,
        task: {
          id: calls.length,
          taskKey: `local-${input.suggestionId}`,
          repo: input.repo,
          status: "pending",
          deduplicated: false,
        },
      };
    };
    return { calls, create, failAt: (id: string) => (failOn = id) };
  };
  const items = [suggestion(), suggestion({ id: "42-1", title: "Second", repo: "web" })];

  test("enqueues each task with the run and suggestion, independently by default", async () => {
    const { calls, create } = stub();
    const result = await delegateSuggestions(42, items, { chain: false, create });
    expect(result).toEqual({ taskKeys: ["local-42-0", "local-42-1"] });
    expect(calls.map((c) => [c.parentRunId, c.suggestionId, c.repo, c.after])).toEqual([
      [42, "42-0", "backend", undefined],
      [42, "42-1", "web", undefined],
    ]);
    expect(calls[0]?.idempotencyKey).toBe("dashboard-suggestion-42-42-0");
  });

  test("chains each task after the previous one", async () => {
    const { calls, create } = stub();
    await delegateSuggestions(42, [...items, suggestion({ id: "42-9" })], { chain: true, create });
    expect(calls.map((c) => c.after)).toEqual([undefined, ["local-42-0"], ["local-42-1"]]);
  });

  test("stops at the first failure and reports what was queued", async () => {
    const { calls, create, failAt } = stub();
    failAt("42-1");
    const result = await delegateSuggestions(42, [...items, suggestion({ id: "42-9" })], {
      chain: true,
      create,
    });
    expect(result.taskKeys).toEqual(["local-42-0"]);
    expect(result.error).toContain("Second: boom");
    expect(calls).toHaveLength(2);
  });
});

describe("SuggestionsSection (static)", () => {
  test("renders a card per suggestion with kind, repo, status and a collapsible body", () => {
    const html = section(SUGGESTIONS);
    expect(html).toContain("Suggestions");
    expect(html).toContain("Fix the flaky retry test");
    expect(html).toContain("<details");
    expect(html).toContain("Task");
    expect(html).toContain("Config");
    expect(html).toContain("Note");
    expect(html).toContain("Delegated · local-done");
    expect(html).toContain("Dismissed");
    expect(html).toContain("backend");
  });

  test("renders nothing when there are none", () => {
    expect(section([])).toBe("");
    expect(section(undefined)).toBe("");
  });

  test("a caller with act can delegate, discuss, dismiss and reopen", () => {
    const html = section(SUGGESTIONS);
    expect(html).toContain("Delegate");
    expect(html).toContain("Discuss");
    expect(html).toContain("Dismiss");
    expect(html).toContain("Reopen");
    expect(html).toContain("Delegate selected");
    expect(html).toContain("Run one after another");
    // Delegate only on open task cards: 2 open task cards + the bulk button.
    expect(html.match(/>Delegate</g)?.length ?? 0).toBeLessThanOrEqual(3);
  });

  test("a read-only caller sees the cards without any action", () => {
    const html = section(SUGGESTIONS, READ);
    expect(html).toContain("Fix the flaky retry test");
    expect(html).toContain("Delegated · local-done");
    expect(html).not.toContain("<button");
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain("Delegate selected");
  });
});

describe("SuggestionsSection (interactive)", () => {
  let page: AssistantHarness | undefined;
  let changed = 0;
  let opened: AssistantOpenRequest[] = [];
  let stopListening: (() => void) | undefined;

  afterEach(async () => {
    stopListening?.();
    await page?.close();
    page = undefined;
  });

  const workspace = {
    status: "ok",
    config: { repos: [{ name: "backend" }, { name: "web" }], teams: [] },
  };

  async function mount(
    me: AccessMe,
    suggestions: RunSuggestion[] = SUGGESTIONS,
  ): Promise<AssistantHarness> {
    changed = 0;
    opened = [];
    page = new AssistantHarness((url, init) => {
      if (url === "/api/workspace") return new Response(JSON.stringify(workspace));
      if (url === "/api/tasks" && init?.method === "POST") {
        const { title } = JSON.parse(String(init.body)) as { title: string };
        return new Response(
          JSON.stringify({
            id: 1,
            taskKey: `local-${title.toLowerCase().replace(/\W+/g, "-")}`,
            repo: "backend",
            status: "pending",
            deduplicated: false,
          }),
          { status: 201 },
        );
      }
      if (url.startsWith("/api/runs/")) return new Response("{}", { status: 200 });
      return new Response("{}", { status: 404 });
    });
    stopListening = onOpenAssistant((request) => opened.push(request));
    await page.render(
      asMe(
        me,
        createElement(SuggestionsSection, {
          run: RUN,
          suggestions,
          onChanged: () => {
            changed += 1;
          },
        }),
      ),
    );
    return page;
  }

  const card = (h: AssistantHarness, id: string): Element =>
    h.body.querySelector(`[data-suggestion-id="${id}"]`) as Element;
  const taskPosts = (h: AssistantHarness) =>
    h.calls.filter((call) => call.url === "/api/tasks" && call.method === "POST");

  test("Delegate opens the New task dialog prefilled, and submitting links the run and suggestion", async () => {
    const h = await mount(ACT);
    await h.click(h.button("Delegate", card(h, "42-0")));
    await h.settle();
    const title = h.body.querySelector("#new-task-title") as HTMLInputElement;
    const body = h.body.querySelector("#new-task-body") as HTMLTextAreaElement;
    expect(title.value).toBe("Fix the flaky retry test");
    expect(body.value).toContain("Start in `retry.test.ts`.");

    await h.click(h.button("Enqueue task"));
    await h.settle();
    expect(taskPosts(h)[0]?.body).toMatchObject({
      repo: "backend",
      title: "Fix the flaky retry test",
      parentRunId: 42,
      suggestionId: "42-0",
    });
    expect(changed).toBeGreaterThan(0);
  });

  test("Delegate selected queues the ticked tasks independently, or chained", async () => {
    const h = await mount(ACT);
    const bulk = () => h.button(/^Delegate selected/)!;
    expect(bulk().disabled).toBe(true);
    const tick = (id: string) => h.click(card(h, id).querySelector('input[type="checkbox"]'));

    await tick("42-0");
    await tick("42-1");
    expect(bulk().textContent).toContain("(2)");
    await h.click(bulk());
    await h.settle();
    expect(
      taskPosts(h).map((c) => {
        const input = c.body as CreateTaskInput;
        return [input.suggestionId, input.parentRunId, input.after];
      }),
    ).toEqual([
      ["42-0", 42, undefined],
      ["42-1", 42, undefined],
    ]);
    expect(h.body.textContent).toContain("Queued 2 tasks.");

    h.calls.length = 0;
    await tick("42-0");
    await tick("42-1");
    const chain = [...h.body.querySelectorAll("label")].find((el) =>
      el.textContent?.includes("Run one after another"),
    );
    await h.click(chain?.querySelector("input"));
    await h.click(bulk());
    await h.settle();
    expect(taskPosts(h).map((c) => (c.body as CreateTaskInput).after)).toEqual([
      undefined,
      ["local-fix-the-flaky-retry-test"],
    ]);
    expect(h.body.textContent).toContain("Queued 2 tasks in order.");
  });

  test("Discuss on a task opens a run page chat with the suggestion quoted", async () => {
    const h = await mount(ACT);
    await h.click(h.button("Discuss", card(h, "42-0")));
    expect(opened).toHaveLength(1);
    const request = opened[0]!;
    if (request.kind !== "ask") throw new Error("expected an ask request");
    expect(request.context).toMatchObject({ kind: "run", runId: 42 });
    expect(request.draft).toContain("> **Fix the flaky retry test** (task)");
  });

  test("Discuss on a config suggestion opens the workspace assistant about the run", async () => {
    const h = await mount(ADMIN);
    await h.click(h.button("Discuss", card(h, "42-2")));
    const request = opened[0]!;
    if (request.kind !== "workspace") throw new Error("expected a workspace request");
    expect(request.pageContext).toMatchObject({ kind: "run", runId: 42 });
    expect(request.draft).toContain("Tighten the policy");
  });

  test("config suggestions have Discuss only, disabled below admin", async () => {
    const h = await mount(ACT);
    const labels = [...card(h, "42-2").querySelectorAll("button")].map((el) =>
      el.textContent?.trim(),
    );
    expect(labels).toContain("Discuss");
    expect(labels).not.toContain("Delegate");
    expect(h.button("Discuss", card(h, "42-2"))?.disabled).toBe(true);
    expect(card(h, "42-2").querySelector('input[type="checkbox"]')).toBeNull();
  });

  test("Dismiss and Reopen post the status and reload the run", async () => {
    const h = await mount(ACT);
    await h.click(h.button("Dismiss", card(h, "42-0")));
    await h.click(h.button("Reopen", card(h, "42-5")));
    expect(h.writes().map((call) => call.url)).toEqual([
      "/api/runs/42/suggestions/42-0/dismiss",
      "/api/runs/42/suggestions/42-5/reopen",
    ]);
    expect(changed).toBe(2);
  });

  test("a read-only caller gets no buttons or checkboxes", async () => {
    const h = await mount(READ);
    expect(h.body.querySelectorAll("button")).toHaveLength(0);
    expect(h.body.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(h.body.textContent).toContain("Fix the flaky retry test");
  });
});
