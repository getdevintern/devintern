import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { describeEvent } from "@/components/plans/plan-events";
import { AccessProvider, READ_ONLY_HINT } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import { answerQuestion, pausePlan, resumePlan } from "@/lib/plans";
import type { PlanEvent, PlanQuestion, PlanView } from "@/lib/plans";
import { PlanDetailView } from "@/views/PlanDetailView";
import { PlansTable } from "@/views/PlansView";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

let page: AssistantHarness | undefined;
afterEach(async () => {
  await page?.close();
  page = undefined;
});

function question(overrides: Partial<PlanQuestion> = {}): PlanQuestion {
  return {
    id: 7,
    question: "Task API (api) did not finish, so ui cannot start. What should happen?",
    options: ["Retry api", "Cancel the plan"],
    status: "open",
    localId: "api",
    askedBy: "rules",
    createdAt: NOW - HOUR,
    ...overrides,
  };
}

function plan(overrides: Partial<PlanView> = {}): PlanView {
  return {
    id: "plan_1",
    title: "Checkout retries",
    status: "active",
    createdBy: "cli",
    createdAt: NOW - 2 * HOUR,
    updatedAt: NOW - HOUR,
    progress: { total: 2, done: 0, settled: 1 },
    paused: false,
    openQuestions: 1,
    goal: "Retry failed checkout calls",
    contract: "Use RetryPolicy.",
    supervisor: { turns: 3, maxTurns: 10, maxTurnsPerTask: 3, maxAutoRetries: 2 },
    questions: [question()],
    warnings: [],
    tasks: [
      { localId: "api", title: "API retry", repo: "backend", dependsOn: [], status: "failed" },
      {
        localId: "ui",
        title: "UI banner",
        repo: "web",
        dependsOn: ["api"],
        status: "pending",
        blockedBy: ["api"],
      },
    ],
    events: [
      {
        id: 1,
        at: NOW - HOUR,
        kind: "supervisor_retry",
        actor: "supervisor:plan_1",
        detail: { localId: "api", reason: "flaky checkout stub" },
      },
    ],
    ...overrides,
  };
}

function server(
  current: () => PlanView,
  write: (url: string) => Response = () => Response.json({}),
) {
  return (url: string, init?: RequestInit) =>
    init?.method === "POST" ? write(url) : Response.json(current());
}

function withAccess(level: AccessLevel | null) {
  return createElement(
    AccessProvider,
    { value: { caller: { kind: "tailscale", login: "a@b.c", name: "A" }, level } },
    createElement(PlanDetailView, { planId: "plan_1" }),
  );
}

test("an open question is a card with its answer buttons and a free-text box", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const card = page.body.querySelector("[data-question='7']")!;
  expect(card.textContent).toContain("ui cannot start");
  expect(card.textContent).toContain("About api");
  expect(page.button("Retry api", card)).not.toBeNull();
  expect(page.button("Cancel the plan", card)).not.toBeNull();
  expect(card.querySelector("textarea")).not.toBeNull();
  expect(page.body.textContent).toContain("Questions (1 open)");
});

test("clicking an option answers with that option's text", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  await page.click(page.button("Retry api"));
  expect(page.writes()).toEqual([
    { url: "/api/plans/plan_1/questions/7/answer", method: "POST", body: { answer: "Retry api" } },
  ]);
});

test("free text is sent as the answer, and an empty box cannot be sent", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const send = page.button("Send answer")!;
  expect(send.disabled).toBe(true);
  await page.type(page.body.querySelector("textarea"), "Use the old key, then retry");
  expect(page.button("Send answer")!.disabled).toBe(false);
  await page.click(page.button("Send answer"));
  expect(page.writes()).toEqual([
    {
      url: "/api/plans/plan_1/questions/7/answer",
      method: "POST",
      body: { answer: "Use the old key, then retry" },
    },
  ]);
});

test("a refused answer shows the server's error on the card", async () => {
  page = new AssistantHarness(
    server(
      () => plan(),
      () => Response.json({ error: "question 7 was already answered" }, { status: 409 }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  await page.click(page.button("Retry api"));
  expect(page.body.querySelector("[role=alert]")?.textContent).toBe(
    "question 7 was already answered",
  );
});

test("answering needs act access", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(withAccess("read"));
  const option = page.button("Retry api")!;
  expect(option.disabled).toBe(true);
  expect(option.title).toBe(READ_ONLY_HINT);
  expect(page.button("Pause supervisor")!.disabled).toBe(true);
  await page.close();
  page = new AssistantHarness(server(() => plan()));
  await page.render(withAccess("act"));
  expect(page.button("Retry api")!.disabled).toBe(false);
  expect(page.button("Pause supervisor")!.disabled).toBe(false);
});

test("answered questions fold away with their answers", async () => {
  page = new AssistantHarness(
    server(() =>
      plan({
        questions: [
          question({ status: "answered", answer: "Retry api", answeredBy: "dashboard:local" }),
        ],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-question]")).toBeNull();
  const answered = page.body.querySelector("[data-answered='7']")!;
  expect(answered.textContent).toContain("Retry api");
  expect(page.body.textContent).toContain("Answered (1)");
});

test("Pause supervisor posts to pause, and a paused plan offers Resume", async () => {
  let paused = false;
  page = new AssistantHarness(
    server(
      () => plan({ paused }),
      (url) => {
        paused = url.endsWith("/pause");
        return Response.json({ paused });
      },
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.button("Resume supervisor")).toBeNull();
  await page.click(page.button("Pause supervisor"));
  expect(page.writes().at(-1)).toMatchObject({ url: "/api/plans/plan_1/pause", method: "POST" });
  await page.settle();
  expect(page.body.textContent).toContain("paused");
  expect(page.body.querySelector("[data-testid=supervisor-usage]")?.textContent).toContain(
    "no retries or turns until resumed",
  );
  await page.click(page.button("Resume supervisor"));
  expect(page.writes().at(-1)).toMatchObject({ url: "/api/plans/plan_1/resume" });
});

test("the page shows the turn count against the cap", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=supervisor-usage]")?.textContent).toContain(
    "Supervisor: 3 of 10 turns used",
  );
});

test("a task blocked by a failed dependency says so", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=blocked-pill]")?.textContent).toBe("blocked by api");
});

test("a settled plan shows no supervisor controls", async () => {
  page = new AssistantHarness(
    server(() => plan({ status: "completed", questions: [], openQuestions: 0 })),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.button("Pause supervisor")).toBeNull();
  expect(page.body.querySelector("[data-testid=supervisor-usage]")).toBeNull();
});

let eventId = 0;
function event(
  kind: string,
  detail: Record<string, unknown>,
  actor = "supervisor:plan_1",
): PlanEvent {
  eventId += 1;
  return { id: eventId, at: NOW, kind, actor, detail };
}

test("the timeline shows supervisor actions with their reasons", () => {
  expect(describeEvent(event("supervisor_retry", { localId: "api", reason: "flaky stub" }))).toBe(
    "Supervisor retried api — flaky stub",
  );
  expect(
    describeEvent(event("supervisor_add_task", { localId: "fix-1", reason: "broken import" })),
  ).toBe("Supervisor added task fix-1 — broken import");
  expect(
    describeEvent(
      event("supervisor_amend_contract", { reason: "module moved", updated: ["ui", "docs"] }),
    ),
  ).toBe("Supervisor amended the contract (2 pending brief(s) updated) — module moved");
  expect(
    describeEvent(event("action_refused", { tool: "cancel_task", reason: "a person decides" })),
  ).toContain("cancel_task, which it may not do alone — a person decides");
  expect(
    describeEvent(
      event(
        "retry_scheduled",
        { localId: "api", reason: "temporary failure; retry 1 of 2 in 60s" },
        "rules",
      ),
    ),
  ).toBe("Retrying api — temporary failure; retry 1 of 2 in 60s");
  expect(describeEvent(event("paused", {}, "dashboard:local"))).toBe(
    "Supervisor paused by dashboard:local",
  );
  expect(describeEvent(event("mystery", {}))).toBe("mystery (supervisor:plan_1)");
});

test("supervisor events stand out in the rendered timeline", async () => {
  page = new AssistantHarness(
    server(() =>
      plan({
        events: [
          event("task_started", { localId: "api" }, "worker"),
          event("supervisor_retry", { localId: "api", reason: "flaky stub" }),
        ],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const rows = [...page.body.querySelectorAll("[aria-label=Timeline] li")];
  expect(rows.map((row) => row.getAttribute("data-supervisor"))).toEqual([null, "true"]);
  expect(rows[1]!.textContent).toContain("Supervisor retried api — flaky stub");
});

test("the list flags paused plans and open questions", () => {
  const html = renderToStaticMarkup(
    createElement(PlansTable, {
      plans: [
        {
          id: "plan_1",
          title: "Checkout retries",
          status: "active",
          createdBy: "cli",
          createdAt: NOW - HOUR,
          updatedAt: NOW,
          progress: { total: 2, done: 1, settled: 1 },
          paused: true,
          openQuestions: 2,
        },
      ],
      now: NOW,
    }),
  );
  expect(html).toContain("paused");
  expect(html).toContain("2 questions");
});

test("the control calls post to the plan and report errors", async () => {
  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    return url.includes("/answer")
      ? Response.json({ error: "no" }, { status: 422 })
      : Response.json({});
  }) as unknown as typeof fetch;
  try {
    expect(await pausePlan("plan_1")).toEqual({ ok: true });
    expect(await resumePlan("plan_1")).toEqual({ ok: true });
    expect(await answerQuestion("plan_1", 4, "yes")).toEqual({ ok: false, error: "no" });
    expect(calls.map((call) => call.url)).toEqual([
      "/api/plans/plan_1/pause",
      "/api/plans/plan_1/resume",
      "/api/plans/plan_1/questions/4/answer",
    ]);
    expect(calls[2]!.body).toEqual({ answer: "yes" });
  } finally {
    globalThis.fetch = realFetch;
  }
});
