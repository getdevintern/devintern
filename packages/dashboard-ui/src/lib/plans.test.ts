import { afterEach, expect, test } from "bun:test";

import { parsePlanPart } from "@/lib/assistant-proposals";
import { cancelPlan, dependencyOutline, enqueuePlan } from "@/lib/plans";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function task(localId: string, dependsOn: string[] = []) {
  return { localId, dependsOn };
}

test("the outline puts dependencies first and indents by chain depth", () => {
  const outline = dependencyOutline([
    task("ui", ["api", "schema"]),
    task("api", ["schema"]),
    task("schema"),
    task("docs"),
  ]);
  expect(outline.map(({ task: t, depth }) => [t.localId, depth])).toEqual([
    ["schema", 0],
    ["api", 1],
    ["ui", 2],
    ["docs", 0],
  ]);
});

test("the outline survives unknown dependencies and cycles", () => {
  const outline = dependencyOutline([task("a", ["b", "nope"]), task("b", ["a"])]);
  expect(outline.map((entry) => entry.task.localId).sort()).toEqual(["a", "b"]);
});

test("enqueue posts to the plan and reports the task count", async () => {
  const calls: { url: string; method?: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method });
    return Response.json({ status: "active", alreadyEnqueued: false, tasks: [{}, {}] });
  }) as unknown as typeof fetch;
  expect(await enqueuePlan("plan_1")).toEqual({
    ok: true,
    status: "active",
    message: "Enqueued 2 tasks",
  });
  expect(calls).toEqual([{ url: "/api/plans/plan_1/enqueue", method: "POST" }]);
});

test("a refused enqueue returns the server's error", async () => {
  globalThis.fetch = (async () =>
    Response.json(
      { error: "plan plan_1 is cancelled" },
      { status: 409 },
    )) as unknown as typeof fetch;
  expect(await enqueuePlan("plan_1")).toEqual({ ok: false, error: "plan plan_1 is cancelled" });
});

test("a network failure is an error result, not a throw", async () => {
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  expect(await cancelPlan("plan_1")).toEqual({ ok: false, error: "offline" });
});

test("cancel reports pending and still-running tasks", async () => {
  globalThis.fetch = (async () =>
    Response.json({
      status: "cancelled",
      cancelled: ["a"],
      running: ["b"],
    })) as unknown as typeof fetch;
  expect(await cancelPlan("plan_1")).toEqual({
    ok: true,
    status: "cancelled",
    message: "Cancelled 1 pending, 1 still running",
  });
});

const PART_INPUT = {
  planId: "plan_1",
  title: "Retries",
  goal: "Retry checkout",
  contract: "Use RetryPolicy.",
  warnings: ["Task a is short"],
  tasks: [
    { localId: "a", title: "First", repo: "backend", dependsOn: [] },
    { localId: "b", title: "Second", repo: "web", dependsOn: ["a"], dependencyMode: "merged" },
  ],
};

test("a complete tool-proposePlan part parses", () => {
  const parsed = parsePlanPart({
    type: "tool-proposePlan",
    toolCallId: "c1",
    state: "output-available",
    input: PART_INPUT,
  });
  expect(parsed).toMatchObject({ planId: "plan_1", toolCallId: "c1" });
  expect(parsed?.tasks[1]).toEqual({
    localId: "b",
    title: "Second",
    repo: "web",
    dependsOn: ["a"],
    dependencyMode: "merged",
  });
});

test("a streaming or malformed plan part does not parse", () => {
  expect(
    parsePlanPart({ type: "tool-proposePlan", state: "input-streaming", input: PART_INPUT }),
  ).toBeNull();
  expect(
    parsePlanPart({
      type: "tool-proposePlan",
      state: "input-available",
      input: { ...PART_INPUT, tasks: [{ localId: "a" }] },
    }),
  ).toBeNull();
  expect(parsePlanPart({ type: "tool-proposeTask", input: PART_INPUT })).toBeNull();
});
