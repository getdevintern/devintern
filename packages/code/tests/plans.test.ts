import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { cancelPlan } from "../src/lib/plans/cancel-plan";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { loadPlanPolicy } from "../src/lib/plans/plan-policy";
import { listPlanSummaries, readPlanView } from "../src/lib/plans/plan-view";
import { PlanSupervisor } from "../src/lib/plans/plan-supervisor";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { PlanStore } from "../src/lib/state/plans";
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

const GOOD_BRIEF = (what: string) =>
  `## Goal\n${what}\n\nChange only the files named here and keep the public API stable. ` +
  "Write the code in small commits and keep the existing style of the surrounding module. " +
  "Do not touch unrelated modules, configuration, or generated files in this change.\n\n" +
  "## Acceptance\n- the new behavior is covered by a test\n- `bun run test` passes\n";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plans-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function input(overrides: Record<string, unknown> = {}) {
  return {
    title: "Checkout retries",
    goal: "Retry failed checkout calls",
    contract: "Use `RetryPolicy` from `src/retry.ts`.",
    tasks: [
      {
        localId: "api",
        title: "API retry",
        brief: GOOD_BRIEF("Add retry to the API"),
        repo: "backend",
      },
      {
        localId: "ui",
        title: "UI banner",
        brief: GOOD_BRIEF("Show a banner"),
        repo: "web",
        dependsOn: ["api"],
      },
    ],
    ...overrides,
  };
}

function propose(overrides: Record<string, unknown> = {}) {
  const outcome = proposePlan(dir, input(overrides), "cli");
  if (!outcome.ok) throw new Error(outcome.errors.join("; "));
  return outcome;
}

function errorsOf(raw: unknown): string {
  const outcome = proposePlan(dir, raw, "cli");
  if (outcome.ok) throw new Error("expected the plan to be rejected");
  return outcome.errors.join("\n");
}

describe("propose_plan validation", () => {
  test("stores a draft with its tasks and a proposed event", () => {
    const { plan, tasks, warnings } = propose();
    expect(plan.status).toBe("draft");
    expect(plan.id).toMatch(/^plan_[0-9a-f]{10}$/);
    expect(tasks.map((task) => [task.localId, task.dependsOn])).toEqual([
      ["api", []],
      ["ui", ["api"]],
    ]);
    expect(warnings).toEqual([]);
    const view = readPlanView(dir, plan.id)!;
    expect(view.events.map((event) => event.kind)).toEqual(["proposed"]);
    expect(view.tasks.every((task) => task.status === "not_enqueued")).toBe(true);
  });

  test("rejects an unknown repo", () => {
    const base = input();
    base.tasks[0]!.repo = "mobile";
    expect(errorsOf(base)).toContain('repo "mobile" is not registered');
  });

  test("rejects an unknown dependency and a self dependency", () => {
    const base = input();
    base.tasks[1]!.dependsOn = ["nope", "ui"];
    const text = errorsOf(base);
    expect(text).toContain('dependsOn "nope" is not a task in this plan');
    expect(text).toContain("depends on itself");
  });

  test("rejects a dependency cycle", () => {
    const base = input();
    base.tasks[0]!.dependsOn = ["ui"];
    expect(errorsOf(base)).toContain("Dependency cycle: api → ui → api");
  });

  test("rejects duplicate local ids", () => {
    const base = input();
    base.tasks[1]!.localId = "api";
    expect(errorsOf(base)).toContain('Duplicate localId "api"');
  });

  test("counts the contract against the 20k brief limit", () => {
    const base = input({ contract: "x".repeat(6_000) });
    base.tasks[0]!.brief = `${GOOD_BRIEF("big")}${"y".repeat(14_000)}`;
    const text = errorsOf(base);
    expect(text).toContain('Task "api"');
    expect(text).toContain("with the contract appended");
    // Without the contract the same brief fits.
    const ok = input({ contract: "short" });
    ok.tasks[0]!.brief = base.tasks[0]!.brief;
    expect(proposePlan(dir, ok, "cli").ok).toBe(true);
  });

  test("requires a repo unless the workspace has exactly one", () => {
    const base = input();
    delete (base.tasks[0] as { repo?: string }).repo;
    expect(errorsOf(base)).toContain("repo is required");
  });

  test("rejects an unknown harness", () => {
    const base = input();
    (base.tasks[0] as Record<string, unknown>).harness = "no-such-harness";
    expect(errorsOf(base)).toContain("Unknown harness");
  });

  test("rejects malformed input", () => {
    expect(errorsOf({ title: "x" })).toContain("goal");
  });
});

describe("propose_plan warnings", () => {
  test("flags short briefs and a missing acceptance section", () => {
    const base = input();
    base.tasks[0]!.brief = "Add retry to the API.";
    const { warnings } = propose({ tasks: base.tasks });
    expect(warnings.some((w) => w.includes('Task "api"') && w.includes("short"))).toBe(true);
    expect(warnings.some((w) => w.includes('Task "api"') && w.includes("Acceptance"))).toBe(true);
    expect(warnings.some((w) => w.includes('Task "ui"'))).toBe(false);
  });

  test("flags tasks that name the same file without a dependency", () => {
    const base = input();
    base.tasks[0]!.brief += "\nEdit `src/checkout/client.ts`.";
    base.tasks[1]!.brief += "\nEdit `src/checkout/client.ts`.";
    base.tasks[1]!.repo = "backend";
    base.tasks[1]!.dependsOn = [];
    const { warnings } = propose({ tasks: base.tasks });
    const overlap = warnings.find((w) => w.includes("may conflict"));
    expect(overlap).toContain("src/checkout/client.ts");
    expect(overlap).toContain('"api" and "ui"');
  });

  test("does not flag overlap when one task depends on the other, even transitively", () => {
    const base = input();
    base.tasks[0]!.brief += "\nEdit `src/checkout/client.ts`.";
    base.tasks[1]!.brief += "\nEdit `src/checkout/client.ts`.";
    base.tasks[1]!.repo = "backend";
    const { warnings } = propose({ tasks: base.tasks });
    expect(warnings).toEqual([]);
  });

  test("does not flag overlap across repos", () => {
    const base = input();
    base.tasks[0]!.brief += "\nEdit `src/index.ts`.";
    base.tasks[1]!.brief += "\nEdit `src/index.ts`.";
    base.tasks[1]!.dependsOn = [];
    const { warnings } = propose({ tasks: base.tasks });
    expect(warnings.some((w) => w.includes("may conflict"))).toBe(false);
  });
});

describe("propose_plan interface warning", () => {
  const unlinkedTasks = () => {
    const { tasks } = input();
    tasks[1]!.dependsOn = [];
    return tasks;
  };
  const interfaceWarning = (warnings: string[]) =>
    warnings.find((w) => w.includes("`Interfaces` section"));

  test("fires for unlinked tasks in different repos, and the plan is still stored", () => {
    const { plan, warnings } = propose({ tasks: unlinkedTasks() });
    expect(interfaceWarning(warnings)).toContain('"api" (backend) and "ui" (web)');
    expect(interfaceWarning(warnings)).toContain("error codes");
    expect(plan.status).toBe("draft");
    expect(readPlanView(dir, plan.id)!.warnings).toEqual(warnings);
  });

  test.each([
    ["a JSON block", '## Interfaces\n\n```json\n{"expiresAt": 1}\n```'],
    ["an HTTP block", "## Interfaces\n```http\nGET /v1/token\n```"],
    ["an untagged request", "## Interfaces\n```\nPOST /v1/token\n```"],
    ["a subsection", '# Interfaces\n## Token\n~~~\n{"token": "t"}\n~~~'],
  ])("is silent with %s under an Interfaces heading", (_name, contract) => {
    expect(
      interfaceWarning(propose({ tasks: unlinkedTasks(), contract }).warnings),
    ).toBeUndefined();
  });

  test.each([
    ["prose only", "## Interfaces\nThe relay returns the token and when it expires."],
    [
      "an example under another heading",
      '## Interfaces\nSee below.\n## Notes\n```json\n{"a": 1}\n```',
    ],
    ["an example without the heading", '```json\n{"a": 1}\n```'],
    ["a code block that is no example", "## Interfaces\n```ts\ntype Token = string;\n```"],
    ["an empty block", "## Interfaces\n```json\n```"],
  ])("still fires with %s", (_name, contract) => {
    expect(interfaceWarning(propose({ tasks: unlinkedTasks(), contract }).warnings)).toBeDefined();
  });

  test("is silent when the tasks are linked, even through a task between them", () => {
    expect(interfaceWarning(propose().warnings)).toBeUndefined();
    const { tasks } = input();
    const chain = [
      tasks[0]!,
      { ...tasks[1]!, localId: "mid", repo: "backend", dependsOn: ["api"] },
      { ...tasks[1]!, dependsOn: ["mid"] },
    ];
    expect(interfaceWarning(propose({ tasks: chain }).warnings)).toBeUndefined();
  });

  test("is silent for unlinked tasks in one repo", () => {
    const tasks = unlinkedTasks();
    tasks[1]!.repo = "backend";
    expect(interfaceWarning(propose({ tasks }).warnings)).toBeUndefined();
  });
});

function queueRows(): InjectedTaskStore {
  return new InjectedTaskStore(workspaceDbPath(dir));
}

describe("enqueue_plan", () => {
  test("enqueues every task with the contract, mapped dependencies, and stacked mode", () => {
    const { plan } = propose();
    const outcome = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.alreadyEnqueued).toBe(false);
    expect(outcome.plan.status).toBe("active");
    const keys = new Map(outcome.tasks.map((task) => [task.localId, task.taskKey]));
    const store = queueRows();
    try {
      const api = store.getByTaskKey(keys.get("api")!)!;
      const ui = store.getByTaskKey(keys.get("ui")!)!;
      expect(api.body).toContain("## Shared contract for plan Checkout retries");
      expect(api.body).toContain("Use `RetryPolicy` from `src/retry.ts`.");
      expect(api.idempotencyKey).toBe(`plan:${plan.id}:api`);
      expect(ui.dependsOn).toEqual([api.taskKey]);
      expect(ui.dependencyMode).toBe("stacked");
      expect(api.dependsOn).toEqual([]);
    } finally {
      store.close();
    }
    const view = readPlanView(dir, plan.id)!;
    expect(view.events.map((event) => event.kind)).toEqual(["proposed", "enqueued"]);
    expect(view.tasks.map((task) => task.taskKey)).toEqual([keys.get("api"), keys.get("ui")]);
  });

  test("honors a per-task merged mode and a pinned agent", () => {
    const base = input();
    (base.tasks[1] as Record<string, unknown>).dependencyMode = "merged";
    (base.tasks[0] as Record<string, unknown>).effort = "high";
    const { plan } = propose({ tasks: base.tasks });
    const outcome = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" });
    if (!outcome.ok) throw new Error(outcome.error);
    const store = queueRows();
    try {
      const keys = new Map(outcome.tasks.map((task) => [task.localId, task.taskKey]));
      expect(store.getByTaskKey(keys.get("ui")!)!.dependencyMode).toBe("merged");
      expect(store.getByTaskKey(keys.get("api")!)!.agent?.effort).toBe("high");
    } finally {
      store.close();
    }
  });

  test("a second enqueue is a no-op", () => {
    const { plan } = propose();
    const first = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" });
    const second = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" });
    if (!first.ok || !second.ok) throw new Error("enqueue failed");
    expect(second.alreadyEnqueued).toBe(true);
    expect(second.tasks).toEqual(first.tasks);
    const store = queueRows();
    try {
      expect(store.listMatching({ idempotencyKeyPrefix: `plan:${plan.id}:` })).toHaveLength(2);
    } finally {
      store.close();
    }
    expect(readPlanView(dir, plan.id)!.events.filter((e) => e.kind === "enqueued")).toHaveLength(1);
  });

  test("a failure midway inserts nothing", () => {
    const { plan } = propose();
    const policy = { ...loadPlanPolicy(dir), repos: ["backend"] };
    const outcome = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli", policy });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("No task was enqueued");
    const store = queueRows();
    try {
      expect(store.listMatching({ idempotencyKeyPrefix: "plan:" })).toHaveLength(0);
    } finally {
      store.close();
    }
    const view = readPlanView(dir, plan.id)!;
    expect(view.status).toBe("draft");
    expect(view.tasks.every((task) => !task.taskKey)).toBe(true);
    expect(view.events.map((event) => event.kind)).toEqual(["proposed"]);
    const injectedDir = join(dir, "injected");
    expect(!existsSync(injectedDir) || require("fs").readdirSync(injectedDir).length === 0).toBe(
      true,
    );
    // The plan can still be enqueued once the problem is gone.
    expect(enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" }).ok).toBe(true);
  });

  test("refuses an unknown or cancelled plan", () => {
    expect(enqueuePlan({ workspaceDir: dir, planId: "plan_missing", actor: "cli" })).toMatchObject({
      ok: false,
      code: "not_found",
    });
    const { plan } = propose();
    cancelPlan(dir, plan.id, "cli");
    expect(enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" })).toMatchObject({
      ok: false,
      code: "not_draft",
    });
  });
});

describe("plan status", () => {
  test("get_plan shows live task status, waiting reason, and result", () => {
    const { plan } = propose();
    const outcome = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" });
    if (!outcome.ok) throw new Error(outcome.error);
    let view = readPlanView(dir, plan.id)!;
    expect(view.progress).toEqual({ total: 2, done: 0, settled: 0 });
    const ui = view.tasks.find((task) => task.localId === "ui")!;
    expect(ui.status).toBe("pending");
    expect(ui.waitingReason).toBeTruthy();

    const store = queueRows();
    try {
      const claimed = store.claimNext()!;
      expect(claimed.taskKey).toBe(outcome.tasks[0]!.taskKey);
      expect(readPlanView(dir, plan.id)!.tasks[0]!.status).toBe("running");
      store.finish(claimed.id, "done");
    } finally {
      store.close();
    }
    view = readPlanView(dir, plan.id)!;
    expect(view.tasks[0]).toMatchObject({
      status: "done",
      result: { outcome: expect.any(String) },
    });
    expect(view.progress).toEqual({ total: 2, done: 1, settled: 1 });
    expect(listPlanSummaries(dir)[0]).toMatchObject({
      id: plan.id,
      status: "active",
      progress: { total: 2, done: 1 },
    });
  });

  test("the plan completes once every task settled and the supervisor handled the events", async () => {
    const { plan } = propose();
    const outcome = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" });
    if (!outcome.ok) throw new Error(outcome.error);
    const supervisor = new PlanSupervisor({
      workspaceDir: dir,
      settings: () => ({
        conformanceReview: true,
        maxSupervisorTurns: 10,
        maxTurnsPerTask: 5,
        maxAutoRetries: 3,
      }),
      log: () => {},
    });
    const store = queueRows();
    try {
      const first = store.claimNext()!;
      store.finish(first.id, "done");
      expect(store.completeSettledPlans()).toEqual([]);
      // The dependent row is still pending, so the plan stays active.
      expect(readPlanView(dir, plan.id)!.status).toBe("active");
      store.cancel(outcome.tasks[1]!.taskKey, { actor: "cli" });
      // Every task settled, but the supervisor has not handled their events yet.
      expect(store.completeSettledPlans()).toEqual([]);
    } finally {
      store.close();
    }
    await supervisor.tick();
    const again = queueRows();
    try {
      expect(again.completeSettledPlans()).toEqual([]);
    } finally {
      again.close();
    }
    const view = readPlanView(dir, plan.id)!;
    expect(view.status).toBe("completed");
    expect(view.events.find((event) => event.kind === "completed")).toMatchObject({
      detail: { done: 1, cancelled: 1 },
    });
    // Completing the plan also wrote its final report.
    expect(view.events.at(-1)).toMatchObject({ kind: "report_written" });
    expect(view.report?.outcome).toBe("blocked");
  });

  test("unknown plan reads as null and a missing database as no plans", () => {
    expect(readPlanView(dir, "plan_missing")).toBeNull();
    expect(listPlanSummaries(join(dir, "nowhere"))).toEqual([]);
  });
});

describe("cancel_plan", () => {
  test("withdraws pending tasks, leaves running ones, and records an event", () => {
    const { plan } = propose();
    const outcome = enqueuePlan({ workspaceDir: dir, planId: plan.id, actor: "cli" });
    if (!outcome.ok) throw new Error(outcome.error);
    const store = queueRows();
    try {
      store.claimNext();
    } finally {
      store.close();
    }
    const cancelled = cancelPlan(dir, plan.id, "cli", "scope changed");
    if (!cancelled.ok) throw new Error(cancelled.error);
    expect(cancelled.cancelled).toEqual([outcome.tasks[1]!.taskKey]);
    expect(cancelled.running).toEqual([outcome.tasks[0]!.taskKey]);
    expect(cancelled.plan.status).toBe("cancelled");
    const view = readPlanView(dir, plan.id)!;
    expect(view.tasks.map((task) => task.status)).toEqual(["running", "cancelled"]);
    expect(view.events.find((event) => event.kind === "cancelled")).toMatchObject({
      detail: { reason: "scope changed" },
    });
    expect(view.report).toMatchObject({ outcome: "cancelled" });
    // Cancelling again changes nothing.
    const again = cancelPlan(dir, plan.id, "cli");
    expect(again).toMatchObject({ ok: true, alreadyCancelled: true });
  });

  test("cancels a draft without touching the queue", () => {
    const { plan } = propose();
    const cancelled = cancelPlan(dir, plan.id, "dashboard:local");
    expect(cancelled).toMatchObject({ ok: true, cancelled: [], running: [] });
    expect(cancelPlan(dir, "plan_missing", "cli")).toMatchObject({ ok: false, code: "not_found" });
  });

  test("a completed plan cannot be cancelled", () => {
    const { plan } = propose();
    const store = new PlanStore(workspaceDbPath(dir));
    try {
      store.transition(plan.id, ["draft"], "completed");
    } finally {
      store.close();
    }
    expect(cancelPlan(dir, plan.id, "cli")).toMatchObject({ ok: false, code: "not_cancellable" });
  });
});
