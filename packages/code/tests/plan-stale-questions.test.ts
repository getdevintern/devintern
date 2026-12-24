/**
 * Plan questions that outlive their reason: a question about an instruction is
 * filed under the task it concerns, a rule question closes when its task moves
 * on, and a person can dismiss any open question.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { DashboardPlans } from "../src/lib/observability/dashboard-plans";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { instructionTaskKey } from "../src/lib/plans/instruction-task";
import { answerPlanQuestion, dismissPlanQuestion } from "../src/lib/plans/plan-controls";
import { instructPlanSupervisor } from "../src/lib/plans/plan-instruct";
import { PlanSupervisor } from "../src/lib/plans/plan-supervisor";
import { readPlanView } from "../src/lib/plans/plan-view";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { buildSupervisorPrompt } from "../src/lib/plans/supervisor-prompt";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { PlanStore } from "../src/lib/state/plans";
import type { PlanTask } from "../src/lib/state/plans";
import { runWorkerPlanAction } from "../src/lib/worker/plans-command";
import { DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS } from "../src/lib/workspace/config-assistant";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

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
  "## Goal\nAdd retries.\n\nChange only the files named here and keep the public API stable. " +
  "Write the code in small commits and keep the existing style of the surrounding module. " +
  "Do not touch unrelated modules, configuration, or generated files in this change.\n\n" +
  "## Acceptance\n- covered by a test\n";

let dir: string;
let planId: string;
let apiKey: string;
let supervisor: PlanSupervisor;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-stale-questions-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  const proposed = proposePlan(
    dir,
    {
      title: "Retries",
      goal: "Retry checkout",
      contract: "Use RetryPolicy.",
      tasks: [{ localId: "api", title: "API", brief: BRIEF, repo: "backend" }],
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  planId = proposed.plan.id;
  const enqueued = enqueuePlan({ workspaceDir: dir, planId, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  apiKey = enqueued.tasks[0]!.taskKey;
  // Every turn declines: it runs and changes nothing.
  supervisor = new PlanSupervisor({
    workspaceDir: dir,
    settings: () => ({
      conformanceReview: false,
      maxSupervisorTurns: 10,
      maxTurnsPerTask: 5,
      maxAutoRetries: 3,
    }),
    assistant: () => ({
      settings: { enabled: true, maxConcurrentTurns: DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS },
      checkoutPaths: [],
    }),
    harnessChain: () => ["claude-code"],
    supportedHarnesses: () => ["claude-code"],
    usageLimits: { limitedUntil: () => null, record: () => 0 },
    log: () => {},
    startBridge: async () => ({
      socketPath: join(dir, "x.sock"),
      token: "t",
      close: async () => {},
    }),
    launcher: async () => ({ done: Promise.resolve(), kill: () => {} }),
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function withPlans<T>(fn: (plans: PlanStore) => T): T {
  const plans = new PlanStore(workspaceDbPath(dir));
  try {
    return fn(plans);
  } finally {
    plans.close();
  }
}

function withQueue<T>(fn: (queue: InjectedTaskStore) => T): T {
  const queue = new InjectedTaskStore(workspaceDbPath(dir));
  try {
    return fn(queue);
  } finally {
    queue.close();
  }
}

async function pass(): Promise<void> {
  await supervisor.tick();
  await supervisor.idle();
}

const view = () => readPlanView(dir, planId, 200)!;
const open = () => view().questions.filter((question) => question.status === "open");

function startTask(): void {
  withQueue((queue) => {
    expect(queue.claimNext()?.taskKey).toBe(apiKey);
  });
}

function cancelRun(): void {
  withQueue((queue) => {
    expect(queue.cancelRunning(apiKey, { actor: "cli" }).outcome).toBe("cancelled");
  });
}

function ask(question: string, askedBy: string): number {
  return withPlans(
    (plans) =>
      plans.supervision().addQuestion({ planId, taskKey: apiKey, question, askedBy }).question.id,
  );
}

async function decline(message: string) {
  const outcome = instructPlanSupervisor(dir, planId, { message }, "cli");
  expect(outcome.ok).toBe(true);
  await pass();
  return open().find((question) => question.question.includes("did not act"))!;
}

describe("instructionTaskKey", () => {
  const task = (localId: string, taskKey: string) => ({ localId, taskKey }) as PlanTask;
  const tasks = [task("t-1", "local-first"), task("docs", "local-first-docs")];
  const ids: Record<string, number> = { "local-first": 41, "local-first-docs": 42 };
  const queue = {
    getByTaskKey: (key: string) => ({ id: ids[key] }) as never,
  };
  const link = (message: string) => instructionTaskKey({ message, tasks, queue });

  test("a task key or queue id in the message names the task", () => {
    expect(link("rewrite local-first please")).toBe("local-first");
    expect(link("rewrite `local-first-docs`")).toBe("local-first-docs");
    expect(link("stop task #42")).toBe("local-first-docs");
    expect(link("stop queue id 41")).toBe("local-first");
  });

  test("naming several tasks, or none, is plan-wide", () => {
    expect(link("do local-first before local-first-docs")).toBeUndefined();
    expect(link("make it faster")).toBeUndefined();
  });

  test("plan-wide wording is plan-wide even when it names one task", () => {
    expect(link("Use tabs in every task of this plan, including local-first")).toBeUndefined();
    expect(link("Use tabs everywhere, e.g. in local-first")).toBeUndefined();
    expect(link("Apply what local-first does to the whole plan")).toBeUndefined();
  });
});

describe("closing stale questions", () => {
  test("a declined instruction about a running task closes once the task is cancelled", async () => {
    startTask();
    await pass();
    const question = await decline(`Change the brief of ${apiKey}`);
    expect(question.taskKey).toBe(apiKey);
    expect(view().supervisor.state).toBe("waiting_for_answer");

    cancelRun();
    await pass();
    expect(open()).toEqual([]);
    expect(view().questions[0]).toMatchObject({
      status: "answered",
      answer: "The run was cancelled.",
      answeredBy: "system",
    });
    expect(view().supervisor.state).not.toBe("waiting_for_answer");
  });

  test("and it closes when the task is resumed and starts again", async () => {
    startTask();
    withQueue((queue) => queue.finish(queue.getByTaskKey(apiKey)!.id, "failed", "boom"));
    // The failure's own handling is not under test: skip past it.
    withPlans((plans) =>
      plans.supervision().setEventCursor(planId, plans.events(planId, 100).at(-1)!.id),
    );
    const question = await decline(`Change the brief of ${apiKey}`);
    expect(question.taskKey).toBe(apiKey);
    withQueue((queue) => expect(queue.requeueSettled(apiKey)).toBeTruthy());
    startTask();
    await pass();
    expect(view().questions.find((q) => q.id === question.id)).toMatchObject({
      status: "answered",
      answer: "The task started again.",
    });
  });

  test("a plan-wide instruction question stays open across task restarts", async () => {
    const question = await decline("Use tabs everywhere");
    expect(question.taskKey).toBeUndefined();
    startTask();
    await pass();
    cancelRun();
    await pass();
    expect(open().map((q) => q.id)).toContain(question.id);
  });

  function failAndRequeue(): void {
    withQueue((queue) => {
      queue.finish(queue.getByTaskKey(apiKey)!.id, "failed", "boom");
      expect(queue.requeueSettled(apiKey)).toBeTruthy();
    });
    // The failure's own handling is not under test: skip past it.
    withPlans((plans) =>
      plans.supervision().setEventCursor(planId, plans.events(planId, 100).at(-1)!.id),
    );
  }

  test("an instruction about a pending task survives its first start and closes on a restart", async () => {
    const question = await decline(`Before ${apiKey} starts, it must use exponential backoff`);
    expect(question.taskKey).toBe(apiKey);
    startTask();
    await pass();
    expect(open().map((q) => q.id)).toContain(question.id);

    failAndRequeue();
    startTask();
    await pass();
    expect(view().questions.find((q) => q.id === question.id)).toMatchObject({
      status: "answered",
      answer: "The task started again.",
    });
  });

  test("an instruction about a pending task closes when the task is cancelled", async () => {
    const question = await decline(`Change the brief of ${apiKey}`);
    startTask();
    cancelRun();
    await pass();
    expect(view().questions.find((q) => q.id === question.id)!.answer).toBe(
      "The run was cancelled.",
    );
  });

  test.each(["start", "cancel"])(
    "a task %s recorded before the instruction question was asked does not close it",
    async (event) => {
      startTask();
      if (event === "cancel") cancelRun();
      const id = withPlans(
        (plans) =>
          plans.supervision().addQuestion({
            planId,
            taskKey: apiKey,
            question: "Asked after the event?",
            askedBy: "rules",
            closesAfter: { taskPending: false },
          }).question.id,
      );
      await pass();
      expect(open().map((q) => q.id)).toContain(id);
    },
  );

  test("a plan-wide instruction naming one task stays open when that task restarts", async () => {
    startTask();
    await pass();
    const question = await decline(`Use tabs in every task of this plan, including ${apiKey}`);
    expect(question.taskKey).toBeUndefined();
    failAndRequeue();
    startTask();
    await pass();
    expect(open().map((q) => q.id)).toContain(question.id);
  });

  test("cancelling closes the task's rule questions and leaves the supervisor's open", async () => {
    startTask();
    await pass();
    const rule = ask("Rule question?", "rules");
    const own = ask("Supervisor question?", "supervisor");
    cancelRun();
    await pass();
    expect(open().map((q) => q.id)).toEqual([own]);
    expect(view().questions.find((q) => q.id === rule)!.answer).toBe("The run was cancelled.");
  });

  test("a follow-up task that fixes the task supersedes its rule questions", async () => {
    const rule = ask("Rule question?", "rules");
    const own = ask("Supervisor question?", "supervisor");
    withPlans((plans) =>
      plans.appendEvent(planId, "supervisor_add_task", "supervisor", {
        localId: "fix-1",
        fixes: ["api"],
      }),
    );
    await pass();
    expect(open().map((q) => q.id)).toEqual([own]);
    expect(view().questions.find((q) => q.id === rule)!.answer).toBe(
      "The task was superseded by follow-up task fix-1.",
    );
  });

  test("rule questions of a task that is no longer in the plan close", async () => {
    const id = withPlans(
      (plans) =>
        plans
          .supervision()
          .addQuestion({ planId, taskKey: "local-gone", question: "Gone?", askedBy: "rules" })
          .question.id,
    );
    await pass();
    expect(view().questions.find((q) => q.id === id)!.answer).toBe(
      "The task was removed from the plan.",
    );
  });

  test("accepting an unacted-instruction question does not accept the task's review gaps", async () => {
    const question = await decline(`Change the brief of ${apiKey}`);
    expect(answerPlanQuestion(dir, planId, question.id, "accept", "cli").ok).toBe(true);
    const event = view().events.find((e) => e.kind === "accept_verdict")!;
    expect(event.detail).toEqual({ questionId: question.id });
  });
});

describe("dismissing a question", () => {
  async function cli(args: string[]) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runWorkerPlanAction("dismiss", [...args, "--workspace", dir], {
      log: (message) => stdout.push(message),
      error: (message) => stderr.push(message),
    });
    return { exitCode, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  async function mcp(args: Record<string, unknown>) {
    const server = createDevinternMcpServer({ workspaceDir: dir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: "dismiss_plan_question", arguments: args });
      return {
        failed: result.isError === true,
        body: result.structuredContent as Record<string, unknown>,
      };
    } finally {
      await client.close();
    }
  }

  test("closes it, unblocks the supervisor, and asks for no turn", async () => {
    const id = ask("Still needed?", "supervisor");
    expect(view().supervisor.state).toBe("waiting_for_answer");
    const result = await cli([planId, String(id), "--reason", "handled by hand"]);
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: `✅ Dismissed question #${id} on ${planId}.`,
    });
    expect(view().supervisor.state).toBe("idle");
    expect(view().questions[0]).toMatchObject({
      status: "answered",
      answer: "handled by hand",
      answeredBy: "dismissed:cli",
    });
    expect(view().events.map((e) => e.kind)).toContain("question_dismissed");
    expect(withPlans((plans) => plans.supervision().pendingTriggers(planId))).toEqual([]);
  });

  test("fails on an answered, a dismissed and an unknown question", async () => {
    const answered = ask("Answered?", "supervisor");
    answerPlanQuestion(dir, planId, answered, "yes", "cli");
    const already = await cli([planId, String(answered)]);
    expect(already.exitCode).toBe(1);
    expect(already.stderr).toContain(`question ${answered} was already answered`);

    const dismissed = ask("Dismissed?", "supervisor");
    expect((await cli([planId, String(dismissed)])).exitCode).toBe(0);
    const again = await cli([planId, String(dismissed)]);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain(`question ${dismissed} was already dismissed`);

    const unknown = await cli([planId, "999"]);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain(`question 999 not found on ${planId}`);
  });

  test("--json and the MCP tool return the same result and the same errors", async () => {
    const first = ask("First?", "supervisor");
    const second = ask("Second?", "supervisor");
    const viaCli = await cli([planId, String(first), "--json"]);
    expect(viaCli.exitCode).toBe(0);
    const cliBody = JSON.parse(viaCli.stdout) as Record<string, unknown>;
    expect(cliBody).toEqual({
      planId,
      questionId: first,
      status: "answered",
      dismissed: true,
      answeredBy: "dismissed:cli",
    });
    const viaMcp = await mcp({ planId, questionId: second });
    expect(viaMcp).toEqual({
      failed: false,
      body: { ...cliBody, questionId: second, answeredBy: "dismissed:mcp" },
    });

    const refusedCli = await cli([planId, String(first), "--json"]);
    const refusedMcp = await mcp({ planId, questionId: first });
    expect(refusedCli.exitCode).toBe(1);
    expect(refusedMcp.failed).toBe(true);
    expect(JSON.parse(refusedCli.stdout)).toMatchObject({
      errorCode: "conflict",
      message: `question ${first} was already dismissed`,
    });
    expect(refusedMcp.body).toMatchObject({
      errorCode: "conflict",
      message: `question ${first} was already dismissed`,
    });
  });

  test("the dashboard route dismisses, and refuses a second time with 409", async () => {
    const id = ask("From the dashboard?", "rules");
    const routes = new DashboardPlans(dir);
    const path = `/api/plans/${planId}/questions/${id}/dismiss`;
    expect(await routes.routeWrite(path, "dashboard", async () => ({}))).toEqual({
      status: 200,
      body: { planId, questionId: id, status: "answered", dismissed: true },
    });
    expect((await routes.routeWrite(path, "dashboard", async () => ({})))?.status).toBe(409);
  });

  test("the next supervisor turn sees it as dismissed", () => {
    const id = ask("Rename the flag?", "supervisor");
    expect(dismissPlanQuestion(dir, planId, id, "no longer relevant", "cli").ok).toBe(true);
    const prompt = buildSupervisorPrompt({
      plan: withPlans((plans) => plans.get(planId)!),
      tasks: [],
      focus: [],
      planTriggers: [],
      instructions: [],
      questions: view().questions,
      turn: { used: 1, max: 10 },
    } as never);
    expect(prompt).toContain("(dismissed by cli: not answered, and nothing to act on)");
    expect(prompt).toContain("no longer relevant");
    expect(prompt).not.toContain("answered by dismissed");
  });
});
