import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

const BRIEF =
  "## Goal\nAdd retries to the checkout client.\n\nKeep the change inside the checkout module and " +
  "follow the existing error handling style. Add tests next to the code you change and keep the " +
  "diff small enough that a reviewer can read it in one sitting without context from this chat.\n\n" +
  "## Acceptance\n- covered by a test\n";

let dir: string;
let server: ReturnType<typeof startDashboardServer>;
let base: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dashboard-plans-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  server = startDashboardServer({
    port: 0,
    dbPath: join(dir, "runs.db"),
    workingDir: dir,
    workspaceDir: dir,
    logDirs: [],
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function proposed(): string {
  const outcome = proposePlan(
    dir,
    {
      title: "Retries",
      goal: "Retry checkout",
      contract: "Use RetryPolicy.",
      tasks: [
        { localId: "a", title: "First", brief: BRIEF, repo: "backend" },
        { localId: "b", title: "Second", brief: BRIEF, repo: "backend", dependsOn: ["a"] },
      ],
    },
    "cli",
  );
  if (!outcome.ok) throw new Error(outcome.errors.join("; "));
  return outcome.plan.id;
}

const post = (path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify(body ?? {}),
  });

describe("plan routes", () => {
  test("lists and reads plans", async () => {
    expect(await (await fetch(`${base}/api/plans`)).json()).toEqual({ plans: [] });
    const id = proposed();
    const list = (await (await fetch(`${base}/api/plans`)).json()) as { plans: { id: string }[] };
    expect(list.plans.map((plan) => plan.id)).toEqual([id]);
    const detail = await fetch(`${base}/api/plans/${id}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ id, status: "draft", tasks: [{}, {}] });
    expect((await fetch(`${base}/api/plans/plan_abc123`)).status).toBe(404);
    expect((await fetch(`${base}/api/plans?status=bogus`)).status).toBe(400);
  });

  test("enqueues once, then reports it already enqueued", async () => {
    const id = proposed();
    const first = await post(`/api/plans/${id}/enqueue`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: "active", alreadyEnqueued: false });
    const second = await post(`/api/plans/${id}/enqueue`);
    expect(await second.json()).toMatchObject({ alreadyEnqueued: true });
    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      expect(store.list()).toHaveLength(2);
    } finally {
      store.close();
    }
    const detail = (await (await fetch(`${base}/api/plans/${id}`)).json()) as {
      tasks: { status: string }[];
    };
    expect(detail.tasks.map((task) => task.status)).toEqual(["pending", "pending"]);
  });

  test("a task's brief is in the response only while the plan is a draft", async () => {
    const tasksOf = async (id: string) =>
      ((await (await fetch(`${base}/api/plans/${id}`)).json()) as { tasks: { brief?: string }[] })
        .tasks;
    const enqueued = proposed();
    expect((await tasksOf(enqueued)).map((task) => task.brief)).toEqual([BRIEF, BRIEF]);
    await post(`/api/plans/${enqueued}/enqueue`);
    const cancelled = proposed();
    await post(`/api/plans/${cancelled}/cancel`);
    for (const id of [enqueued, cancelled]) {
      const tasks = await tasksOf(id);
      expect(tasks).toHaveLength(2);
      for (const task of tasks) expect(task).not.toHaveProperty("brief");
    }
  });

  test("cancels a plan and refuses to enqueue a cancelled one", async () => {
    const id = proposed();
    const cancelled = await post(`/api/plans/${id}/cancel`, { reason: "changed my mind" });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ status: "cancelled", alreadyCancelled: false });
    expect((await post(`/api/plans/${id}/enqueue`)).status).toBe(409);
    expect((await post("/api/plans/plan_abc123/cancel")).status).toBe(404);
  });
});

describe("supervision routes", () => {
  async function activePlan(): Promise<string> {
    const id = proposed();
    expect((await post(`/api/plans/${id}/enqueue`)).status).toBe(200);
    return id;
  }

  test("pauses and resumes the supervisor", async () => {
    const id = await activePlan();
    const paused = await post(`/api/plans/${id}/pause`);
    expect(paused.status).toBe(200);
    expect(await paused.json()).toEqual({ planId: id, paused: true, changed: true });
    expect(await (await fetch(`${base}/api/plans/${id}`)).json()).toMatchObject({
      paused: true,
      supervisor: {
        turns: 0,
        maxTurns: 40,
        personTurns: 0,
        maxTurnsPerTask: 5,
        addedTasks: 0,
        maxAddedTasks: 10,
      },
    });
    expect(await (await post(`/api/plans/${id}/pause`)).json()).toMatchObject({ changed: false });
    const resumed = await post(`/api/plans/${id}/resume`);
    expect(await resumed.json()).toEqual({ planId: id, paused: false, changed: true });
    expect((await post("/api/plans/plan_abc123/pause")).status).toBe(404);
  });

  test("a draft plan cannot be paused", async () => {
    expect((await post(`/api/plans/${proposed()}/pause`)).status).toBe(409);
  });

  test("answers an open question once, with a free-text answer", async () => {
    const id = await activePlan();
    const { PlanStore } = await import("../src/lib/state/plans");
    const plans = new PlanStore(workspaceDbPath(dir));
    const questionId = plans.supervision().addQuestion({
      planId: id,
      question: "Retry the first task?",
      options: ["Yes", "No"],
      askedBy: "rules",
    }).question.id;
    plans.close();

    const detail = (await (await fetch(`${base}/api/plans/${id}`)).json()) as {
      questions: Array<{ id: number; status: string; options: string[] }>;
    };
    expect(detail.questions).toMatchObject([
      { id: questionId, status: "open", options: ["Yes", "No"] },
    ]);
    const listed = (await (await fetch(`${base}/api/plans`)).json()) as {
      plans: Array<{ openQuestions: number }>;
    };
    expect(listed.plans[0]!.openQuestions).toBe(1);

    expect(
      (await post(`/api/plans/${id}/questions/${questionId}/answer`, { answer: " " })).status,
    ).toBe(422);
    const answered = await post(`/api/plans/${id}/questions/${questionId}/answer`, {
      answer: "Yes, once",
    });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ planId: id, questionId, status: "answered" });
    expect(
      (await post(`/api/plans/${id}/questions/${questionId}/answer`, { answer: "No" })).status,
    ).toBe(409);
    expect((await post(`/api/plans/${id}/questions/999/answer`, { answer: "x" })).status).toBe(404);
    const after = (await (await fetch(`${base}/api/plans/${id}`)).json()) as {
      questions: Array<{ status: string; answer: string }>;
      events: Array<{ kind: string }>;
    };
    expect(after.questions[0]).toMatchObject({ status: "answered", answer: "Yes, once" });
    expect(after.events.map((event) => event.kind)).toContain("question_answered");
  });
});
