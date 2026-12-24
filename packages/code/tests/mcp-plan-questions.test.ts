import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { publishPlanReport } from "../src/lib/plans/plan-report";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { PlanStore } from "../src/lib/state/plans";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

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

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

let dir: string;
let client: Client;
let server: ReturnType<typeof startDashboardServer>;
let base: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcp-plan-questions-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  server = startDashboardServer({
    port: 0,
    dbPath: join(dir, "runs.db"),
    workingDir: dir,
    workspaceDir: dir,
    logDirs: [],
  });
  base = `http://127.0.0.1:${server.port}`;
  const mcp = createDevinternMcpServer({ workspaceDir: dir, env: {}, waitPollIntervalMs: 20 });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function activePlan(): string {
  const proposed = proposePlan(
    dir,
    {
      title: "Retries",
      goal: "Retry checkout",
      contract: "Use RetryPolicy.",
      tasks: [{ localId: "a", title: "First", brief: BRIEF, repo: "backend" }],
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  const enqueued = enqueuePlan({ workspaceDir: dir, planId: proposed.plan.id, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  return proposed.plan.id;
}

function ask(
  planId: string,
  question: string,
  recommendation?: { option: string; reason?: string },
): number {
  const plans = new PlanStore(workspaceDbPath(dir));
  try {
    const { question: added } = plans.supervision().addQuestion({
      planId,
      question,
      options: ["Yes", "No"],
      askedBy: "supervisor:" + planId,
      ...(recommendation ? { recommendation } : {}),
    });
    return added.id;
  } finally {
    plans.close();
  }
}

function finish(planId: string): void {
  const plans = new PlanStore(workspaceDbPath(dir));
  try {
    plans.transition(planId, ["active"], "completed");
    plans.appendEvent(planId, "completed", "system", {});
  } finally {
    plans.close();
  }
}

async function dashboardPlan(planId: string) {
  const response = await fetch(`${base}/api/plans/${planId}`);
  return (await response.json()) as {
    questions: Array<{ id: number; status: string; answer?: string; answeredBy?: string }>;
  };
}

describe("wait_for_plan", () => {
  test("returns at once when a question is open, with the question", async () => {
    const planId = activePlan();
    const questionId = ask(planId, "Retry the failed task?");
    const result = await call("wait_for_plan", { planId, timeoutSeconds: 5 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      reason: "question",
      timedOut: false,
      status: "active",
      questions: [{ id: questionId, question: "Retry the failed task?", options: ["Yes", "No"] }],
    });
  });

  test("returns when a question opens while it waits, and afterQuestionId skips relayed ones", async () => {
    const planId = activePlan();
    const first = ask(planId, "First?");
    const waiting = call("wait_for_plan", { planId, timeoutSeconds: 10, afterQuestionId: first });
    await Bun.sleep(80);
    const second = ask(planId, "Second?");
    const result = await waiting;
    expect(result.structuredContent).toMatchObject({
      reason: "question",
      questions: [{ id: second }],
    });
  });

  test("returns on completion with the final report", async () => {
    const planId = activePlan();
    const waiting = call("wait_for_plan", { planId, timeoutSeconds: 10 });
    await Bun.sleep(80);
    finish(planId);
    publishPlanReport(dir, planId);
    const result = await waiting;
    expect(result.structuredContent).toMatchObject({
      reason: "completed",
      timedOut: false,
      status: "completed",
    });
    expect(String(result.structuredContent!.report)).toContain("# Plan report: Retries");
  });

  test("returns the report even when the plan completed before it was written", async () => {
    const planId = activePlan();
    finish(planId);
    const result = await call("wait_for_plan", { planId, timeoutSeconds: 5 });
    expect(result.structuredContent).toMatchObject({ reason: "completed", status: "completed" });
    expect(String(result.structuredContent!.report)).toContain("# Plan report: Retries");
  });

  test("returns timedOut on timeout", async () => {
    const planId = activePlan();
    const started = Date.now();
    const result = await call("wait_for_plan", { planId, timeoutSeconds: 1 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(result.structuredContent).toMatchObject({
      reason: "timeout",
      timedOut: true,
      timeoutSeconds: 1,
      status: "active",
      questions: [],
    });
  });

  test("an unknown plan is not found, and a draft plan cannot be waited on", async () => {
    const unknown = await call("wait_for_plan", { planId: "plan_abc123", timeoutSeconds: 1 });
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({ errorCode: "not_found" });
    const draft = proposePlan(
      dir,
      {
        title: "Draft",
        goal: "g",
        contract: "",
        tasks: [{ localId: "a", title: "A", brief: BRIEF, repo: "backend" }],
      },
      "cli",
    );
    if (!draft.ok) throw new Error("draft");
    const result = await call("wait_for_plan", { planId: draft.plan.id, timeoutSeconds: 1 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      errorCode: "invalid_arguments",
      message: expect.stringContaining(`devintern worker plans enqueue ${draft.plan.id}`),
      nextSteps: [{ id: "show-plan" }, { id: "enqueue" }],
    });
  });
});

describe("question routing", () => {
  test("list_plan_questions and wait_for_plan carry a recommendation only when there is one", async () => {
    const planId = activePlan();
    const recommendation = { option: "No", reason: "It is safer." };
    ask(planId, "With?", recommendation);
    ask(planId, "Without?");
    for (const result of [
      await call("list_plan_questions", { planId }),
      await call("wait_for_plan", { planId, timeoutSeconds: 5 }),
    ]) {
      const [withOne, without] = result.structuredContent!.questions as object[];
      expect(withOne).toMatchObject({ options: ["Yes", "No"], recommendation });
      expect(without).not.toHaveProperty("recommendation");
    }
  });

  test("list_plan_questions shows open questions; an answer via MCP shows as answered in the dashboard API", async () => {
    const planId = activePlan();
    const questionId = ask(planId, "Retry the failed task?");
    const listed = await call("list_plan_questions", { planId });
    expect(listed.structuredContent).toMatchObject({
      planId,
      questions: [{ id: questionId, status: "open" }],
    });

    const answered = await call("answer_plan_question", {
      planId,
      questionId,
      answer: "Yes, retry it",
    });
    expect(answered.isError).toBeFalsy();
    expect(answered.structuredContent).toMatchObject({ status: "answered", answeredBy: "mcp" });

    const dashboard = await dashboardPlan(planId);
    expect(dashboard.questions[0]).toMatchObject({
      id: questionId,
      status: "answered",
      answer: "Yes, retry it",
      answeredBy: "mcp",
    });
    expect((await call("list_plan_questions", { planId })).structuredContent).toMatchObject({
      questions: [],
    });
    expect(
      (await call("list_plan_questions", { planId, status: "all" })).structuredContent,
    ).toMatchObject({ questions: [{ id: questionId, status: "answered" }] });
    // A wait no longer returns for it.
    const wait = await call("wait_for_plan", { planId, timeoutSeconds: 1 });
    expect(wait.structuredContent).toMatchObject({ reason: "timeout" });
  });

  test("a question answered in the dashboard is closed for MCP too, with who answered", async () => {
    const planId = activePlan();
    const questionId = ask(planId, "Cancel it?");
    const response = await fetch(`${base}/api/plans/${planId}/questions/${questionId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ answer: "No" }),
    });
    expect(response.status).toBe(200);
    const late = await call("answer_plan_question", { planId, questionId, answer: "Yes" });
    expect(late.isError).toBe(true);
    expect(late.structuredContent).toMatchObject({ errorCode: "conflict" });
    const listed = await call("list_plan_questions", { planId, status: "all" });
    const [question] = (listed.structuredContent as { questions: Array<Record<string, unknown>> })
      .questions;
    expect(question).toMatchObject({ status: "answered", answer: "No" });
    expect(String(question!.answeredBy)).toMatch(/^dashboard/);
  });

  test("unknown plans and questions are not found; an empty answer is rejected", async () => {
    const planId = activePlan();
    expect((await call("list_plan_questions", { planId: "plan_abc123" })).isError).toBe(true);
    const missing = await call("answer_plan_question", { planId, questionId: 999, answer: "x" });
    expect(missing.structuredContent).toMatchObject({
      errorCode: "not_found",
      nextSteps: [
        {
          id: "list-plan-questions",
          command: expect.stringContaining(`plans questions ${planId} --status all`),
        },
      ],
    });
    const empty = await client
      .callTool({
        name: "answer_plan_question",
        arguments: { planId, questionId: 1, answer: "" },
      })
      .catch((error: unknown) => ({ isError: true, error }));
    expect((empty as ToolResult).isError).toBe(true);
  });
});

describe("get_plan", () => {
  test("returns the final report of a plan that ended", async () => {
    const planId = activePlan();
    finish(planId);
    publishPlanReport(dir, planId);
    const result = await call("get_plan", { planId });
    expect(result.structuredContent).toMatchObject({
      status: "completed",
      report: { outcome: "blocked" },
    });
    expect(String((result.structuredContent!.report as { markdown: string }).markdown)).toContain(
      "# Plan report: Retries",
    );
  });
});

describe("instruct_plan_supervisor", () => {
  test("records the instruction with the mcp actor; get_plan and the timeline show it", async () => {
    const planId = activePlan();
    const result = await call("instruct_plan_supervisor", {
      planId,
      message: "  retry task a when it fails  ",
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ planId, status: "recorded", actor: "mcp" });
    const plan = (await call("get_plan", { planId })).structuredContent as {
      supervisor: { instructions: Array<{ actor: string; message: string }> };
      events: Array<{ kind: string; actor: string; detail: { message?: string } }>;
    };
    expect(plan.supervisor.instructions).toMatchObject([
      { actor: "mcp", message: "retry task a when it fails" },
    ]);
    expect(plan.events.find((event) => event.kind === "instruction")).toMatchObject({
      actor: "mcp",
      detail: { message: "retry task a when it fails" },
    });
  });

  test("is refused on draft, completed, cancelled and paused plans and unknown ids", async () => {
    const draft = proposePlan(
      dir,
      {
        title: "Draft",
        goal: "g",
        contract: "c",
        tasks: [{ localId: "a", title: "First", brief: BRIEF, repo: "backend" }],
      },
      "cli",
    );
    if (!draft.ok) throw new Error(draft.errors.join("; "));
    const refused = await call("instruct_plan_supervisor", {
      planId: draft.plan.id,
      message: "go",
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ errorCode: "conflict" });
    expect(JSON.stringify(refused)).toContain("draft");

    const ended = activePlan();
    finish(ended);
    expect((await call("instruct_plan_supervisor", { planId: ended, message: "x" })).isError).toBe(
      true,
    );

    const paused = activePlan();
    await call("pause_plan", { planId: paused });
    const pausedResult = await call("instruct_plan_supervisor", { planId: paused, message: "x" });
    expect(pausedResult.structuredContent).toMatchObject({ errorCode: "conflict" });
    expect(JSON.stringify(pausedResult)).toContain("resume");

    const unknown = await call("instruct_plan_supervisor", { planId: "plan_abc123", message: "x" });
    expect(unknown.structuredContent).toMatchObject({ errorCode: "not_found" });
  });

  test("rejects an empty or over-long message", async () => {
    const planId = activePlan();
    for (const message of ["   ", "x".repeat(4001)]) {
      const outcome = await client
        .callTool({ name: "instruct_plan_supervisor", arguments: { planId, message } })
        .catch((error: unknown) => ({ isError: true, error }));
      expect((outcome as ToolResult).isError).toBe(true);
    }
  });
});

describe("POST /api/plans/:id/instruct", () => {
  function instruct(planId: string, body: unknown) {
    return fetch(`${base}/api/plans/${planId}/instruct`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify(body),
    });
  }

  test("records an instruction with the dashboard actor", async () => {
    const planId = activePlan();
    const response = await instruct(planId, { message: " use exponential backoff " });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ planId, status: "recorded" });
    const view = (await (await fetch(`${base}/api/plans/${planId}`)).json()) as {
      supervisor: { instructions: Array<{ actor: string; message: string }> };
    };
    expect(view.supervisor.instructions[0]).toMatchObject({ message: "use exponential backoff" });
    expect(view.supervisor.instructions[0]!.actor).toMatch(/^dashboard/);
  });

  test("validates the body and refuses plans that cannot take one", async () => {
    const planId = activePlan();
    expect((await instruct(planId, { message: "  " })).status).toBe(422);
    expect((await instruct(planId, { message: "x".repeat(4001) })).status).toBe(422);
    expect((await instruct(planId, {})).status).toBe(422);
    expect((await instruct("plan_abc123", { message: "x" })).status).toBe(404);
    finish(planId);
    const ended = await instruct(planId, { message: "x" });
    expect(ended.status).toBe(409);
    const paused = activePlan();
    await call("pause_plan", { planId: paused });
    const response = await instruct(paused, { message: "x" });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain("resume");
  });
});
