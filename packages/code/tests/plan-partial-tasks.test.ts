/**
 * Plan tasks that delivered their work with a caveat: `partial` with an open or
 * merged pull request must not block dependents or raise a "did not finish"
 * question, while everything that does leave them stuck still does.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { evaluateInjectedTaskGate } from "../src/lib/dependencies/injected-gate";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { PlanSupervisor } from "../src/lib/plans/plan-supervisor";
import { readPlanView } from "../src/lib/plans/plan-view";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { SupervisorToolbox } from "../src/lib/plans/supervisor-toolbox";
import type { SupervisorTurnSpec } from "../src/lib/plans/supervisor-turn";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { PlanStore } from "../src/lib/state/plans";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS } from "../src/lib/workspace/config-assistant";
import { workspaceDbPath } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;

const BRIEF =
  "## Goal\nAdd retries.\n\nChange only the files named here and keep the public API stable. " +
  "Write the code in small commits and keep the existing style of the surrounding module. " +
  "Do not touch unrelated modules, configuration, or generated files in this change.\n\n" +
  "## Acceptance\n- covered by a test\n";

const PRE_EXISTING =
  "partial: pre-existing on base: three tests fail the same way on the base commit";
const NOT_APPLICABLE = "partial: one requested check does not apply";

let dir: string;
let planId: string;
let keys: Record<string, string>;
let turns: SupervisorTurnSpec[];
let script: (toolbox: SupervisorToolbox) => void;
let supervisor: PlanSupervisor;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-partial-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  turns = [];
  script = () => {};
  supervisor = new PlanSupervisor({
    workspaceDir: dir,
    settings: () => ({ conformanceReview: false, maxTurnsPerTask: 5, maxAutoRetries: 3 }),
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
    launcher: async (spec) => {
      turns.push(spec);
      script(spec.toolbox);
      return { done: Promise.resolve(), kill: () => {} };
    },
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface TaskInput {
  localId: string;
  repo?: string;
  dependsOn?: string[];
}

function enqueue(tasks: TaskInput[]): void {
  const proposed = proposePlan(
    dir,
    {
      title: "Retries",
      goal: "Retry checkout",
      contract: "Use RetryPolicy.",
      tasks: tasks.map((task) => ({
        title: task.localId.toUpperCase(),
        brief: BRIEF,
        repo: "backend",
        ...task,
      })),
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  planId = proposed.plan.id;
  const enqueued = enqueuePlan({ workspaceDir: dir, planId, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  keys = Object.fromEntries(enqueued.tasks.map((task) => [task.localId, task.taskKey]));
}

const CHAIN: TaskInput[] = [{ localId: "api" }, { localId: "ui", dependsOn: ["api"] }];

function withQueue<T>(fn: (queue: InjectedTaskStore) => T): T {
  const queue = new InjectedTaskStore(workspaceDbPath(dir));
  try {
    return fn(queue);
  } finally {
    queue.close();
  }
}

/** The dependency check's answer for a task, as the worker sees it. */
const gateOf = (localId: string) =>
  withQueue((queue) => evaluateInjectedTaskGate(queue, queue.getByTaskKey(keys[localId]!)!).kind);

/** Claim a task the way the worker does: only when its dependencies allow it. */
function start(localId: string): void {
  expect(gateOf(localId)).toBe("ready");
  withQueue((queue) => {
    const others = Object.values(keys)
      .filter((key) => key !== keys[localId])
      .map((key) => queue.getByTaskKey(key)!.id);
    expect(queue.claimNext(others)?.taskKey).toBe(keys[localId]);
  });
}

/** Finish a started task with its recorded run. */
function finish(
  localId: string,
  run: { reason?: string; pr?: number; status?: "succeeded" | "escalated" | "failed" },
): void {
  const { status = "succeeded" } = run;
  const runs = new RunStore(workspaceDbPath(dir));
  try {
    withQueue((queue) => {
      const row = queue.getByTaskKey(keys[localId]!)!;
      const id = runs.createRun({
        origin: "local",
        tracker: "local",
        taskKey: row.taskKey,
        repo: row.repo,
        branch: `feature/${localId}`,
      });
      if (run.pr !== undefined) {
        const url = `https://github.com/acme/${row.repo}/pull/${run.pr}`;
        runs.setRunPr(id, { url, prNumber: run.pr });
      }
      runs.finishRun(id, status, run.reason);
      queue.finish(
        row.id,
        status === "failed" ? "failed" : "done",
        status === "failed" ? run.reason : undefined,
      );
    });
  } finally {
    runs.close();
  }
}

function closePr(localId: string, pr: number, how: "merged" | "closed"): void {
  const state = new WorkerState(workspaceDbPath(dir));
  try {
    state.recordAgentPr({ repo: "acme/backend", prNumber: pr, taskKey: keys[localId]! });
    state.markAgentPrClosed("acme/backend", pr, how);
  } finally {
    state.close();
  }
}

async function pass(): Promise<void> {
  await supervisor.tick();
  await supervisor.idle();
}

const view = () => readPlanView(dir, planId, 500)!;
const events = (kind: string) => view().events.filter((event) => event.kind === kind);
const openQuestions = () => view().questions.filter((question) => question.status === "open");

function unresolvedNotifications(kind: string): number {
  const db = new Database(workspaceDbPath(dir), { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'notifications'").get()) return 0;
    return db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM notifications WHERE kind = ? AND resolved_at IS NULL",
      )
      .get(kind)!.n;
  } finally {
    db.close();
  }
}

function expectNothingAsked(): void {
  expect(view().questions).toEqual([]);
  expect(events("dependents_blocked")).toEqual([]);
  expect(unresolvedNotifications("plan_question")).toBe(0);
  expect(unresolvedNotifications("plan_blocked")).toBe(0);
}

const accept = (task: string, reason: string) => (toolbox: SupervisorToolbox) =>
  expect(toolbox.call("accept_verdict", { task, reason })).toMatchObject({ ok: true });

describe("partial with a pull request", () => {
  test("a failure that predates the task asks nothing, and the dependents start on the PR", async () => {
    enqueue([...CHAIN, { localId: "docs", dependsOn: ["ui"] }]);
    script = accept("api", "The same tests fail on the base commit.");
    start("api");
    finish("api", { reason: PRE_EXISTING, pr: 11 });
    await pass();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain(PRE_EXISTING);
    expectNothingAsked();
    expect(events("needs_judgment")[0]!.detail).toMatchObject({
      localId: "api",
      trigger: "partial",
      reason: PRE_EXISTING,
    });
    start("ui");
    await pass();
    expect(turns).toHaveLength(1);
    expectNothingAsked();
  });

  test("a turn that accepts the result is recorded and not turned into a question", async () => {
    enqueue([{ localId: "api" }]);
    script = accept("api", "The check does not apply here.");
    start("api");
    finish("api", { reason: NOT_APPLICABLE, pr: 11 });
    await pass();
    expectNothingAsked();
    expect(events("supervisor_accept_partial").map((event) => event.detail)).toEqual([
      {
        taskKey: keys.api,
        localId: "api",
        caveat: NOT_APPLICABLE,
        reason: "The check does not apply here.",
      },
    ]);
    expect(events("supervisor_accept_verdict")).toEqual([]);
  });

  test("a turn that says nothing, or accepts another task, keeps the fallback question", async () => {
    enqueue(CHAIN);
    start("api");
    finish("api", { reason: NOT_APPLICABLE, pr: 11 });
    await pass();
    expect(openQuestions().map((question) => question.question)).toEqual([
      expect.stringContaining("changed nothing"),
    ]);
    script = accept("api", "wrong one");
    start("ui");
    finish("ui", { reason: NOT_APPLICABLE, pr: 12 });
    await pass();
    // The first question is about the caveat, not the dependents: it stays too.
    expect(openQuestions().map((question) => question.taskKey)).toEqual([keys.api, keys.ui]);
  });

  test("the supervisor can still ask", async () => {
    enqueue(CHAIN);
    script = (toolbox) =>
      void toolbox.call("ask_question", { planId, question: "Is the check needed?", task: "api" });
    start("api");
    finish("api", { reason: NOT_APPLICABLE, pr: 11 });
    await pass();
    expect(openQuestions().map((q) => q.question)).toEqual(["Is the check needed?"]);
  });

  test("a plan whose tasks all ended partial completes alone, with the caveats reported", async () => {
    enqueue(CHAIN);
    for (const [index, localId] of ["api", "ui"].entries()) {
      script = accept(localId, "Not caused by this task.");
      start(localId);
      finish(localId, { reason: index ? NOT_APPLICABLE : PRE_EXISTING, pr: 11 + index });
      await pass();
    }
    await pass();
    expect(view()).toMatchObject({ status: "completed", questions: [] });
    const { markdown, outcome } = view().report!;
    expect(outcome).toBe("completed");
    expect(markdown).toContain(`- Caveat: ${PRE_EXISTING}`);
    expect(markdown).toContain(`- Caveat: ${NOT_APPLICABLE}`);
    expect(markdown).toContain("accept partial api: Not caused by this task.");
  });

  test("dependents that wait for a merge are waiting, not blocked", async () => {
    enqueue([{ localId: "api" }, { localId: "ui", repo: "web", dependsOn: ["api"] }]);
    script = accept("api", "fine");
    start("api");
    finish("api", { reason: PRE_EXISTING, pr: 11 });
    await pass();
    expect(gateOf("ui")).toBe("waiting");
    expectNothingAsked();
    closePr("api", 11, "merged");
    start("ui");
    await pass();
    expectNothingAsked();
  });

  test("a pull request closed without merging blocks the dependents, with the real reason", async () => {
    enqueue(CHAIN);
    let refusal: unknown;
    script = (toolbox) => {
      refusal = toolbox.call("accept_verdict", { task: "api", reason: "fine" });
    };
    start("api");
    finish("api", { reason: PRE_EXISTING, pr: 11 });
    closePr("api", 11, "closed");
    await pass();
    expect(gateOf("ui")).toBe("blocked");
    expect(events("dependents_blocked")).toHaveLength(1);
    const [question] = openQuestions();
    expect(question!.question).toContain("closed without merging");
    expect(question!.question).not.toContain("did not finish");
    expect(refusal).toMatchObject({ ok: false });
  });

  test("another dependency that failed is not blamed on the partial task", async () => {
    enqueue([{ localId: "api" }, { localId: "db" }, { localId: "ui", dependsOn: ["api", "db"] }]);
    start("db");
    finish("db", { status: "failed", reason: "typecheck failed" });
    start("api");
    finish("api", { reason: PRE_EXISTING, pr: 11 });
    await pass();
    expect(events("dependents_blocked").map((event) => event.detail.localId)).toEqual(["db"]);
  });
});

describe("tasks that did not deliver", () => {
  test("partial without a PR asks as before; the question closes once the dependents start", async () => {
    enqueue([...CHAIN, { localId: "docs", dependsOn: ["api"] }]);
    script = (toolbox) =>
      expect(toolbox.call("accept_verdict", { task: "api", reason: "fine" })).toMatchObject({
        ok: false,
      });
    start("api");
    finish("api", { reason: "partial: only half is done" });
    await pass();
    const asked = openQuestions();
    expect(asked.map((question) => question.question)).toEqual([
      expect.stringContaining("did not finish"),
      expect.stringContaining("changed nothing"),
    ]);
    expect(unresolvedNotifications("plan_blocked")).toBe(1);

    start("ui");
    await pass();
    expect(openQuestions().map((question) => question.id)).toEqual([asked[1]!.id]);
    expect(view().questions[0]).toMatchObject({
      answeredBy: "system",
      answer: "The dependent task ui started.",
    });
    expect(unresolvedNotifications("plan_blocked")).toBe(0);
    expect(unresolvedNotifications("plan_question")).toBe(1);
    expect(turns).toHaveLength(1);
  });

  test("a question stays open while another dependent is still blocked", async () => {
    enqueue([...CHAIN, { localId: "docs", dependsOn: ["api"] }]);
    start("api");
    finish("api", { status: "failed", reason: "typecheck failed" });
    await pass();
    const { id } = openQuestions().find((q) => q.question.includes("did not finish"))!;
    // A person let `ui` run without it.
    for (const localId of ["ui", "docs"]) {
      const db = new Database(workspaceDbPath(dir));
      db.run("UPDATE injected_tasks SET depends_on = '[]' WHERE task_key = ?", [keys[localId]!]);
      db.close();
      start(localId);
      await pass();
      expect(openQuestions().some((question) => question.id === id)).toBe(localId === "ui");
    }
  });

  test.each([
    ["blocked", { status: "escalated", reason: "blocked: the contract is missing a field" }],
    ["failed", { status: "failed", reason: "typecheck failed in src/api.ts" }],
  ] as const)("a %s task still blocks its dependents and asks", async (_name, run) => {
    enqueue(CHAIN);
    start("api");
    finish("api", run);
    await pass();
    expect(gateOf("ui")).toBe("blocked");
    expect(events("dependents_blocked")).toHaveLength(1);
    expect(openQuestions()[0]!.question).toContain("did not finish");
    expect(unresolvedNotifications("plan_blocked")).toBe(1);
  });
});

test("with gaps and a partial result on record, a turn accepts what it was called for", () => {
  enqueue([{ localId: "api" }]);
  start("api");
  finish("api", { reason: PRE_EXISTING, pr: 11 });
  const plans = new PlanStore(workspaceDbPath(dir));
  plans.appendEvent(planId, "conformance_verdict", "conformance", {
    taskKey: keys.api,
    localId: "api",
    verdict: "gaps",
    items: [{ requirement: "r", status: "missing", evidence: "e" }],
    prUrl: "https://github.com/acme/backend/pull/11",
  });
  plans.close();
  const accepted = (about: { partial: boolean; gaps: boolean }) => {
    const toolbox = new SupervisorToolbox({
      workspaceDir: dir,
      planId,
      partials: new Set(about.partial ? [keys.api!] : []),
      gaps: { taskKeys: new Set(about.gaps ? [keys.api!] : []), only: false },
    });
    accept("api", "fine")(toolbox);
    return [...toolbox.accepted];
  };
  expect(accepted({ partial: true, gaps: false })).toEqual([`partial:${keys.api}`]);
  expect(accepted({ partial: false, gaps: true })).toEqual([keys.api!]);
  expect(accepted({ partial: true, gaps: true })).toEqual([keys.api!, `partial:${keys.api}`]);
});
