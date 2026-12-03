/**
 * The run detail's "Resume task" action for a settled ad-hoc task: the view
 * asks the task endpoint whether the branch is resumable, offers Resume only
 * when the generic retry is not, POSTs the task's resume endpoint, and shows
 * the outcome in the header's feedback panel.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

import type { RunDetailResponse, RunRecord } from "@/lib/api";
import type { TaskDetails } from "@/lib/api-tasks";
import { RunDetailView, RunHeader } from "@/views/RunDetailView";

const realFetch = globalThis.fetch;

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 812,
    origin: "local",
    status: "abandoned",
    taskKey: "local-fix-login",
    startedAt: 1_800_000_000_000,
    finishedAt: 1_800_000_600_000,
    ...overrides,
  };
}

function detail(
  record: RunRecord,
  retry: RunDetailResponse["retry"] = { eligible: false, audit: [] },
): RunDetailResponse {
  return { run: record, stages: [], retry, harnessLogs: [], artifacts: [] };
}

const TASK: TaskDetails = {
  taskKey: "local-fix-login",
  status: "cancelled",
  title: "Fix the login redirect",
  body: "",
  repo: "acme/web",
  editCount: 0,
  resumable: true,
  resumableReason: "branch feature/fix-login has commits",
  dependsOn: [],
  runs: [],
};

const RETRY_STUB = {
  confirming: false,
  setConfirming: () => {},
  posting: false,
  feedback: null,
  setFeedback: () => {},
  handleRetry: async () => {},
};

describe("RunHeader", () => {
  const RESUMABLE = { reason: "branch has commits" };
  const header = (data: RunDetailResponse, resumable?: { reason: string }) =>
    renderToStaticMarkup(createElement(RunHeader, { data, retry: RETRY_STUB, resumable }));

  test("a resumable task without a retry shows the Resumable pill and Resume task", () => {
    const html = header(detail(run()), RESUMABLE);
    expect(html).toContain("Resumable");
    expect(html).toContain('title="branch has commits"');
    expect(html).toContain("Resume task");
  });

  test("no resumable flag, no Resume", () => {
    const html = header(detail(run()));
    expect(html).not.toContain("Resumable");
    expect(html).not.toContain("Resume task");
  });

  test("an eligible retry takes precedence over Resume", () => {
    const html = header(detail(run(), { eligible: true, kind: "injected", audit: [] }), RESUMABLE);
    expect(html).toContain("Re-queue task");
    expect(html).not.toContain("Resume task");
  });

  test("a run without a task key offers no Resume", () => {
    const html = header(detail(run({ taskKey: undefined })), RESUMABLE);
    expect(html).not.toContain("Resume task");
  });
});

describe("RunDetailView resume", () => {
  let domWindow: Window;
  let root: Root;
  let container: HTMLElement;
  let fetchCalls: Array<{ url: string; method: string; body?: string }> = [];

  /** Serve the run, its task details, and the resume POST. */
  function stubFetch(
    data: RunDetailResponse,
    task: TaskDetails | null,
    resume: { status: number; payload: unknown } = { status: 200, payload: {} },
  ): void {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const href = String(url);
      fetchCalls.push({ url: href, method, body: init?.body as string | undefined });
      if (method === "POST") {
        return new Response(JSON.stringify(resume.payload), { status: resume.status });
      }
      if (href.startsWith("/api/runs/")) return new Response(JSON.stringify(data));
      if (href.startsWith("/api/tasks/") && task) return new Response(JSON.stringify(task));
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
  }

  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  async function renderView(): Promise<void> {
    await act(async () => {
      root.render(createElement(RunDetailView, { runId: 812 }));
      await flush();
    });
  }

  function resumeButton(): Element | undefined {
    return [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Resume task"),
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

  function feedback(): string | null | undefined {
    return [...container.querySelectorAll('[role="status"]')].find((el) =>
      el.className.includes("rounded-md"),
    )?.textContent;
  }

  beforeEach(() => {
    domWindow = new Window({ url: "http://localhost:4400/#/runs/812" });
    globalThis.document = domWindow.document as unknown as Document;
    globalThis.window = domWindow as unknown as Window & typeof globalThis.window;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    fetchCalls = [];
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

  test("a local run looks up its task and offers Resume when the branch is resumable", async () => {
    stubFetch(detail(run()), TASK);
    await renderView();

    expect(fetchCalls.map((call) => call.url)).toContain("/api/tasks/local-fix-login");
    expect(resumeButton()).toBeDefined();
  });

  test("a task that is not resumable gets no Resume", async () => {
    stubFetch(detail(run()), { ...TASK, resumable: false, resumableReason: "no commits" });
    await renderView();

    expect(resumeButton()).toBeUndefined();
  });

  test("a running local task gets no Resume", async () => {
    stubFetch(detail(run({ status: "in_progress" })), {
      ...TASK,
      status: "running",
      resumable: false,
      resumableReason: "task is running",
    });
    await renderView();

    expect(resumeButton()).toBeUndefined();
  });

  test("a tracker run never asks the task endpoint", async () => {
    stubFetch(detail(run({ origin: "task", taskKey: "PROJ-12" })), TASK);
    await renderView();

    expect(fetchCalls.some((call) => call.url.startsWith("/api/tasks/"))).toBe(false);
    expect(resumeButton()).toBeUndefined();
  });

  test("Resume posts the task's resume endpoint and confirms", async () => {
    stubFetch(detail(run()), TASK, { status: 200, payload: { status: "pending" } });
    await renderView();
    fetchCalls = [];

    await click(resumeButton());

    expect(fetchCalls[0]).toEqual({
      url: "/api/tasks/local-fix-login/resume",
      method: "POST",
      body: "{}",
    });
    // The view refreshes the run after a successful resume.
    expect(fetchCalls.some((call) => call.url === "/api/runs/812")).toBe(true);
    expect(feedback()).toBe("Re-queued; the worker resumes this branch.");
  });

  test("a refused resume shows the server's error", async () => {
    stubFetch(detail(run()), TASK, {
      status: 409,
      payload: { error: "local-fix-login is already pending" },
    });
    await renderView();
    fetchCalls = [];

    await click(resumeButton());

    expect(fetchCalls).toEqual([
      { url: "/api/tasks/local-fix-login/resume", method: "POST", body: "{}" },
    ]);
    expect(feedback()).toBe("local-fix-login is already pending");
    expect(resumeButton()?.hasAttribute("disabled")).toBe(false);
  });
});
