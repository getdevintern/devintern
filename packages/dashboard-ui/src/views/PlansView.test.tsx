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
  expect(html).toContain("waiting for api to open its PR");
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

/** One merged, one open and one closed PR, and a task waiting for the open one. */
function mergeWaitPlan(overrides: Partial<PlanView> = {}): PlanView {
  const done = (localId: string, number: number, prState: "open" | "merged" | "closed") => ({
    localId,
    title: `Title ${localId}`,
    repo: "web",
    dependsOn: [],
    taskKey: `local-${localId}`,
    status: "done" as const,
    result: { outcome: "pr_opened", prUrl: `https://github.com/a/web/pull/${number}`, prState },
  });
  return plan({
    progress: { total: 4, done: 3, settled: 3 },
    tasks: [
      done("a", 1, "merged"),
      done("b", 2, "open"),
      done("c", 3, "closed"),
      {
        localId: "d",
        title: "Title d",
        repo: "web",
        dependsOn: ["b"],
        taskKey: "local-d",
        status: "pending",
        dependencyState: "waiting",
        waitingReason: "local-b PR #2 not merged",
      },
    ],
    ...overrides,
  });
}

const renderDetail = (view: PlanView) =>
  renderToStaticMarkup(createElement(PlanDetail, { plan: view }));

/** The markup of one task row's PR state badge. */
function prBadge(html: string, state: string): string {
  const at = html.indexOf(`data-pr-state="${state}"`);
  expect(at).toBeGreaterThan(0);
  return html.slice(at, html.indexOf("</svg>", at));
}

test("each task shows its PR's number and state, and a closed one stands out", () => {
  const html = renderDetail(mergeWaitPlan());
  for (const text of ["PR #1", "PR #2", "PR #3", "Merged", "Open", "Closed"]) {
    expect(html).toContain(text);
  }
  expect(prBadge(html, "closed")).toContain('data-variant="danger"');
  expect(prBadge(html, "open")).toContain('data-variant="success"');
});

test("the merge wait is above the task list, in the header count and the supervisor panel", () => {
  const html = renderDetail(mergeWaitPlan());
  const text = html.replace(/<!-- -->|<[^>]+>/g, "").replace(/ +/g, " ");
  expect(html.indexOf('data-testid="merge-waits"')).toBeGreaterThan(0);
  expect(html.indexOf('data-testid="merge-waits"')).toBeLessThan(
    html.indexOf('aria-label="Tasks"'),
  );
  expect(text).toContain("Waiting for PR #2 (Title b) to merge. 1 task starts after it: d.");
  expect(text).toContain("3/4 done, 1 PR open");
  expect(text).toContain("Waiting for a merge: the plan continues once PR #2 is merged");
  expect(text).not.toContain("Nothing needs it right now");
  expect(text).not.toContain("local-b");
});

test("with several merge waits the supervisor names the open PRs together", () => {
  const view = mergeWaitPlan();
  view.tasks.push(
    {
      localId: "e",
      title: "Title e",
      repo: "web",
      dependsOn: [],
      taskKey: "local-e",
      status: "done",
      result: { outcome: "pr_opened", prUrl: "https://github.com/a/web/pull/5", prState: "open" },
    },
    {
      localId: "f",
      title: "Title f",
      repo: "web",
      dependsOn: ["e"],
      taskKey: "local-f",
      status: "pending",
      dependencyState: "waiting",
      waitingReason: "local-e PR #5 not merged",
    },
  );
  const html = renderDetail(view);
  expect(html).toContain("Waiting for a merge: the plan continues once the open PRs are merged");
  expect(html).not.toContain("Nothing needs it right now");
});

test("a completed plan has badges but no wait line or open count", () => {
  const view = mergeWaitPlan({ status: "completed" });
  view.tasks = view.tasks.slice(0, 3);
  const html = renderDetail(view);
  expect(html).toContain('data-pr-state="open"');
  expect(html).not.toContain("merge-waits");
  expect(html).not.toContain("PR open");
});

test("a result without a recorded PR state keeps the plain link", () => {
  const html = renderDetail(plan());
  expect(html).toContain("Pull request");
  expect(html).not.toContain("data-pr-state");
});
