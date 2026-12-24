/**
 * Orchestrator plan messages to the T3 Code thread that proposed the plan,
 * end to end against a real queue database and a fake `t3` executable.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildPlanEndMessage,
  buildPlanQuestionMessage,
  MAX_PLAN_THREAD_MESSAGE_CHARS,
} from "../src/lib/notifications/plan-thread-message";
import { TaskThreadReporter } from "../src/lib/notifications/task-thread-delivery";
import { showT3Thread } from "../src/lib/notifications/t3-thread";
import { cancelPlan } from "../src/lib/plans/cancel-plan";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { answerPlanQuestion, dismissPlanQuestion } from "../src/lib/plans/plan-controls";
import { notifyPlanBlocked } from "../src/lib/plans/plan-notifications";
import { PLAN_OPERATIONS } from "../src/lib/plans/plan-operations";
import { PlanSupervisor } from "../src/lib/plans/plan-supervisor";
import type { PlanTaskView } from "../src/lib/plans/plan-view";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import {
  planThreadTarget,
  PlanThreadReportStore,
  queuePlanThreadReport,
} from "../src/lib/state/plan-thread-reports";
import { PlanStore } from "../src/lib/state/plans";
import { RunStore } from "../src/lib/state/run-recorder";
import { runWorkerPlanAction } from "../src/lib/worker/plans-command";
import { DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS } from "../src/lib/workspace/config-assistant";
import { workspaceDbPath } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

const WORKSPACE_TOML = `[workspace]
dashboard = true
dashboard_port = 4999

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

const FAKE_T3 = `#!/bin/sh
DIR=$(dirname "$0")
if [ "$1" = "thread" ] && [ "$2" = "show" ]; then
  if [ "$(cat "$DIR/show-mode" 2>/dev/null)" = "pending" ]; then
    printf '{"thread":{"id":"%s","pendingRequestCount":1,"archived":false}}\\n' "$3"
  else
    printf '{"thread":{"id":"%s","pendingRequestCount":0,"archived":false}}\\n' "$3"
  fi
  exit 0
fi
if [ "$1" = "thread" ] && [ "$2" = "send" ]; then
  if [ "$(cat "$DIR/send-mode" 2>/dev/null)" = "fail" ]; then echo "send failed" >&2; exit 1; fi
  printf '=== SEND:%s ===\\n' "$3" >> "$DIR/messages.log"
  cat >> "$DIR/messages.log"
  printf '\\n' >> "$DIR/messages.log"
  exit 0
fi
exit 2
`;

const THREAD = "thread-plan-1";
const brief = (what: string) =>
  `## Goal\n${what}. Change only the files named here and keep the public API stable.\n\n` +
  "## Acceptance\n- the new behavior is covered by a test\n- `bun run test` passes\n";

const PLAN = {
  title: "Checkout retries",
  goal: "Retry failed checkout calls",
  contract: "Use `RetryPolicy` from `src/retry.ts`.",
  tasks: [
    { localId: "api", title: "API retry", brief: brief("Add retry to the API"), repo: "backend" },
    {
      localId: "ui",
      title: "UI banner",
      brief: brief("Show a banner"),
      repo: "backend",
      dependsOn: ["api"],
    },
  ],
};

let root: string;
let dir: string;
let fakeDir: string;
let fakePath: string;
let dbPath: string;
const reporters: TaskThreadReporter[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plan-thread-report-"));
  dir = join(root, "ws");
  fakeDir = join(root, "t3");
  mkdirSync(dir);
  mkdirSync(fakeDir);
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  fakePath = join(fakeDir, "t3");
  writeFileSync(fakePath, FAKE_T3);
  chmodSync(fakePath, 0o755);
  dbPath = workspaceDbPath(dir);
});

afterEach(() => {
  for (const reporter of reporters.splice(0)) reporter.close();
  rmSync(root, { recursive: true, force: true });
});

function threadEnv(threadId: string = THREAD): NodeJS.ProcessEnv {
  return { T3CODE_THREAD_ID: threadId, T3CODE_CLI_PATH: fakePath };
}

async function operation(
  name: string,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const found = PLAN_OPERATIONS.find((candidate) => candidate.name === name)!;
  return (await found.handler(input, {
    workspaceDir: dir,
    env,
    answerActor: "test",
    enforcesDelegationPolicy: false,
  })) as Record<string, unknown>;
}

async function propose(
  env: NodeJS.ProcessEnv = threadEnv(),
  extra: Record<string, unknown> = {},
): Promise<string> {
  return String((await operation("propose_plan", { ...PLAN, ...extra }, env)).planId);
}

function withQueue<T>(fn: (queue: InjectedTaskStore) => T): T {
  const queue = new InjectedTaskStore(dbPath);
  try {
    return fn(queue);
  } finally {
    queue.close();
  }
}

function withPlans<T>(fn: (plans: PlanStore) => T): T {
  const plans = new PlanStore(dbPath);
  try {
    return fn(plans);
  } finally {
    plans.close();
  }
}

function withDb<T>(fn: (db: Database) => T): T {
  const db = new Database(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Enqueue the way the dashboard does: no caller thread. */
function enqueueFromDashboard(planId: string): { api: string; ui: string } {
  const outcome = enqueuePlan({ workspaceDir: dir, planId, actor: "dashboard" });
  if (!outcome.ok) throw new Error(outcome.error);
  return {
    api: outcome.tasks.find((task) => task.localId === "api")!.taskKey,
    ui: outcome.tasks.find((task) => task.localId === "ui")!.taskKey,
  };
}

/** Claim the next pending task, record its run and pull request, and settle it as done. */
function settleWithPr(prNumber: number): void {
  const runs = new RunStore(dbPath);
  try {
    withQueue((queue) => {
      const claimed = queue.claimNext()!;
      const runId = runs.createRun({
        origin: "local",
        tracker: "local",
        taskKey: claimed.taskKey,
        repo: claimed.repo,
        branch: `feature/${claimed.taskKey}`,
        harness: "codex",
      });
      runs.setRunPr(runId, {
        url: `https://github.com/acme/backend/pull/${prNumber}`,
        prNumber,
      });
      runs.finishRun(runId, "succeeded");
      queue.finish(claimed.id, "done");
    });
  } finally {
    runs.close();
  }
}

/** One supervisor pass of a fresh supervisor (so repeated calls also cover restarts). */
async function supervisorPass(): Promise<void> {
  const supervisor = new PlanSupervisor({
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
  await supervisor.tick();
  await supervisor.idle();
  supervisor.stop();
}

function reporter(
  overrides: Partial<ConstructorParameters<typeof TaskThreadReporter>[0]> = {},
): TaskThreadReporter {
  const created = new TaskThreadReporter({
    workspaceDir: dir,
    dbPath,
    maxAttempts: 3,
    retryBackoffMs: () => 0,
    log: { info: () => {}, warn: () => {} },
    ...overrides,
  });
  reporters.push(created);
  return created;
}

function messages(): string[] {
  const path = join(fakeDir, "messages.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/^(?==== SEND:)/m);
}

const reportRows = (planId: string) => withDb((db) => new PlanThreadReportStore(db).list(planId));
const openQuestions = (planId: string) =>
  withPlans((plans) => plans.supervision().questions(planId, "open"));

/** Cancel the first task, which blocks its dependent and raises a question. */
async function blockOnCancelledTask(planId: string, api: string) {
  withQueue((queue) => queue.cancel(api, { actor: "cli" }));
  await supervisorPass();
  const questions = openQuestions(planId);
  expect(questions).toHaveLength(1);
  return questions[0]!;
}

describe("the plan's thread", () => {
  test("the proposer's thread is kept when the dashboard enqueues the plan", async () => {
    const planId = await propose();
    enqueueFromDashboard(planId);
    expect(withDb((db) => planThreadTarget(db, planId))).toEqual({
      host: "t3",
      threadId: THREAD,
      cliPath: fakePath,
    });
  });

  test("another caller's enqueue_plan does not replace the proposer's thread", async () => {
    const planId = await propose();
    await operation("enqueue_plan", { planId }, threadEnv("thread-other"));
    expect(withDb((db) => planThreadTarget(db, planId))?.threadId).toBe(THREAD);
  });

  test("a plan without a thread records the enqueuing caller's", async () => {
    const planId = await propose({});
    await operation("enqueue_plan", { planId }, threadEnv("thread-enqueuer"));
    expect(withDb((db) => planThreadTarget(db, planId))?.threadId).toBe("thread-enqueuer");
  });

  test.each([{ notify_thread: false }, { no_notify_thread: true }])(
    "a proposer's opt-out %p holds through enqueue_plan",
    async (optOut) => {
      const planId = await propose(threadEnv(), optOut);
      await operation("enqueue_plan", { planId }, threadEnv());
      expect(withDb((db) => planThreadTarget(db, planId))).toBeUndefined();
    },
  );

  test("enqueue_plan with notify_thread false records nothing", async () => {
    const planId = await propose({});
    await operation("enqueue_plan", { planId, notify_thread: false }, threadEnv());
    expect(withDb((db) => planThreadTarget(db, planId))).toBeUndefined();
  });

  test.each([{ notify_thread: false }, { no_notify_thread: true }])(
    "enqueue_plan with %p opts out a plan proposed with a thread",
    async (optOut) => {
      const planId = await propose();
      await operation("enqueue_plan", { planId, ...optOut }, threadEnv());
      withDb((db) => {
        expect(planThreadTarget(db, planId)).toBeUndefined();
        queuePlanThreadReport(db, planId, { kind: "end" }, Date.now());
      });
      expect(reportRows(planId)).toEqual([]);
    },
  );

  test("an opt-out on an enqueue_plan retry clears the thread and drops waiting messages", async () => {
    const planId = await propose();
    enqueueFromDashboard(planId);
    withDb((db) => queuePlanThreadReport(db, planId, { kind: "end" }, Date.now()));
    expect(reportRows(planId).map((row) => row.status)).toEqual(["pending"]);
    const result = await operation("enqueue_plan", { planId, no_notify_thread: true }, threadEnv());
    expect(result.alreadyEnqueued).toBe(true);
    expect(withDb((db) => planThreadTarget(db, planId))).toBeUndefined();
    expect(reportRows(planId).map((row) => row.status)).toEqual(["dropped"]);
  });

  test("thread_id wins over the environment", async () => {
    const planId = await propose(threadEnv(), { thread_id: "thread-explicit" });
    expect(withDb((db) => planThreadTarget(db, planId))?.threadId).toBe("thread-explicit");
  });

  test("an invalid thread id warns and the plan is stored without one", async () => {
    const result = await operation("propose_plan", { ...PLAN, thread_id: "--bad id" }, {});
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual(expect.stringContaining("invalid T3 Code thread id"));
    expect(withDb((db) => planThreadTarget(db, String(result.planId)))).toBeUndefined();
  });

  test("worker plans propose and enqueue capture the shell's thread and honor the flag", async () => {
    const run = async (
      action: "propose" | "enqueue",
      args: string[],
    ): Promise<Record<string, unknown>> => {
      const out: string[] = [];
      const code = await runWorkerPlanAction(action, [...args, "--json", "--workspace", dir], {
        env: threadEnv(),
        readStdin: () => JSON.stringify(PLAN),
        log: (message) => out.push(message),
        error: () => {},
      });
      expect(code).toBe(0);
      return JSON.parse(out.join("")) as Record<string, unknown>;
    };
    const captured = String((await run("propose", ["--file", "-"])).planId);
    expect(withDb((db) => planThreadTarget(db, captured))?.threadId).toBe(THREAD);

    const optedOut = String((await run("propose", ["--file", "-", "--no-notify-thread"])).planId);
    await run("enqueue", [optedOut]);
    expect(withDb((db) => planThreadTarget(db, optedOut))).toBeUndefined();

    const bare = await propose({});
    await run("enqueue", [bare, "--no-notify-thread"]);
    expect(withDb((db) => planThreadTarget(db, bare))).toBeUndefined();

    await run("enqueue", [captured, "--no-notify-thread"]);
    expect(withDb((db) => planThreadTarget(db, captured))).toBeUndefined();
  });

  test("an existing database without the thread columns migrates", () => {
    mkdirSync(join(dbPath, ".."), { recursive: true });
    withDb((db) => {
      db.run(`
        CREATE TABLE plans (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, contract TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft', created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        )
      `);
      db.run("INSERT INTO plans VALUES ('plan_old', 'Old', 'g', 'c', 'draft', 'cli', 1, 1)");
    });
    withPlans((plans) => expect(plans.get("plan_old")?.title).toBe("Old"));
    withDb((db) => {
      expect(planThreadTarget(db, "plan_old")).toBeUndefined();
      expect(new PlanThreadReportStore(db).list("plan_old")).toEqual([]);
    });
  });
});

describe("plan messages", () => {
  test("a completed plan sends one message with each task's PR and the dashboard link", async () => {
    const planId = await propose();
    enqueueFromDashboard(planId);
    settleWithPr(11);
    await supervisorPass();
    settleWithPr(12);
    // One pass records the PR on the plan's event log, the next one completes it.
    await supervisorPass();
    await supervisorPass();
    expect(withPlans((plans) => plans.get(planId)?.status)).toBe("completed");

    expect((await reporter().tick()).sent).toBe(1);
    const sent = messages();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toStartWith(`=== SEND:${THREAD} ===`);
    expect(sent[0]).toContain(`Plan ${planId} — Checkout retries`);
    expect(sent[0]).toContain("Outcome: completed (2 of 2 tasks done)");
    expect(sent[0]).toContain("- api API retry: done, https://github.com/acme/backend/pull/11");
    expect(sent[0]).toContain("- ui UI banner: done, https://github.com/acme/backend/pull/12");
    expect(sent[0]).toContain(`/#/plans/${planId}`);
  });

  test("a plan's tasks never send their own message, including ones added later", async () => {
    const planId = await propose();
    enqueueFromDashboard(planId);
    withQueue((queue) => {
      const { task } = queue.enqueue({
        taskKey: "local-fix-up",
        repo: "backend",
        title: "Fix-up",
        body: "",
        taskFile: join(root, "fix-up.md"),
        // Even a task that somehow carries a thread of its own stays silent.
        threadTarget: { host: "t3", threadId: THREAD, cliPath: fakePath },
      });
      withPlans((plans) =>
        plans.addTask(planId, {
          localId: "fix-1",
          title: "Fix-up",
          brief: "fix",
          repo: "backend",
          dependsOn: [],
          taskKey: task.taskKey,
        }),
      );
      for (;;) {
        const claimed = queue.claimNext([], Number.MAX_SAFE_INTEGER);
        if (!claimed) break;
        queue.finish(claimed.id, "done");
      }
      expect(queue.getByTaskKey(task.taskKey)?.status).toBe("done");
    });

    expect(await reporter().tick()).toMatchObject({ discovered: 0, sent: 0 });
    expect(messages()).toEqual([]);

    await supervisorPass();
    await supervisorPass();
    expect(await reporter().tick()).toMatchObject({ discovered: 0, sent: 1 });
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("- fix-1 Fix-up: done");
  });

  test("a plan blocked by a cancelled task sends one message, for its question", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    const question = await blockOnCancelledTask(planId, api);
    expect(reportRows(planId).map((row) => row.kind)).toEqual(["question"]);

    expect((await reporter().tick()).sent).toBe(1);
    const sent = messages();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`Question ${question.id}: ${question.question}`);
    expect(sent[0]).toContain("- Run the dependents without it");
    expect(sent[0]).toContain("Do not invent an answer");
    expect(sent[0]).toContain(
      `answer_plan_question tool (planId "${planId}", questionId ${question.id})`,
    );
    expect(sent[0]).toContain(`/#/plans/${planId}`);
  });

  test("a blocker without a question gets its own message, once", async () => {
    const planId = await propose();
    enqueueFromDashboard(planId);
    withDb((db) => {
      notifyPlanBlocked(db, { id: planId, title: PLAN.title }, "api cannot start");
      notifyPlanBlocked(db, { id: planId, title: PLAN.title }, "api cannot start");
    });
    expect((await reporter().tick()).sent).toBe(1);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("is blocked\napi cannot start");
  });

  test("a plan that ends blocked reports the outcome after its question", async () => {
    const planId = await propose();
    const { api, ui } = enqueueFromDashboard(planId);
    const question = await blockOnCancelledTask(planId, api);
    expect((await reporter().tick()).sent).toBe(1);

    expect(dismissPlanQuestion(dir, planId, question.id, "leave it", "dashboard").ok).toBe(true);
    withQueue((queue) => queue.cancel(ui, { actor: "cli" }));
    await supervisorPass();
    expect(withPlans((plans) => plans.report(planId)?.outcome)).toBe("blocked");

    expect((await reporter().tick()).sent).toBe(1);
    const sent = messages();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("Outcome: ended blocked: some tasks did not finish (0 of 2");
    expect(sent[1]).toContain("- api API retry: cancelled, no PR");
    expect(sent[1]).toContain("- ui UI banner: cancelled, no PR");
  });

  test("a question answered before delivery is dropped", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    const question = await blockOnCancelledTask(planId, api);
    expect(answerPlanQuestion(dir, planId, question.id, "Retry api", "dashboard").ok).toBe(true);

    expect(await reporter().tick()).toMatchObject({ sent: 0, retried: 0, gaveUp: 0 });
    expect(messages()).toEqual([]);
    expect(reportRows(planId).map((row) => row.status)).toEqual(["dropped"]);
  });

  test("a question answered while the thread is being checked is dropped", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    const question = await blockOnCancelledTask(planId, api);
    const subject = reporter({
      showThread: async (target, options) => {
        answerPlanQuestion(dir, planId, question.id, "Retry api", "dashboard");
        return showT3Thread(target, options);
      },
    });
    expect((await subject.tick()).sent).toBe(0);
    expect(messages()).toEqual([]);
    expect(reportRows(planId).map((row) => row.status)).toEqual(["dropped"]);
  });

  test("a cancelled plan is silent, including a question that was still waiting", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    await blockOnCancelledTask(planId, api);
    expect(cancelPlan(dir, planId, "dashboard").ok).toBe(true);
    expect(withPlans((plans) => plans.report(planId)?.outcome)).toBe("cancelled");

    expect((await reporter().tick()).sent).toBe(0);
    expect(messages()).toEqual([]);
    expect(reportRows(planId).map((row) => row.kind)).toEqual(["question"]);
  });

  test("messages are held while the thread has a pending request", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    await blockOnCancelledTask(planId, api);
    writeFileSync(join(fakeDir, "show-mode"), "pending");
    const subject = reporter();
    expect(await subject.tick()).toMatchObject({ sent: 0, retried: 1 });
    expect(messages()).toEqual([]);

    writeFileSync(join(fakeDir, "show-mode"), "ok");
    expect((await subject.tick()).sent).toBe(1);
  });

  test("a delivery failure is bounded and leaves the plan untouched", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    await blockOnCancelledTask(planId, api);
    writeFileSync(join(fakeDir, "send-mode"), "fail");
    const subject = reporter();
    expect((await subject.tick()).retried).toBe(1);
    expect((await subject.tick()).retried).toBe(1);
    expect((await subject.tick()).gaveUp).toBe(1);
    expect(reportRows(planId).map((row) => row.status)).toEqual(["gave_up"]);
    expect(withPlans((plans) => plans.get(planId)?.status)).toBe("active");
    expect(openQuestions(planId)).toHaveLength(1);
  });

  test("no duplicates across supervisor passes and worker restarts", async () => {
    const planId = await propose();
    enqueueFromDashboard(planId);
    settleWithPr(11);
    await supervisorPass();
    settleWithPr(12);
    // One pass records the PR on the plan's event log, the next one completes it.
    await supervisorPass();
    await supervisorPass();

    const first = reporter();
    expect((await first.tick()).sent).toBe(1);
    first.close();
    await supervisorPass();
    await supervisorPass();
    expect((await reporter().tick()).sent).toBe(0);
    expect(messages()).toHaveLength(1);
  });

  test("an open question is not repeated by later passes or a restart", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    await blockOnCancelledTask(planId, api);
    expect((await reporter().tick()).sent).toBe(1);
    await supervisorPass();
    await supervisorPass();
    expect((await reporter().tick()).sent).toBe(0);
    expect(messages()).toHaveLength(1);
  });

  test("a send interrupted by a crash is not repeated after the restart", async () => {
    const planId = await propose();
    const { api } = enqueueFromDashboard(planId);
    await blockOnCancelledTask(planId, api);
    withDb((db) => db.run("UPDATE plan_thread_reports SET status = 'sending'"));
    expect(await reporter().tick()).toMatchObject({ sent: 0, gaveUp: 1 });
    expect(messages()).toEqual([]);
  });

  test("a plan without a thread owes no messages", async () => {
    const planId = await propose({});
    const { api } = enqueueFromDashboard(planId);
    await blockOnCancelledTask(planId, api);
    expect(reportRows(planId)).toEqual([]);
  });
});

describe("plan message text", () => {
  const task = (index: number): PlanTaskView => ({
    localId: `t${index}`,
    title: "A fairly long task title that describes the work in some detail",
    repo: "backend",
    dependsOn: [],
    status: "done",
    result: { outcome: "pr_opened", prUrl: `https://github.com/acme/backend/pull/${index}` },
  });

  test("a long plan is capped and points to the dashboard for the rest", () => {
    const tasks = Array.from({ length: 200 }, (_, index) => task(index));
    const url = "http://localhost:4999/#/plans/plan_long";
    const message = buildPlanEndMessage(
      {
        id: "plan_long",
        title: "Long",
        tasks,
        progress: { total: 200, done: 200, settled: 200 },
      },
      "completed",
      url,
    );
    expect(message.length).toBeLessThanOrEqual(MAX_PLAN_THREAD_MESSAGE_CHARS);
    expect(message).toMatch(/…and \d+ more tasks; see the plan for the rest\./);
    expect(message).toEndWith(`Plan: ${url}`);
  });

  test("a question message shows the recommendation as advice, and only when there is one", () => {
    const plan = { id: "plan_x", title: "T" };
    const question = { id: 3, question: "Ship it?", options: ["Yes", "No"] };
    const message = buildPlanQuestionMessage(
      plan,
      { ...question, recommendation: { option: "No", reason: "It is safer." } },
      undefined,
    );
    expect(message).toContain("- Yes\n- No\nRecommended: No\nWhy: It is safer.\n");
    expect(message).toContain("pick an option yourself, not even the recommended one.");
    const plain = buildPlanQuestionMessage(plan, question, undefined);
    expect(plain).toContain("pick an option yourself.");
    expect(plain).not.toMatch(/recommended/i);
  });

  test("free text is redacted and capped", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const message = buildPlanQuestionMessage(
      { id: "plan_x", title: "Secrets" },
      {
        id: 3,
        question: `The push failed with ${secret}. ${"x".repeat(5000)}`,
        options: [secret],
        recommendation: { option: secret, reason: `Uses ${secret}` },
      },
      undefined,
    );
    expect(message).not.toContain(secret);
    expect(message.length).toBeLessThanOrEqual(MAX_PLAN_THREAD_MESSAGE_CHARS);
    expect(message).toContain("devintern worker plans show plan_x");
  });
});
