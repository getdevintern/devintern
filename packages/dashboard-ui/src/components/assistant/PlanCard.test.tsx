import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";

import { PlanCard } from "@/components/assistant/PlanCard";
import { AccessProvider, READ_ONLY_HINT } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import type { PlanProposal } from "@/lib/assistant-proposals";

import { AssistantHarness } from "./assistant-fixtures.test-helpers";

let page: AssistantHarness | undefined;
afterEach(async () => {
  await page?.close();
  page = undefined;
});

const PLAN: PlanProposal = {
  planId: "plan_1",
  title: "Checkout retries",
  goal: "Retry failed checkout calls",
  contract: "Use `RetryPolicy`.",
  warnings: ['Task "ui": the brief is short (20 characters)', "Both name `src/__init__.py`"],
  toolCallId: "c1",
  tasks: [
    { localId: "ui", title: "UI banner", repo: "web", dependsOn: ["api"] },
    { localId: "api", title: "API retry", repo: "backend", dependsOn: [] },
  ],
};

/** GET answers the stored status; POST answers the enqueue. */
function server(status: string, enqueue: () => Response) {
  return (url: string, init?: RequestInit) =>
    init?.method === "POST" ? enqueue() : Response.json({ status });
}

function withAccess(level: AccessLevel | null) {
  return createElement(
    AccessProvider,
    { value: { caller: { kind: "tailscale", login: "a@b.c", name: "A" }, level } },
    createElement(PlanCard, { plan: PLAN }),
  );
}

test("renders the goal, the dependency outline, the warnings and the contract", async () => {
  page = new AssistantHarness(server("draft", () => Response.json({})));
  await page.render(createElement(PlanCard, { plan: PLAN }));
  const text = page.body.textContent ?? "";
  expect(text).toContain("Checkout retries");
  expect(text).toContain("Retry failed checkout calls");
  expect(text).toContain("the brief is short");
  expect(text).toContain("Both name src/__init__.py");
  expect(text).toContain("Use RetryPolicy.");
  expect(page.body.textContent).not.toContain("`");
  const tasks = [...page.body.querySelectorAll("[data-task]")];
  // Dependencies come first, dependents are indented one level.
  expect(tasks.map((el) => [el.getAttribute("data-task"), el.getAttribute("data-depth")])).toEqual([
    ["api", "0"],
    ["ui", "1"],
  ]);
  expect(tasks[1]?.textContent).toContain("after api");
});

test("Enqueue posts once and shows the result", async () => {
  page = new AssistantHarness(
    server("draft", () =>
      Response.json({ status: "active", alreadyEnqueued: false, tasks: [{}, {}] }),
    ),
  );
  await page.render(createElement(PlanCard, { plan: PLAN }));
  await page.click(page.button("Enqueue"));
  expect(page.writes()).toEqual([{ url: "/api/plans/plan_1/enqueue", method: "POST", body: {} }]);
  expect(page.body.querySelector("[data-outcome]")?.textContent).toBe("Enqueued 2 tasks");
  expect(page.button("Enqueue")).toBeNull();
  const link = page.body.querySelector("a");
  expect(link?.textContent).toBe("Open in Orchestrator");
  expect(link?.getAttribute("href")).toBe("#/plans/plan_1");
  // The person chooses when to go there.
  expect(page.window.location.hash).toBe("");
});

test("a refused enqueue shows the error and can be retried", async () => {
  page = new AssistantHarness(
    server("draft", () => Response.json({ error: "queue is locked" }, { status: 500 })),
  );
  await page.render(createElement(PlanCard, { plan: PLAN }));
  await page.click(page.button("Enqueue"));
  expect(page.body.querySelector("[data-outcome]")?.textContent).toBe(
    "Could not enqueue: queue is locked",
  );
  await page.click(page.button("Enqueue"));
  expect(page.writes()).toHaveLength(2);
  expect(page.body.textContent).not.toContain("Open in Orchestrator");
});

test("a plan that is already enqueued offers no Enqueue button", async () => {
  page = new AssistantHarness(server("active", () => Response.json({})));
  await page.render(createElement(PlanCard, { plan: PLAN }));
  expect(page.button("Enqueue")).toBeNull();
  expect(page.body.textContent).toContain("active");
});

test("Enqueue needs act access", async () => {
  page = new AssistantHarness(server("draft", () => Response.json({})));
  await page.render(withAccess("read"));
  const button = page.button("Enqueue") as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(button.title).toBe(READ_ONLY_HINT);
  await page.close();
  page = new AssistantHarness(server("draft", () => Response.json({})));
  await page.render(withAccess("act"));
  expect((page.button("Enqueue") as HTMLButtonElement).disabled).toBe(false);
});
