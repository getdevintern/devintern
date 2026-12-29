/** Approving a draft on its own page: Enqueue plan, the task briefs, and the other plan states. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";

import { AssistantHarness } from "@/components/assistant/assistant-fixtures.test-helpers";
import { AccessProvider, READ_ONLY_HINT } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import type { PlanStatus, PlanView } from "@/lib/plans";
import { PlanDetailView } from "@/views/PlanDetailView";

let page: AssistantHarness | undefined;
afterEach(async () => {
  await page?.close();
  page = undefined;
});

/** What `GET /api/plans/:id` answers; only a draft's tasks carry a brief. */
function planBody(status: PlanStatus): PlanView {
  const task = (localId: string, dependsOn: string[]) => ({
    localId,
    title: `Title ${localId}`,
    repo: "web",
    dependsOn,
    ...(status === "draft"
      ? { status: "not_enqueued" as const, brief: `## Goal ${localId}\n\nReturn \`List<string>\`.` }
      : { status: "pending" as const, taskKey: `local-${localId}` }),
  });
  return {
    id: "plan_1",
    title: "Checkout retries",
    status,
    createdBy: "mcp",
    createdAt: 1,
    updatedAt: 1,
    progress: { total: 2, done: 0, settled: 0 },
    paused: false,
    supervisorState: "inactive",
    openQuestions: 0,
    goal: "Retry failed checkout calls",
    contract: "Use `RetryPolicy`.",
    supervisor: {
      state: "inactive",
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
    warnings: ["Both name `src/a.ts`"],
    tasks: [task("api", []), task("ui", ["api"])],
    events: [],
  };
}

/** A server whose plan changes status when `onEnqueue` says so. */
class PlanServer {
  status: PlanStatus = "draft";
  onEnqueue: () => Response | Promise<Response> = () => {
    this.status = "active";
    return Response.json({ status: "active", alreadyEnqueued: false, tasks: [{}, {}] });
  };
  readonly handle = (url: string, init?: RequestInit): Response | Promise<Response> => {
    if (init?.method === "POST") return this.onEnqueue();
    return url === "/api/plans/plan_1"
      ? Response.json(planBody(this.status))
      : Response.json({}, { status: 404 });
  };
}

async function open(server: PlanServer, level?: AccessLevel): Promise<AssistantHarness> {
  page = new AssistantHarness(server.handle);
  const view = createElement(PlanDetailView, { planId: "plan_1" });
  await page.render(
    level
      ? createElement(
          AccessProvider,
          { value: { caller: { kind: "tailscale", login: "a@b.c", name: "A" }, level } },
          view,
        )
      : view,
  );
  return page;
}

const enqueues = (p: AssistantHarness) => p.writes().map((call) => call.url);
const briefs = (p: AssistantHarness) =>
  [...p.body.querySelectorAll('[data-testid="task-brief"]')] as HTMLDetailsElement[];

describe("a draft's page", () => {
  test("offers Enqueue plan next to Cancel plan, after the warnings", async () => {
    const p = await open(new PlanServer(), "act");
    const enqueue = p.button("Enqueue plan")!;
    expect(enqueue.disabled).toBe(false);
    expect(p.button("Cancel plan")!.parentElement).toBe(enqueue.parentElement);
    const effect = p.body.querySelector(`[id="${enqueue.getAttribute("aria-describedby")}"]`);
    expect(effect?.textContent).toBe(
      "Queues 2 tasks. The worker can start the first ones right away.",
    );
    const lists = p.body.querySelectorAll('[aria-label="Warnings"]');
    expect(lists).toHaveLength(1);
    const html = p.body.innerHTML;
    expect(html.indexOf('aria-label="Warnings"')).toBeLessThan(html.indexOf("Enqueue plan"));
  });

  test("without act, both buttons are disabled with the same hint", async () => {
    const p = await open(new PlanServer(), "read");
    for (const name of ["Enqueue plan", "Cancel plan"]) {
      expect(p.button(name)!.disabled).toBe(true);
      expect(p.button(name)!.title).toBe(READ_ONLY_HINT);
    }
    expect(briefs(p)).toHaveLength(2);
  });

  test("two quick presses post once; the page then shows the active plan", async () => {
    const server = new PlanServer();
    const answer = Promise.withResolvers<void>();
    const enqueue = server.onEnqueue;
    server.onEnqueue = () => answer.promise.then(enqueue);
    const p = await open(server);
    const button = p.button("Enqueue plan")!;
    await act(async () => {
      button.click();
      button.click();
    });
    expect(enqueues(p)).toEqual(["/api/plans/plan_1/enqueue"]);
    expect(p.button("Enqueuing…")!.disabled).toBe(true);
    expect(p.button("Cancel plan")!.disabled).toBe(true);

    answer.resolve();
    await p.waitFor(() => p.button("Enqueuing…") === null);
    expect(p.button("Enqueue plan")).toBeNull();
    expect(p.button("Cancel plan")!.disabled).toBe(false);
    expect(p.body.querySelector('[role="status"]')?.textContent).toBe("Enqueued 2 tasks");
    expect(briefs(p)).toHaveLength(0);
  });

  test("a failure is announced next to the button, which works again", async () => {
    const server = new PlanServer();
    const enqueue = server.onEnqueue;
    server.onEnqueue = () => Response.json({ error: "queue is locked" }, { status: 500 });
    const p = await open(server);
    await p.click(p.button("Enqueue plan"));
    const alert = p.body.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe("Could not enqueue: queue is locked");
    expect(alert.parentElement).toBe(p.button("Enqueue plan")!.parentElement);

    server.onEnqueue = enqueue;
    await p.click(p.button("Enqueue plan"));
    await p.waitFor(() => p.button("Enqueue plan") === null);
    expect(enqueues(p)).toHaveLength(2);
    expect(p.body.querySelector('[role="alert"]')).toBeNull();
  });

  test("briefs are collapsed, and an opened one stays open across a refresh", async () => {
    const server = new PlanServer();
    server.onEnqueue = () => Response.json({ error: "busy" }, { status: 500 });
    const p = await open(server);
    expect(briefs(p).map((brief) => brief.open)).toEqual([false, false]);
    const [api] = briefs(p);
    expect(api!.querySelector("summary")?.textContent).toBe("Brief of Title api");
    expect(api!.querySelector("h2")?.textContent).toBe("Goal api");
    expect(api!.textContent).toContain("List<string>");
    api!.open = true;
    const reads = p.calls.length;
    // A failed enqueue re-reads the plan the way the regular refresh does.
    await p.click(p.button("Enqueue plan"));
    await p.waitFor(() => p.calls.length >= reads + 2);
    await p.settle();
    expect(briefs(p)[0]).toBe(api!);
    expect(briefs(p).map((brief) => brief.open)).toEqual([true, false]);
  });
});

test.each(["active", "completed", "cancelled"] as const)(
  "a plan that is %s has no Enqueue plan button and no briefs",
  async (status) => {
    const server = new PlanServer();
    server.status = status;
    const p = await open(server);
    expect(p.body.textContent).toContain("Checkout retries");
    expect(p.button("Enqueue plan")).toBeNull();
    expect(p.button("Cancel plan") !== null).toBe(status === "active");
    expect(briefs(p)).toHaveLength(0);
    expect(p.body.querySelectorAll('[aria-label="Warnings"]')).toHaveLength(1);
  },
);
