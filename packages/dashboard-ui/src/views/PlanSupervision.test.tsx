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
    supervisorState: "waiting_for_answer",
    supervisor: {
      state: "waiting_for_answer",
      turns: 3,
      maxTurns: 40,
      personTurns: 0,
      maxTurnsPerTask: 5,
      addedTasks: 0,
      maxAddedTasks: 10,
      maxAutoRetries: 3,
      instructions: [],
    },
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

test("a recommended option is marked with its reason, and still answers with its plain text", async () => {
  const recommendation = { option: "Retry api", reason: "The failure looks like a flaky stub." };
  page = new AssistantHarness(server(() => plan({ questions: [question({ recommendation })] })));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const card = page.body.querySelector("[data-question='7']")!;
  const marked = [...card.querySelectorAll("button")].filter((button) =>
    button.textContent?.includes("Recommended"),
  );
  expect(marked).toHaveLength(1);
  expect(marked[0]!.textContent).toContain("Retry api");
  expect(card.querySelector("[data-recommendation-reason]")!.textContent).toContain(
    recommendation.reason,
  );
  expect(page.writes()).toEqual([]);
  await page.click(marked[0]!);
  expect(page.writes()).toMatchObject([{ body: { answer: "Retry api" } }]);
});

test("a question without a recommendation marks nothing", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const card = page.body.querySelector("[data-question='7']")!;
  expect(card.textContent).not.toMatch(/recommended/i);
  expect(card.querySelector("[data-recommendation-reason]")).toBeNull();
});

test("free text is sent as the answer, and an empty box cannot be sent", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const send = page.button("Send answer")!;
  expect(send.disabled).toBe(true);
  await page.type(
    page.body.querySelector("[data-question='7'] textarea"),
    "Use the old key, then retry",
  );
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

test("Dismiss closes the question without sending an answer", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  await page.click(page.button("Dismiss"));
  expect(page.writes()).toEqual([
    { url: "/api/plans/plan_1/questions/7/dismiss", method: "POST", body: {} },
  ]);
});

test("a dismissed question is shown as dismissed, not answered", async () => {
  page = new AssistantHarness(
    server(() =>
      plan({
        questions: [question({ status: "answered", answer: "", answeredBy: "dismissed:cli" })],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const closed = page.body.querySelector("[data-answered='7']")!;
  expect(closed.textContent).toContain("dismissed by cli");
  expect(closed.textContent).not.toContain("answered by");
  expect(page.body.textContent).toContain("Closed (1)");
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

const resolutionOf = (localId: string) =>
  [...page!.body.querySelectorAll("section[aria-label=Tasks] li")]
    .find((row) => row.querySelector("code")?.textContent === localId)
    ?.querySelector("[data-testid=task-resolution]") ?? null;

test("a task shows its answered question next to it, without extra clicks", async () => {
  const long = `The review found two deviations.\n\n${"Details. ".repeat(30)}`;
  page = new AssistantHarness(
    server(() =>
      plan({
        questions: [
          question({
            status: "answered",
            question: long,
            answer: "Accept both; treat `login` as optional",
            answeredBy: "dashboard:local",
            answeredAt: NOW,
          }),
        ],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const answered = resolutionOf("api")!.querySelector("[data-resolution=answered]")!;
  expect(answered.textContent).toContain("Accept both; treat login as optional");
  expect(answered.textContent).toContain("answered by dashboard:local");
  expect(answered.querySelector("code")?.textContent).toBe("login");
  // The long question folds; the answer is outside the fold.
  expect(answered.querySelector("details")?.textContent).not.toContain("Accept both");
  expect(resolutionOf("ui")).toBeNull();
});

test("a task with an open question points to the Questions section without a second form", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const resolution = resolutionOf("api")!;
  expect(resolution.textContent).toContain("waiting for your answer in the Questions section");
  expect(resolution.querySelector("textarea")).toBeNull();
  expect(page.button("Retry api", resolution)).toBeNull();
});

test("a question that names no task stays only in the Questions section", async () => {
  page = new AssistantHarness(
    server(() => plan({ questions: [question({ localId: undefined })] })),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-question='7']")).not.toBeNull();
  expect(page.body.querySelector("[data-testid=task-resolution]")).toBeNull();
});

test("a task shows the follow-up task and accepted gaps with their reasons", async () => {
  const base = plan();
  page = new AssistantHarness(
    server(() =>
      plan({
        questions: [],
        tasks: [
          {
            ...base.tasks[0]!,
            decisions: [
              {
                eventId: 1,
                at: NOW,
                kind: "follow_up",
                localId: "fix-identity",
                title: "Fix identity",
                reason: "login can be missing",
              },
              { eventId: 2, at: NOW, kind: "accepted", reason: "cosmetic only" },
            ],
          },
          base.tasks[1]!,
        ],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const resolution = resolutionOf("api")!;
  expect(resolution.querySelector("[data-resolution=follow_up]")?.textContent).toContain(
    "added follow-up task fix-identity: Fix identity",
  );
  expect(resolution.textContent).toContain("login can be missing");
  expect(resolution.querySelector("[data-resolution=accepted]")?.textContent).toContain(
    "cosmetic only",
  );
  expect(resolutionOf("ui")).toBeNull();
});

test("Pause supervisor posts to pause, and a paused plan offers Resume", async () => {
  let paused = false;
  page = new AssistantHarness(
    server(
      () =>
        plan({
          paused,
          supervisor: { ...plan().supervisor, state: paused ? "paused" : "waiting_for_answer" },
        }),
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
  expect(page.body.querySelector("[data-testid=supervisor-state-line]")?.textContent).toContain(
    "no retries or turns until resumed",
  );
  await page.click(page.button("Resume supervisor"));
  expect(page.writes().at(-1)).toMatchObject({ url: "/api/plans/plan_1/resume" });
});

test("the page shows the turn count against the cap", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=supervisor-usage]")?.textContent).toContain(
    "3 of 40 turns used",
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
  expect(
    describeEvent(event("supervisor_accept_verdict", { localId: "api", reason: "report has it" })),
  ).toBe("Supervisor accepted the review gaps of api — report has it");
  expect(
    describeEvent(event("supervisor_accept_partial", { localId: "api", reason: "fails on base" })),
  ).toBe("Supervisor accepted the partial result of api — fails on base");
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
          supervisorState: "paused",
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

// ---- conformance verdicts and the final report -------------------------------

const GAPS = {
  verdict: "gaps" as const,
  at: NOW - HOUR,
  prUrl: "https://github.com/acme/backend/pull/12",
  items: [
    {
      requirement: "retry is covered by a test",
      status: "missing" as const,
      evidence: "no test file",
    },
    { requirement: "uses RetryPolicy", status: "met" as const, evidence: "src/retry.ts" },
    {
      requirement: "names the helper retryCall",
      status: "deviates" as const,
      evidence: "named doRetry",
    },
  ],
};

test("a task shows its conformance verdict and the requirements that are not met", async () => {
  const withVerdict = plan({
    tasks: [
      {
        localId: "api",
        title: "API retry",
        repo: "backend",
        dependsOn: [],
        status: "done",
        conformance: GAPS,
      },
      {
        localId: "ui",
        title: "UI banner",
        repo: "web",
        dependsOn: [],
        status: "done",
        conformance: {
          verdict: "conforms",
          at: NOW,
          items: [{ requirement: "banner shown", status: "met", evidence: "Banner.tsx" }],
        },
      },
    ],
  });
  page = new AssistantHarness(server(() => withVerdict));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const blocks = [...page.body.querySelectorAll("[data-testid=conformance]")];
  expect(blocks).toHaveLength(2);
  expect(blocks[0]!.textContent).toContain("gaps against brief");
  expect(blocks[0]!.textContent).toContain("1 of 3 requirements met");
  expect(blocks[0]!.querySelector("[data-item-status=missing]")!.textContent).toContain(
    "retry is covered by a test",
  );
  expect(blocks[0]!.querySelector("[data-item-status=missing]")!.textContent).toContain(
    "no test file",
  );
  expect(blocks[0]!.querySelector("[data-item-status=deviates]")!.textContent).toContain(
    "named doRetry",
  );
  // A requirement that is met is not listed as a problem.
  expect(blocks[0]!.textContent).not.toContain("uses RetryPolicy");
  expect(blocks[1]!.textContent).toContain("conforms to brief");
  expect(blocks[1]!.querySelector("[data-item-status]")).toBeNull();
});

test("a violated contract reads as such", async () => {
  page = new AssistantHarness(
    server(() =>
      plan({
        tasks: [
          {
            localId: "api",
            title: "API retry",
            repo: "backend",
            dependsOn: [],
            status: "done",
            conformance: { ...GAPS, verdict: "violates_contract" },
          },
        ],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=conformance]")!.textContent).toContain(
    "violates contract",
  );
});

test("a task that was not reviewed shows no verdict", async () => {
  page = new AssistantHarness(server(() => plan()));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=conformance]")).toBeNull();
  expect(page.body.querySelector("[data-testid=final-report]")).toBeNull();
});

test("a task shows what its paired interface review found", async () => {
  page = new AssistantHarness(
    server(() =>
      plan({
        tasks: [
          {
            localId: "api",
            title: "API retry",
            repo: "backend",
            dependsOn: [],
            status: "done",
            interfaces: [
              {
                with: "ui",
                verdict: "mismatch",
                at: NOW,
                items: [
                  {
                    producer: "api",
                    consumer: "ui",
                    detail: "sends accessTokenExpiresAt, reads expiresAt",
                    evidence: "token.ts:4; session.ts:9",
                  },
                ],
              },
            ],
          },
        ],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const block = page.body.querySelector("[data-testid=interface-review]")!;
  expect(block.textContent).toContain("interface mismatch");
  expect(block.textContent).toContain("api → ui:");
  expect(block.textContent).toContain("session.ts:9");
});

test("the final report is rendered as markdown on the plan page", async () => {
  page = new AssistantHarness(
    server(() =>
      plan({
        status: "completed",
        questions: [],
        report: {
          outcome: "completed",
          createdAt: NOW,
          markdown:
            "# Plan report: Checkout retries\n\n- Status: Completed\n- Runs: 2\n\n## Open follow-ups\n- Review and merge https://github.com/acme/backend/pull/12\n",
        },
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const report = page.body.querySelector("[data-testid=final-report]")!;
  expect(report.querySelector("h1")?.textContent).toBe("Plan report: Checkout retries");
  expect(report.querySelector("h2")?.textContent).toBe("Open follow-ups");
  expect(report.querySelectorAll("li").length).toBeGreaterThanOrEqual(3);
  expect(report.textContent).toContain("Runs: 2");
});

test("the timeline describes conformance and report events", () => {
  const event = (kind: string, detail: Record<string, unknown>): PlanEvent => ({
    id: 1,
    at: NOW,
    kind,
    actor: "conformance",
    detail,
  });
  expect(
    describeEvent(event("conformance_verdict", { localId: "api", verdict: "violates_contract" })),
  ).toBe("Conformance review of api: violates contract");
  expect(describeEvent(event("conformance_skipped", { localId: "api", reason: "no diff" }))).toBe(
    "Conformance review of api skipped — no diff",
  );
  expect(describeEvent(event("report_written", { outcome: "blocked" }))).toBe(
    "Final report written (blocked)",
  );
});

// ---- the supervisor panel -----------------------------------------------------

function withState(
  state: PlanView["supervisor"]["state"],
  extra: Partial<PlanView["supervisor"]> = {},
  overrides: Partial<PlanView> = {},
): PlanView {
  const base = plan();
  return plan({
    supervisor: { ...base.supervisor, state, ...extra },
    paused: state === "paused",
    ...overrides,
  });
}

const stateOf = (page: AssistantHarness) =>
  page.body.querySelector("[data-testid=supervisor-state]")!;

test("the panel names each supervisor state", async () => {
  const cases: Array<[PlanView, string, string]> = [
    [withState("idle"), "idle", "Nothing needs it"],
    [
      withState("running", { detail: "api (failure)" }),
      "running a turn",
      "Working on api (failure)",
    ],
    [withState("waiting_for_answer"), "waiting for you", "Waiting for your answer"],
    [withState("paused"), "paused", "Paused"],
    [withState("usage_limited", { until: NOW + HOUR }), "usage-limited", "Usage-limited until"],
  ];
  for (const [view, pill, line] of cases) {
    page = new AssistantHarness(server(() => view));
    await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
    expect(stateOf(page).textContent).toContain(pill);
    expect(page.body.querySelector("[data-testid=supervisor-state-line]")?.textContent).toContain(
      line,
    );
    await page.close();
    page = undefined;
  }
});

test("the panel explains the supervisor, lists its latest actions, and shows the per-task cap when close", async () => {
  page = new AssistantHarness(
    server(() =>
      withState(
        "idle",
        { busiestTask: { localId: "api", turns: 4 } },
        {
          events: [
            event("task_started", { localId: "api" }, "worker"),
            event("supervisor_retry", { localId: "api", reason: "flaky stub" }),
            event("retry_scheduled", { localId: "ui", reason: "temporary failure" }, "rules"),
          ],
        },
      ),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const panel = page.body.querySelector("[data-testid=supervisor-panel]")!;
  expect(panel.textContent).toContain("retries, reviews and asks when unsure");
  expect(panel.textContent).toContain("api: 4 of 5 turns for one task");
  const actions = [...panel.querySelectorAll("[data-supervisor-action]")];
  expect(actions.map((row) => row.getAttribute("data-supervisor-action"))).toEqual([
    "retry_scheduled",
    "supervisor_retry",
  ]);
  expect(actions[1]!.textContent).toContain("Supervisor retried api — flaky stub");
  // Pause/Resume lives in the panel now.
  expect(panel.textContent).toContain("Pause supervisor");
});

test("the per-task cap stays out of the panel until a task is close to it", async () => {
  page = new AssistantHarness(
    server(() => withState("idle", { busiestTask: { localId: "api", turns: 1 } })),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=supervisor-usage]")?.textContent).not.toContain(
    "for one task",
  );
});

test("an instruction is posted trimmed, and the box clears", async () => {
  page = new AssistantHarness(server(() => withState("idle")));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const send = page.button("Send instruction")!;
  expect(send.disabled).toBe(true);
  const box = page.body.querySelector("textarea[aria-label='Instruct the supervisor']");
  await page.type(box, "  retry api first  ");
  await page.click(page.button("Send instruction"));
  expect(page.writes()).toEqual([
    {
      url: "/api/plans/plan_1/instruct",
      method: "POST",
      body: { message: "retry api first" },
    },
  ]);
  expect(
    (
      page.body.querySelector(
        "textarea[aria-label='Instruct the supervisor']",
      ) as HTMLTextAreaElement
    ).value,
  ).toBe("");
});

test("a refused instruction shows the server's message", async () => {
  page = new AssistantHarness(
    server(
      () => withState("idle"),
      () => Response.json({ error: "plan plan_1 is paused; resume it" }, { status: 409 }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  await page.type(
    page.body.querySelector("textarea[aria-label='Instruct the supervisor']"),
    "do it",
  );
  await page.click(page.button("Send instruction"));
  expect(page.body.querySelector("[role=alert]")?.textContent).toBe(
    "plan plan_1 is paused; resume it",
  );
});

test("instructing needs act access, and a paused plan asks to resume first", async () => {
  page = new AssistantHarness(server(() => withState("idle")));
  await page.render(withAccess("read"));
  const box = page.body.querySelector("textarea[aria-label='Instruct the supervisor']")!;
  expect((box as HTMLTextAreaElement).disabled).toBe(true);
  expect(page.button("Send instruction")!.title).toBe(READ_ONLY_HINT);
  await page.close();
  page = new AssistantHarness(server(() => withState("idle")));
  await page.render(withAccess("act"));
  expect(
    (
      page.body.querySelector(
        "textarea[aria-label='Instruct the supervisor']",
      ) as HTMLTextAreaElement
    ).disabled,
  ).toBe(false);
  await page.close();
  page = new AssistantHarness(server(() => withState("paused")));
  await page.render(withAccess("act"));
  const paused = page.body.querySelector(
    "textarea[aria-label='Instruct the supervisor']",
  ) as HTMLTextAreaElement;
  expect(paused.disabled).toBe(true);
  expect(paused.title).toContain("Resume the supervisor");
});

test("the reply appears under its instruction, a pending one says it is waiting", async () => {
  page = new AssistantHarness(
    server(() =>
      withState("idle", {
        instructions: [
          {
            id: 1,
            actor: "mcp",
            message: "retry api",
            at: NOW - HOUR,
            handledAt: NOW - HOUR + 1000,
            reply: "Retried api: flaky stub.",
          },
          { id: 2, actor: "dashboard:local", message: "then add a docs task", at: NOW },
        ],
      }),
    ),
  );
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  const first = page.body.querySelector("[data-instruction='1']")!;
  expect(first.textContent).toContain("retry api");
  expect(first.querySelector("[data-testid=instruction-reply]")?.textContent).toContain(
    "Retried api: flaky stub.",
  );
  const second = page.body.querySelector("[data-instruction='2']")!;
  expect(second.querySelector("[data-testid=instruction-reply]")).toBeNull();
  expect(second.textContent).toContain("waiting for the next turn");
});

test("the timeline describes instructions and replies", () => {
  expect(describeEvent(event("instruction", { message: "retry api" }, "mcp"))).toBe(
    "mcp instructed the supervisor: retry api",
  );
  expect(describeEvent(event("instruction_reply", { reason: "Retried api." }))).toBe(
    "Supervisor replied — Retried api.",
  );
});

test("the list badges an active plan's supervisor state", () => {
  const row = (supervisorState: PlanView["supervisor"]["state"], status: PlanView["status"]) =>
    renderToStaticMarkup(
      createElement(PlansTable, {
        plans: [
          {
            id: "plan_1",
            title: "Checkout retries",
            status,
            createdBy: "cli",
            createdAt: NOW - HOUR,
            updatedAt: NOW,
            progress: { total: 2, done: 1, settled: 1 },
            paused: supervisorState === "paused",
            supervisorState,
            openQuestions: 0,
          },
        ],
        now: NOW,
      }),
    );
  expect(row("running", "active")).toContain("running a turn");
  expect(row("waiting_for_answer", "active")).toContain("waiting for you");
  expect(row("paused", "active")).toContain("paused");
  expect(row("usage_limited", "active")).toContain("usage-limited");
  expect(row("idle", "active")).not.toContain('data-testid="supervisor-badge"');
  expect(row("inactive", "completed")).not.toContain('data-testid="supervisor-badge"');
});

test("person-initiated turns are shown apart from the charged ones", async () => {
  page = new AssistantHarness(server(() => withState("idle", { personTurns: 2 })));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=supervisor-usage]")?.textContent).toContain(
    "3 of 40 turns used · 2 more for your answers and instructions (not counted)",
  );
});

test("tasks the supervisor added on its own are shown against their cap", async () => {
  page = new AssistantHarness(server(() => withState("idle", { addedTasks: 3 })));
  await page.render(createElement(PlanDetailView, { planId: "plan_1" }));
  expect(page.body.querySelector("[data-testid=supervisor-usage]")?.textContent).toContain(
    "3 of 10 tasks added on its own",
  );
});
