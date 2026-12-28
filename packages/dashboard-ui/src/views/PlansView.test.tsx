import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describeEvent } from "@/components/plans/plan-events";
import { PlanDetail } from "@/views/PlanDetailView";
import { PlansTable } from "@/views/PlansView";
import type { PlanSummary, PlanView } from "@/lib/plans";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

function summary(overrides: Partial<PlanSummary> = {}): PlanSummary {
  return {
    id: "plan_1",
    title: "Checkout retries",
    status: "active",
    createdBy: "cli",
    createdAt: NOW - 2 * HOUR,
    updatedAt: NOW - HOUR,
    progress: { total: 7, done: 3, settled: 3 },
    paused: false,
    supervisorState: "idle",
    openQuestions: 0,
    ...overrides,
  };
}

function plan(overrides: Partial<PlanView> = {}): PlanView {
  return {
    ...summary(),
    goal: "Retry failed checkout calls",
    contract: "Use `RetryPolicy` from `src/retry.ts`.",
    supervisor: {
      state: "idle",
      turns: 0,
      maxTurns: 40,
      personTurns: 0,
      maxTurnsPerTask: 5,
      addedTasks: 0,
      maxAddedTasks: 10,
      maxAutoRetries: 3,
      instructions: [],
    },
    questions: [],
    warnings: ["Tasks a and b may conflict: both name `src/__init__.py`"],
    tasks: [
      {
        localId: "api",
        title: "API retry",
        repo: "backend",
        dependsOn: [],
        taskKey: "local-api-retry",
        status: "done",
        result: {
          outcome: "pr_opened",
          prUrl: "https://github.com/acme/backend/pull/9",
          runId: 41,
        },
      },
      {
        localId: "ui",
        title: "UI banner",
        repo: "web",
        dependsOn: ["api"],
        dependencyMode: "stacked",
        taskKey: "local-ui-banner",
        status: "pending",
        waitingReason: "waiting for local-api-retry to open its PR",
      },
    ],
    events: [
      { id: 1, at: NOW - 2 * HOUR, kind: "proposed", actor: "cli", detail: {} },
      {
        id: 2,
        at: NOW - HOUR,
        kind: "enqueued",
        actor: "dashboard:local",
        detail: { tasks: [{}, {}] },
      },
    ],
    ...overrides,
  };
}

/** Both layouts of the list; CSS shows one at a time. */
function renderList(plans: PlanSummary[]): { table: string; cards: string } {
  const html = renderToStaticMarkup(createElement(PlansTable, { plans, now: NOW }));
  const split = html.indexOf("<ul");
  expect(split).toBeGreaterThan(0);
  return { table: html.slice(0, split), cards: html.slice(split) };
}

test("both list layouts show title, status, progress and age, linked to the plan page", () => {
  const { table, cards } = renderList([
    summary(),
    summary({ id: "plan_2", title: "Docs", status: "completed" }),
  ]);
  for (const layout of [table, cards]) {
    expect(layout).toContain('href="#/plans/plan_1"');
    expect(layout).toContain("Checkout retries</a>");
    expect(layout).toContain('href="#/plans/plan_2"');
    expect(layout).toContain("3/7 done");
    expect(layout).toContain("active");
    expect(layout).toContain("completed");
    expect(layout).toContain("2h ago");
    // Idle supervisor, no open questions.
    expect(layout).not.toContain("supervisor-badge");
    expect(layout).not.toContain("question");
  }
});

test("both list layouts flag a plan that waits for an answer", () => {
  const { table, cards } = renderList([
    summary({ supervisorState: "waiting_for_answer", openQuestions: 1 }),
  ]);
  for (const layout of [table, cards]) {
    expect(layout).toContain('href="#/plans/plan_1"');
    expect(layout).toContain("active");
    expect(layout).toContain('data-state="waiting_for_answer"');
    expect(layout).toContain("waiting for you");
    expect(layout).toMatch(/1 question</);
    expect(layout).toContain("3/7 done");
    expect(layout).toContain("2h ago");
  }
});

test("only one list layout is displayed at any width", () => {
  const { table, cards } = renderList([summary()]);
  expect(table).toMatch(/^<div><div class="hidden [^"]*md:block"><table/);
  expect(cards).toMatch(/^<ul class="[^"]*md:hidden"/);
});

test("the plan page shows goal, collapsible contract, tasks, warnings and timeline", () => {
  const html = renderToStaticMarkup(
    createElement(PlanDetail, { plan: plan(), onCancel: () => {} }),
  );
  expect(html).toContain("Retry failed checkout calls");
  expect(html).toContain("<details");
  expect(html).toMatch(/<code[^>]*>RetryPolicy<\/code>/);
  expect(html).toMatch(/<code[^>]*>src\/retry\.ts<\/code>/);
  expect(html).toContain("Tasks a and b may conflict");
  expect(html).toMatch(/<code[^>]*>src\/__init__\.py<\/code>/);
  // Task links: the run and the pull request.
  expect(html).toContain('href="#/runs/41"');
  expect(html).toContain('href="https://github.com/acme/backend/pull/9"');
  // Dependencies and the waiting reason.
  expect(html).toContain("after api (stacked)");
  expect(html).toContain("waiting for local-api-retry to open its PR");
  // Dependents are indented under what they wait for.
  expect(html).toContain("margin-left:1.25rem");
  expect(html).toContain("Proposed by cli");
  expect(html).toContain("Enqueued 2 tasks");
  expect(html).toContain("Cancel plan");
  expect(html).toContain("Ask about this plan");
});

test("a settled plan has no cancel button", () => {
  const html = renderToStaticMarkup(
    createElement(PlanDetail, { plan: plan({ status: "completed" }), onCancel: () => {} }),
  );
  expect(html).not.toContain("Cancel plan");
});

test("event text covers cancel details", () => {
  expect(
    describeEvent({
      id: 3,
      at: NOW,
      kind: "cancelled",
      actor: "cli",
      detail: { cancelled: ["a"], running: ["b"], reason: "scope changed" },
    }),
  ).toBe("Cancelled by cli: 1 pending withdrawn, 1 left running — scope changed");
});
