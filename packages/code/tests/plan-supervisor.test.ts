import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { UsageLimitError } from "@devintern/agent-harness";

import type { AssistantUsageLimits } from "../src/lib/assistant/usage-limits";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { answerPlanQuestion, setPlanPaused } from "../src/lib/plans/plan-controls";
import { PlanSupervisor } from "../src/lib/plans/plan-supervisor";
import type { PlanSupervisorOptions } from "../src/lib/plans/plan-supervisor";
import { readPlanView } from "../src/lib/plans/plan-view";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { decideForEvent, retryBackoffMs } from "../src/lib/plans/plan-rules";
import type { RuleEnv, TaskFacts } from "../src/lib/plans/plan-rules";
import type { SupervisorToolbox } from "../src/lib/plans/supervisor-toolbox";
import type { SupervisorTurnSpec } from "../src/lib/plans/supervisor-turn";
import { injectedAttachmentsDir } from "../src/lib/state/injected-task-files";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { PlanStore } from "../src/lib/state/plans";
import { chatUploadsDir, saveMessageUploads } from "../src/lib/workspace/chat-uploads";
import { DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS } from "../src/lib/workspace/config-assistant";
import type { OrchestratorSettings } from "../src/lib/workspace/config-types";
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

const BRIEF = (what: string) =>
  `## Goal\n${what}\n\nChange only the files named here and keep the public API stable. ` +
  "Write the code in small commits and keep the existing style of the surrounding module. " +
  "Do not touch unrelated modules, configuration, or generated files in this change.\n\n" +
  "## Acceptance\n- the new behavior is covered by a test\n- `bun run test` passes\n";

const NOW = 1_800_000_000_000;

let dir: string;
let clock = NOW;
let limits: Record<string, number | null>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-supervisor-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  clock = NOW;
  limits = {};
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ---- the rules layer, on a fake event stream ---------------------------------

function task(overrides: Partial<TaskFacts> = {}): TaskFacts {
  return { localId: "api", title: "API", openDependents: ["ui"], autoRetries: 0, ...overrides };
}

function env(overrides: Partial<RuleEnv> = {}): RuleEnv {
  return {
    settings: { maxAutoRetries: 2 },
    now: NOW,
    limitedUntil: () => null,
    ...overrides,
  };
}

describe("rules layer", () => {
  test("a temporary failure is retried with a growing backoff, up to the budget", () => {
    const decisions = [0, 1, 2].map((autoRetries) =>
      decideForEvent(
        { kind: "task_failed", message: "request failed: ECONNRESET" },
        task({ autoRetries }),
        env(),
      ),
    );
    expect(decisions[0]!.retry).toMatchObject({
      notBefore: NOW + retryBackoffMs(0),
      usageLimit: false,
    });
    expect(decisions[1]!.retry).toMatchObject({ notBefore: NOW + retryBackoffMs(1) });
    expect(retryBackoffMs(1)).toBeGreaterThan(retryBackoffMs(0));
    // Budget spent: a judgment call, and the dependents are blocked.
    expect(decisions[2]!.retry).toBeUndefined();
    expect(decisions[2]!.trigger?.kind).toBe("failure");
    expect(decisions[2]!.blockDependents).toEqual({ cause: "failed" });
  });

  test.each([
    "worker restarted while this task was running",
    "deferred 3 times in a row without the agent harness doing the work",
    "failed to start claude-code",
    "upstream returned HTTP 503 Service Unavailable",
  ])("treats %p as temporary", (message) => {
    const decision = decideForEvent({ kind: "task_failed", message }, task(), env());
    expect(decision.retry).toBeDefined();
    expect(decision.trigger).toBeUndefined();
  });

  test("a usage limit waits for the window and does not spend the retry budget", () => {
    const until = NOW + 3 * 3_600_000;
    const decision = decideForEvent(
      { kind: "task_failed", message: "You have hit your usage limit" },
      task({ autoRetries: 2 }),
      env({ limitedUntil: () => until }),
    );
    expect(decision.retry).toMatchObject({ notBefore: until, usageLimit: true });
    expect(decision.trigger).toBeUndefined();
  });

  test("a message that only mentions a rate limit is a counted temporary failure", () => {
    const message = "GitHub API rate limit exceeded";
    const first = decideForEvent({ kind: "task_failed", message }, task({ autoRetries: 0 }), env());
    expect(first.retry).toMatchObject({ usageLimit: false });
    const capped = decideForEvent(
      { kind: "task_failed", message },
      task({ autoRetries: 3 }),
      env({ settings: { maxAutoRetries: 3 } }),
    );
    expect(capped.retry).toBeUndefined();
    expect(capped.trigger).toBeDefined();
  });

  test("a real failure goes to a supervisor turn and blocks its dependents", () => {
    const decision = decideForEvent(
      { kind: "task_failed", message: "verify failed: 3 tests failing" },
      task({ run: { failureStage: "verify", outcomeReason: "verify failed" } }),
      env(),
    );
    expect(decision.retry).toBeUndefined();
    expect(decision.trigger?.kind).toBe("verify_rejected");
    expect(decision.blockDependents).toEqual({ cause: "failed" });
  });

  test("a blocked or partial report calls the supervisor even though the task succeeded", () => {
    const blocked = decideForEvent(
      { kind: "task_succeeded" },
      task({ run: { outcomeReason: "blocked: the API contract is missing a field" } }),
      env(),
    );
    expect(blocked.trigger?.kind).toBe("blocked");
    const partial = decideForEvent(
      { kind: "task_succeeded" },
      task({ run: { outcomeReason: "partial: only the backend half is done" } }),
      env(),
    );
    expect(partial.trigger?.kind).toBe("partial");
    expect(decideForEvent({ kind: "task_succeeded" }, task(), env())).toEqual({});
  });

  test("a cancelled task blocks its dependents; a leaf cancel needs nothing", () => {
    expect(decideForEvent({ kind: "task_cancelled" }, task(), env()).blockDependents).toEqual({
      cause: "cancelled",
    });
    expect(decideForEvent({ kind: "task_cancelled" }, task({ openDependents: [] }), env())).toEqual(
      {},
    );
  });
});

// ---- the supervisor, on a real queue -----------------------------------------

function settings(overrides: Partial<OrchestratorSettings> = {}): OrchestratorSettings {
  return {
    conformanceReview: false,
    maxSupervisorTurns: 10,
    maxTurnsPerTask: 5,
    maxAutoRetries: 3,
    ...overrides,
  };
}

const usageLimits: AssistantUsageLimits = {
  limitedUntil: (harness) => limits[harness] ?? null,
  record: (harness, error) => {
    limits[harness] = clock + 3_600_000;
    void error;
    return limits[harness]!;
  },
};

interface Harness {
  supervisor: PlanSupervisor;
  turns: SupervisorTurnSpec[];
  completed: string[];
  opts: { settings: OrchestratorSettings };
}

type TurnScript = (toolbox: SupervisorToolbox, spec: SupervisorTurnSpec) => void | Promise<void>;

function makeSupervisor(
  script: TurnScript = () => {},
  overrides: Partial<PlanSupervisorOptions> = {},
): Harness {
  const turns: SupervisorTurnSpec[] = [];
  const completed: string[] = [];
  const opts = { settings: settings() };
  const supervisor = new PlanSupervisor({
    workspaceDir: dir,
    settings: () => opts.settings,
    assistant: () => ({
      settings: {
        enabled: true,
        maxConcurrentTurns: DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS,
      },
      checkoutPaths: [],
    }),
    harnessChain: () => ["claude-code"],
    supportedHarnesses: () => ["claude-code"],
    usageLimits,
    now: () => clock,
    log: () => {},
    onPlanCompleted: (id) => completed.push(id),
    startBridge: async () => ({
      socketPath: join(dir, "x.sock"),
      token: "t",
      close: async () => {},
    }),
    launcher: async (spec) => {
      turns.push(spec);
      await script(spec.toolbox, spec);
      return { done: Promise.resolve(), kill: () => {} };
    },
    ...overrides,
  });
  return { supervisor, turns, completed, opts };
}

function enqueueDefaultPlan() {
  const proposed = proposePlan(
    dir,
    {
      title: "Checkout retries",
      goal: "Retry failed checkout calls",
      contract: "Use `RetryPolicy` from `src/retry.ts`.",
      tasks: [
        {
          localId: "api",
          title: "API retry",
          brief: BRIEF("Add retry to the API"),
          repo: "backend",
        },
        {
          localId: "ui",
          title: "UI banner",
          brief: BRIEF("Show a banner"),
          repo: "web",
          dependsOn: ["api"],
        },
      ],
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  const enqueued = enqueuePlan({ workspaceDir: dir, planId: proposed.plan.id, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  return {
    planId: proposed.plan.id,
    api: enqueued.tasks.find((t) => t.localId === "api")!.taskKey,
    ui: enqueued.tasks.find((t) => t.localId === "ui")!.taskKey,
  };
}

function withQueue<T>(fn: (queue: InjectedTaskStore) => T): T {
  const queue = new InjectedTaskStore(workspaceDbPath(dir));
  try {
    return fn(queue);
  } finally {
    queue.close();
  }
}

function withPlans<T>(fn: (plans: PlanStore) => T): T {
  const plans = new PlanStore(workspaceDbPath(dir));
  try {
    return fn(plans);
  } finally {
    plans.close();
  }
}

/** Claim the next pending task and settle it. */
function settle(outcome: "done" | "failed", message?: string): string {
  return withQueue((queue) => {
    const claimed = queue.claimNext([], Number.MAX_SAFE_INTEGER)!;
    queue.finish(claimed.id, outcome, message);
    return claimed.taskKey;
  });
}

const kinds = (planId: string) => readPlanView(dir, planId, 200)!.events.map((e) => e.kind);

describe("task events", () => {
  test("the queue records plan events as a plan task changes state", () => {
    const { planId, api } = enqueueDefaultPlan();
    withQueue((queue) => {
      const claimed = queue.claimNext()!;
      queue.finish(claimed.id, "failed", "boom");
      queue.requeueSettled(api);
      const again = queue.claimNext()!;
      queue.requeue(again.id, NOW + 1000);
      const third = queue.claimNext([], NOW + 2000)!;
      queue.finish(third.id, "done");
    });
    expect(kinds(planId).filter((kind) => kind.startsWith("task_"))).toEqual([
      "task_started",
      "task_failed",
      "task_started",
      "task_usage_limited",
      "task_started",
      "task_succeeded",
    ]);
  });
});

describe("cancelling a running plan task", () => {
  test("cancelRunning records task_cancelled so the rules layer sees it", () => {
    const { planId, api } = enqueueDefaultPlan();
    withQueue((queue) => {
      queue.claimNext();
      expect(queue.cancelRunning(api, { actor: "cli" }).outcome).toBe("cancelled");
    });
    expect(kinds(planId)).toContain("task_cancelled");
  });
});

describe("temporary failures", () => {
  test("are retried with backoff, then handed to a turn once the budget is spent", async () => {
    const { planId, api } = enqueueDefaultPlan();
    const { supervisor, turns } = makeSupervisor();

    for (const attempt of [0, 1, 2]) {
      settle("failed", "request failed: ECONNRESET");
      await supervisor.tick();
      const row = withQueue((queue) => queue.getByTaskKey(api)!);
      expect(row.status).toBe("pending");
      expect(row.notBefore).toBe(clock + retryBackoffMs(attempt));
      clock = row.notBefore!;
    }
    expect(turns).toHaveLength(0);

    settle("failed", "request failed: ECONNRESET");
    await supervisor.tick();
    await supervisor.idle();
    expect(withQueue((queue) => queue.getByTaskKey(api)!.status)).toBe("failed");
    expect(turns).toHaveLength(1);
    expect(kinds(planId).filter((kind) => kind === "retry_scheduled")).toHaveLength(3);
  });

  test("a usage limit waits for the window and keeps the retry budget", async () => {
    const { planId, api } = enqueueDefaultPlan();
    limits["claude-code"] = NOW + 5 * 3_600_000;
    const { supervisor, turns } = makeSupervisor();
    settle("failed", "You have hit your usage limit");
    await supervisor.tick();
    const row = withQueue((queue) => queue.getByTaskKey(api)!);
    expect(row.status).toBe("pending");
    expect(row.notBefore).toBe(NOW + 5 * 3_600_000);
    expect(kinds(planId)).toContain("retry_after_limit");
    expect(kinds(planId)).not.toContain("retry_scheduled");
    expect(turns).toHaveLength(0);
  });
});

describe("dependencies and completion", () => {
  test("a failed dependency blocks its dependents and raises a question", async () => {
    const { planId, ui } = enqueueDefaultPlan();
    const { supervisor } = makeSupervisor();
    settle("failed", "typecheck failed in src/api.ts");
    await supervisor.tick();
    await supervisor.idle();
    const view = readPlanView(dir, planId)!;
    const dependent = view.tasks.find((t) => t.localId === "ui")!;
    expect(dependent.blockedBy).toEqual(["api"]);
    expect(kinds(planId)).toContain("dependents_blocked");
    const question = view.questions.find((q) => q.askedBy === "rules")!;
    expect(question).toMatchObject({ status: "open", taskKey: expect.any(String) });
    expect(question.question).toContain("ui");
    expect(question.options.length).toBeGreaterThan(1);
    // The same event never asks twice.
    await supervisor.tick();
    expect(
      readPlanView(dir, planId)!.questions.filter((q) => q.question.includes("cannot start")),
    ).toHaveLength(1);
    expect(ui).toBeTruthy();
  });

  test("a cancelled dependency blocks its dependents", async () => {
    const { planId, api } = enqueueDefaultPlan();
    withQueue((queue) => queue.cancel(api, { actor: "cli" }));
    await makeSupervisor().supervisor.tick();
    const view = readPlanView(dir, planId)!;
    expect(view.tasks.find((t) => t.localId === "ui")!.blockedBy).toEqual(["api"]);
    expect(view.questions.some((q) => q.question.includes("was cancelled"))).toBe(true);
  });

  test("the plan completes once every task settled and the events were handled", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, completed } = makeSupervisor();
    settle("done");
    await supervisor.tick();
    expect(readPlanView(dir, planId)!.status).toBe("active");
    settle("done");
    // Unhandled events keep the plan open: completion waits for the supervisor.
    expect(withQueue((queue) => queue.completeSettledPlans())).toEqual([]);
    await supervisor.tick();
    expect(completed).toEqual([planId]);
    expect(readPlanView(dir, planId)!.status).toBe("completed");
    await supervisor.tick();
    expect(completed).toEqual([planId]);
  });

  test("an open question keeps a settled plan from completing until it is answered", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, completed } = makeSupervisor();
    settle("failed", "typecheck failed in src/api.ts");
    await supervisor.tick();
    await supervisor.idle();
    withQueue((queue) =>
      queue.cancel(readPlanView(dir, planId)!.tasks[1]!.taskKey!, { actor: "cli" }),
    );
    await supervisor.tick();
    expect(completed).toEqual([]);
    for (const question of readPlanView(dir, planId)!.questions) {
      answerPlanQuestion(dir, planId, question.id, "Leave it", "dashboard");
    }
    // The answers ask for one more turn; once it ran, the plan can complete.
    await supervisor.tick();
    await supervisor.idle();
    await supervisor.tick();
    expect(completed).toEqual([planId]);
  });
});

describe("supervisor turns", () => {
  test("amending a contract keeps each pending task's copy of a chat upload", async () => {
    saveMessageUploads(dir, "chat1", "msg1", [{ name: "spec.md", data: Buffer.from("# Spec") }]);
    const upload = join(chatUploadsDir(dir, "chat1"), "msg1", "spec.md");
    const { api, ui } = enqueueDefaultPlan();
    const { supervisor } = makeSupervisor((toolbox) => {
      toolbox.call("amend_contract", { contract: `Follow ${upload}`, reason: "spec attached" });
    });
    settle("failed", "typecheck failed in src/api.ts");
    await supervisor.tick();
    await supervisor.idle();

    withQueue((queue) => {
      expect(queue.getByTaskKey(api)!.status).toBe("failed");
      const row = queue.getByTaskKey(ui)!;
      const copy = join(injectedAttachmentsDir(row.taskFile), "spec.md");
      expect(row.body).toContain(`Follow ${copy}`);
      expect(row.body).toContain("## Attachments");
      expect(row.body).not.toContain(upload);
      expect(readFileSync(copy, "utf8")).toBe("# Spec");
    });
  });

  test("safe actions are applied directly and recorded with their reasons", async () => {
    const { planId, api, ui } = enqueueDefaultPlan();
    const results: Record<string, unknown> = {};
    const { supervisor, turns } = makeSupervisor((toolbox) => {
      results.amend = toolbox.call("amend_contract", {
        contract: "Use `RetryPolicy` from `src/net/retry.ts`.",
        reason: "the module moved",
      });
      results.update = toolbox.call("update_task", {
        task: "ui",
        brief: BRIEF("Show a banner above the form"),
        reason: "match the new layout",
      });
      results.add = toolbox.call("add_plan_task", {
        title: "Fix the retry import",
        brief: BRIEF("Fix the import of RetryPolicy"),
        dependsOn: ["api"],
        reason: "the failed task left a broken import",
      });
      results.retry = toolbox.call("retry_task", { task: "api", reason: "flaky checkout stub" });
    });
    settle("failed", "typecheck failed: cannot find module ./retry");
    await supervisor.tick();
    await supervisor.idle();

    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain("cannot find module ./retry");
    expect(turns[0]!.prompt).toContain("Add retry to the API");
    for (const [name, result] of Object.entries(results)) {
      expect({ name, result }).toMatchObject({ result: { ok: true } });
    }
    const view = readPlanView(dir, planId, 200)!;
    expect(view.events.filter((e) => e.actor.startsWith("supervisor")).map((e) => e.kind)).toEqual(
      expect.arrayContaining([
        "supervisor_turn",
        "supervisor_amend_contract",
        "supervisor_update_task",
        "supervisor_add_task",
        "supervisor_retry",
        "supervisor_turn_done",
      ]),
    );
    const retry = view.events.find((e) => e.kind === "supervisor_retry")!;
    expect(retry.detail.reason).toBe("flaky checkout stub");

    expect(view.contract).toContain("src/net/retry.ts");
    expect(view.tasks.map((t) => t.localId)).toEqual(["api", "ui", "fix-1"]);
    withQueue((queue) => {
      expect(queue.getByTaskKey(api)!.status).toBe("pending");
      const uiRow = queue.getByTaskKey(ui)!;
      expect(uiRow.body).toContain("Show a banner above the form");
      expect(uiRow.body).toContain("src/net/retry.ts");
      expect(uiRow.body).not.toContain("src/retry.ts");
      const fix = queue.getByTaskKey(view.tasks[2]!.taskKey!)!;
      expect(fix.dependsOn).toEqual([api]);
    });
  });

  test("add_plan_dependency waits on another plan task; a cycle is rejected", async () => {
    const { planId, api } = enqueueDefaultPlan();
    const outcomes: unknown[] = [];
    const { supervisor } = makeSupervisor((toolbox) => {
      outcomes.push(
        toolbox.call("add_plan_task", {
          title: "Docs",
          brief: BRIEF("Docs"),
          repo: "web",
          reason: "docs",
        }),
      );
      outcomes.push(
        toolbox.call("add_plan_dependency", {
          task: "fix-1",
          dependsOn: "ui",
          reason: "docs follow the UI",
        }),
      );
      outcomes.push(
        toolbox.call("add_plan_dependency", { task: "api", dependsOn: "ui", reason: "wrong way" }),
      );
    });
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(outcomes[1]).toMatchObject({ ok: true });
    expect(outcomes[2]).toMatchObject({ ok: false });
    const view = readPlanView(dir, planId)!;
    expect(view.tasks.find((t) => t.localId === "fix-1")!.dependsOn).toEqual(["ui"]);
    expect(api).toBeTruthy();
  });

  test("a forbidden action is refused and becomes a question", async () => {
    const { planId, api } = enqueueDefaultPlan();
    const results: Array<{ ok: boolean; refused?: boolean }> = [];
    const { supervisor } = makeSupervisor((toolbox) => {
      results.push(
        toolbox.call("cancel_task", { task: "ui", reason: "no longer needed" }) as never,
      );
      results.push(toolbox.call("change_config", { reason: "raise concurrency" }) as never);
      // A task of another plan or none is outside this plan.
      results.push(
        toolbox.call("update_task", {
          task: "local-someone-elses",
          brief: "x",
          reason: "r",
        }) as never,
      );
    });
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(results.map((r) => [r.ok, r.refused])).toEqual([
      [false, true],
      [false, true],
      [false, true],
    ]);
    const view = readPlanView(dir, planId, 200)!;
    expect(view.events.filter((e) => e.kind === "action_refused")).toHaveLength(3);
    const questions = view.questions.filter((q) => q.askedBy.startsWith("supervisor"));
    expect(questions).toHaveLength(3);
    expect(questions[0]!.question).toContain("cancel_task");
    expect(withQueue((queue) => queue.getByTaskKey(api)!.status)).toBe("failed");
    expect(withQueue((queue) => queue.getByTaskKey(view.tasks[1]!.taskKey!)!.status)).toBe(
      "pending",
    );
  });

  test("ask_question records a question with options and nothing else", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor } = makeSupervisor((toolbox) => {
      toolbox.call("ask_question", {
        planId,
        question: "Should the retry reuse the old API key?",
        options: ["Yes", "No"],
        task: "api",
      });
      // A question about another plan is refused, not recorded here as asked.
      toolbox.call("ask_question", { planId: "plan_ffffffffff", question: "other plan?" });
    });
    settle("failed", "auth failed");
    await supervisor.tick();
    await supervisor.idle();
    const view = readPlanView(dir, planId)!;
    const asked = view.questions.find((q) => q.question.startsWith("Should the retry"))!;
    expect(asked).toMatchObject({ options: ["Yes", "No"], localId: "api", status: "open" });
  });

  test("a turn that changes nothing about a failure still asks a person", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor } = makeSupervisor(() => {});
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(
      readPlanView(dir, planId)!.questions.some((q) => q.question.includes("changed nothing")),
    ).toBe(true);
  });

  test("a failed turn asks a person instead of looping", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, turns } = makeSupervisor(() => {
      throw new Error("sandbox refused the turn");
    });
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
    expect(
      readPlanView(dir, planId)!.questions.some((q) => q.question.includes("sandbox refused")),
    ).toBe(true);
  });
});

describe("limits", () => {
  test("the per-plan cap turns the next trigger into a question", async () => {
    const { planId, api } = enqueueDefaultPlan();
    const { supervisor, turns, opts } = makeSupervisor((toolbox) => {
      toolbox.call("retry_task", { task: "api", reason: "try again" });
    });
    opts.settings = settings({ maxSupervisorTurns: 1 });
    writeFileSync(
      join(dir, "workspace.toml"),
      `${WORKSPACE_TOML}\n[orchestrator]\nmax_supervisor_turns = 1\n`,
    );
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
    settle("failed", "typecheck failed again");
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
    const view = readPlanView(dir, planId, 200)!;
    expect(view.supervisor).toMatchObject({ turns: 1, maxTurns: 1 });
    expect(view.questions.some((q) => q.question.includes("limit of 1 supervisor turns"))).toBe(
      true,
    );
    expect(kinds(planId)).toContain("supervisor_capped");
    expect(withQueue((queue) => queue.getByTaskKey(api)!.status)).toBe("failed");
  });

  test("the per-task cap stops turns for one task but not for others", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, turns, opts } = makeSupervisor((toolbox) => {
      toolbox.call("retry_task", { task: "api", reason: "try again" });
    });
    opts.settings = settings({ maxTurnsPerTask: 2 });
    for (let i = 0; i < 3; i++) {
      settle("failed", `typecheck failed (${i})`);
      await supervisor.tick();
      await supervisor.idle();
    }
    expect(turns).toHaveLength(2);
    expect(
      readPlanView(dir, planId)!.questions.some((q) =>
        q.question.includes("limit of 2 supervisor turns"),
      ),
    ).toBe(true);
  });

  test("nothing runs while the plan is paused, and resuming handles what happened", async () => {
    const { planId, api } = enqueueDefaultPlan();
    const { supervisor, turns } = makeSupervisor();
    expect(setPlanPaused(dir, planId, true, "dashboard")).toMatchObject({
      ok: true,
      changed: true,
    });
    settle("failed", "request failed: ECONNRESET");
    await supervisor.tick();
    await supervisor.idle();
    expect(withQueue((queue) => queue.getByTaskKey(api)!.status)).toBe("failed");
    expect(turns).toHaveLength(0);
    expect(readPlanView(dir, planId)!.paused).toBe(true);

    settle("failed", "typecheck failed");
    expect(setPlanPaused(dir, planId, false, "dashboard")).toMatchObject({
      ok: true,
      changed: true,
    });
    expect(setPlanPaused(dir, planId, false, "dashboard")).toMatchObject({
      ok: true,
      changed: false,
    });
    await supervisor.tick();
    await supervisor.idle();
    expect(readPlanView(dir, planId)!.paused).toBe(false);
    expect(kinds(planId)).toEqual(expect.arrayContaining(["paused", "resumed"]));
  });

  test("a plan that is not active cannot be paused", () => {
    const proposed = proposePlan(
      dir,
      {
        title: "T",
        goal: "g",
        contract: "",
        tasks: [{ localId: "a", title: "A", brief: BRIEF("a"), repo: "backend" }],
      },
      "cli",
    );
    if (!proposed.ok) throw new Error("plan");
    expect(setPlanPaused(dir, proposed.plan.id, true, "cli")).toMatchObject({
      ok: false,
      code: "not_active",
    });
    expect(setPlanPaused(dir, "plan_0000000000", true, "cli")).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });

  test("no turn starts while the harness is usage-limited; it runs after the window", async () => {
    const { planId } = enqueueDefaultPlan();
    limits["claude-code"] = NOW + 3_600_000;
    const { supervisor, turns } = makeSupervisor();
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(0);
    expect(kinds(planId)).toContain("supervisor_waiting");
    expect(withPlans((plans) => plans.supervision().state(planId).turnCount)).toBe(0);

    limits["claude-code"] = null;
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
  });

  test("a usage limit hit during a turn refunds it and waits", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, turns } = makeSupervisor(undefined, {
      launcher: async (spec) => {
        turns.push(spec);
        return { done: Promise.reject(new UsageLimitError("in 1 hour", "daily")), kill: () => {} };
      },
    });
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(limits["claude-code"]).toBeGreaterThan(clock);
    expect(withPlans((plans) => plans.supervision().state(planId).turnCount)).toBe(0);
    expect(withPlans((plans) => plans.supervision().pendingTriggers(planId))).toHaveLength(1);
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
  });

  test("a usage-limit abort leaves no supervisor_turn event behind", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor } = makeSupervisor(undefined, {
      launcher: async () => ({
        done: Promise.reject(new UsageLimitError("in 1 hour", "daily")),
        kill: () => {},
      }),
    });
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(kinds(planId)).not.toContain("supervisor_turn");
  });

  test("a turn killed by shutdown is refunded and its triggers stay pending", async () => {
    const { planId } = enqueueDefaultPlan();
    let supervisorRef: { stop: () => unknown } | undefined;
    const { supervisor } = makeSupervisor(undefined, {
      launcher: async () => ({
        // A killed child resolves instead of rejecting.
        done: Promise.resolve().then(() => void supervisorRef?.stop()),
        kill: () => {},
      }),
    });
    supervisorRef = supervisor;
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(withPlans((plans) => plans.supervision().state(planId).turnCount)).toBe(0);
    expect(withPlans((plans) => plans.supervision().pendingTriggers(planId))).toHaveLength(1);
    expect(kinds(planId)).not.toContain("supervisor_turn_done");
    expect(kinds(planId)).not.toContain("supervisor_turn");
  });

  test("an instruction is settled when its turn throws, so the next tick starts no turn", async () => {
    const { planId } = enqueueDefaultPlan();
    let views = 0;
    const { supervisor, turns } = makeSupervisor(undefined, {
      // The pass reads the view once; the turn reads it again after counting
      // itself, so failing the second read throws out of executeTurn.
      assistant: () => {
        views += 1;
        if (views === 2) throw new Error("view exploded");
        return {
          settings: {
            enabled: true,
            maxConcurrentTurns: DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS,
          },
          checkoutPaths: [],
        };
      },
    });
    withPlans((plans) =>
      plans.supervision().addInstruction({ planId, actor: "cli", message: "do something" }),
    );
    await supervisor.tick();
    await supervisor.idle();
    expect(views).toBeGreaterThanOrEqual(2);
    expect(withPlans((plans) => plans.supervision().pendingInstructions(planId))).toHaveLength(0);
    const turnCount = withPlans((plans) => plans.supervision().state(planId).turnCount);
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(0);
    expect(withPlans((plans) => plans.supervision().state(planId).turnCount)).toBe(turnCount);
  });

  test("a turn cannot read env files or stored OAuth tokens", async () => {
    enqueueDefaultPlan();
    const { supervisor, turns } = makeSupervisor();
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    expect(turns[0]?.policy.denyReadPaths).toEqual(
      [".env", "env", "credentials"].map((name) => join(dir, name)),
    );
  });

  test("turns are serialized per plan", async () => {
    const { planId } = enqueueDefaultPlan();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let running = 0;
    let peak = 0;
    const { supervisor, turns } = makeSupervisor(undefined, {
      launcher: async (spec) => {
        turns.push(spec);
        running += 1;
        peak = Math.max(peak, running);
        return {
          done: gate.then(() => {
            running -= 1;
          }),
          kill: () => {},
        };
      },
    });
    settle("failed", "typecheck failed");
    await supervisor.tick();
    // A second trigger arrives while the first turn is still running.
    withPlans((plans) =>
      plans
        .supervision()
        .addTrigger({ planId, kind: "failure", taskKey: undefined, detail: "another" }),
    );
    await supervisor.tick();
    await supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turns).toHaveLength(1);
    release();
    await supervisor.idle();
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(2);
    expect(peak).toBe(1);
  });

  const retryApi = (toolbox: SupervisorToolbox) => {
    toolbox.call("retry_task", { task: "api", reason: "try again" });
  };

  /** A turn that retries the task and ends only when released. */
  function gatedSupervisor() {
    const gate = Promise.withResolvers<void>();
    const harness = makeSupervisor(undefined, {
      launcher: async (spec) => {
        harness.turns.push(spec);
        retryApi(spec.toolbox);
        return { done: gate.promise, kill: () => {} };
      },
    });
    return { ...harness, release: gate.resolve, fail: gate.reject };
  }

  const pending = (planId: string) =>
    withPlans((plans) => plans.supervision().pendingTriggers(planId));

  /** The task fails, its turn retries it, and it fails the same way before the turn ends. */
  async function failTwiceDuringTurn(supervisor: PlanSupervisor, turns: SupervisorTurnSpec[]) {
    settle("failed", "typecheck failed");
    await supervisor.tick();
    while (turns.length === 0) await Bun.sleep(5);
    settle("failed", "typecheck failed");
    await supervisor.tick();
  }

  test("the same failure during a running turn is handled by the next one", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, turns, release } = gatedSupervisor();
    await failTwiceDuringTurn(supervisor, turns);
    const [first, second] = pending(planId);
    expect(second).toMatchObject({ kind: first!.kind, detail: first!.detail });
    release();
    await supervisor.idle();
    expect(pending(planId).map((trigger) => trigger.id)).toEqual([second!.id]);
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(2);
    expect(pending(planId)).toEqual([]);
  });

  test("past a cap of one turn per task, that failure is asked about", async () => {
    const { planId, api } = enqueueDefaultPlan();
    const { supervisor, turns, release, completed, opts } = gatedSupervisor();
    opts.settings = settings({ maxTurnsPerTask: 1 });
    await failTwiceDuringTurn(supervisor, turns);
    release();
    await supervisor.idle();
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
    expect(kinds(planId)).toContain("supervisor_capped");
    expect(
      readPlanView(dir, planId)!.questions.some(
        (q) => q.taskKey === api && q.question.includes("limit of 1 supervisor turns"),
      ),
    ).toBe(true);
    expect(completed).toEqual([]);
    expect(readPlanView(dir, planId)!.status).toBe("active");
  });

  test.each([
    ["a usage limit", new UsageLimitError("in 1 hour", "daily")],
    ["a worker stop", undefined],
  ])("after %s the old trigger and its newer twin are one", async (_name, error) => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, turns, release, fail } = gatedSupervisor();
    await failTwiceDuringTurn(supervisor, turns);
    const newer = pending(planId)[1]!.id;
    if (error) fail(error);
    else {
      supervisor.stop();
      release();
    }
    await supervisor.idle();
    expect(pending(planId).map((trigger) => trigger.id)).toEqual([newer]);
  });

  test("identical triggers merge until a turn claims one; a crash lets the claim go", async () => {
    const { planId } = enqueueDefaultPlan();
    const add = () =>
      withPlans((plans) =>
        plans.supervision().addTrigger({ planId, kind: "failure", detail: "boom" }),
      );
    const claim = () =>
      withPlans((plans) =>
        plans.supervision().claimTriggers(pending(planId).map((trigger) => trigger.id)),
      );
    add();
    add();
    expect(pending(planId)).toHaveLength(1);
    // The worker dies with the claim in place; a new one starts.
    claim();
    add();
    add();
    expect(pending(planId)).toHaveLength(2);
    limits["claude-code"] = NOW + 3_600_000;
    const { supervisor } = makeSupervisor();
    supervisor.start(3_600_000);
    supervisor.stop();
    expect(pending(planId)).toHaveLength(1);
    add();
    expect(pending(planId)).toHaveLength(1);
  });

  test("replace takes the place of a claimed trigger too", () => {
    const { planId } = enqueueDefaultPlan();
    withPlans((plans) => {
      const supervision = plans.supervision();
      const input = { planId, kind: "interface_review", detail: "Compare", replace: true };
      supervision.addTrigger(input);
      const old = supervision.pendingTriggers(planId)[0]!.id;
      supervision.claimTriggers([old]);
      supervision.addTrigger(input);
      expect(supervision.pendingTriggers(planId).map((trigger) => trigger.id)).not.toContain(old);
      expect(supervision.pendingTriggers(planId)).toHaveLength(1);
    });
  });

  test("an answer is handed to the next turn, which starts right away", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, turns } = makeSupervisor();
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    const question = readPlanView(dir, planId)!.questions[0]!;
    expect(
      answerPlanQuestion(dir, planId, question.id, "  Retry api  ", "dashboard"),
    ).toMatchObject({
      ok: true,
    });
    expect(answerPlanQuestion(dir, planId, question.id, "again", "dashboard")).toMatchObject({
      ok: false,
      code: "not_open",
    });
    expect(answerPlanQuestion(dir, planId, 9999, "x", "dashboard")).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(answerPlanQuestion(dir, planId, question.id, "   ", "dashboard")).toMatchObject({
      ok: false,
      code: "invalid",
    });
    const before = turns.length;
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(before + 1);
    expect(turns.at(-1)!.prompt).toContain("Retry api");
    expect(turns.at(-1)!.prompt).toContain(question.question);
  });
});

describe("notifications", () => {
  test("the notification of a question carries its recommendation, when it has one", async () => {
    enqueueDefaultPlan();
    const { supervisor } = makeSupervisor((toolbox) => {
      const ask = (question: string, extra: Record<string, unknown> = {}) =>
        toolbox.call("ask_question", {
          planId: toolbox.planId,
          question,
          options: ["Yes", "No"],
          ...extra,
        });
      ask("With?", { recommendedOption: "No", recommendationReason: "It is safer." });
      ask("Without?");
    });
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    const db = new Database(workspaceDbPath(dir), { readonly: true });
    try {
      const bodies = db
        .query("SELECT body FROM notifications WHERE kind = 'plan_question'")
        .all()
        .map((row) => (row as { body: string }).body);
      expect(bodies).toContain("With?\nRecommended: No\nWhy: It is safer.");
      expect(bodies).toContain("Without?");
    } finally {
      db.close();
    }
  });

  test("a question and a blocked plan reach the notification inbox", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor } = makeSupervisor();
    settle("failed", "typecheck failed");
    await supervisor.tick();
    await supervisor.idle();
    const { Database } = await import("bun:sqlite");
    const db = new Database(workspaceDbPath(dir), { readonly: true });
    try {
      const rows = db
        .query("SELECT kind, severity, resolved_at FROM notifications ORDER BY id")
        .all() as Array<{ kind: string; severity: string; resolved_at: number | null }>;
      expect(rows.map((row) => row.kind)).toEqual(
        expect.arrayContaining(["plan_question", "plan_blocked"]),
      );
      expect(rows.every((row) => row.severity === "high" && row.resolved_at === null)).toBe(true);
    } finally {
      db.close();
    }
    for (const question of readPlanView(dir, planId)!.questions) {
      answerPlanQuestion(dir, planId, question.id, "ok", "dashboard");
    }
    const after = new Database(workspaceDbPath(dir), { readonly: true });
    try {
      const open = after
        .query("SELECT COUNT(*) AS n FROM notifications WHERE resolved_at IS NULL")
        .get() as { n: number };
      expect(open.n).toBe(0);
    } finally {
      after.close();
    }
  });
});

describe("turn caps and charges", () => {
  async function pass(supervisor: PlanSupervisor): Promise<void> {
    await supervisor.tick();
    await supervisor.idle();
  }

  const usage = (planId: string) => readPlanView(dir, planId)!.supervisor;

  const turnEvents = (planId: string) =>
    withPlans((plans) => plans.eventsOfKind(planId, "supervisor_turn"));

  function answerTrigger(planId: string, taskKey?: string): void {
    withPlans((plans) =>
      plans
        .supervision()
        .addTrigger({ planId, kind: "answer", detail: "The person answered: go on", taskKey }),
    );
  }

  function instruct(planId: string): void {
    withPlans((plans) =>
      plans.supervision().addInstruction({ planId, actor: "cli", message: "carry on" }),
    );
  }

  /** Turns used before this change: counted on the plan and, per task, as bare events. */
  function useTurns(planId: string, count: number, taskKey?: string): void {
    withPlans((plans) => {
      for (let i = 0; i < count; i++) {
        plans.supervision().incrementTurns(planId);
        plans.appendEvent(planId, "supervisor_turn", "supervisor", taskKey ? { taskKey } : {});
      }
    });
  }

  function proposeSized(tasks: number): string {
    const proposed = proposePlan(
      dir,
      {
        title: "Big",
        goal: "g",
        contract: "",
        tasks: Array.from({ length: tasks }, (_, i) => ({
          localId: `t${i}`,
          title: `Task ${i}`,
          brief: BRIEF(`Do ${i}`),
          repo: "backend",
        })),
      },
      "cli",
    );
    if (!proposed.ok) throw new Error(proposed.errors.join("; "));
    return proposed.plan.id;
  }

  test.each([
    [5, 40],
    [15, 60],
  ])("a %i-task plan gets %i turns by default; a setting wins", (tasks, cap) => {
    const planId = proposeSized(tasks);
    expect(usage(planId).maxTurns).toBe(cap);
    writeFileSync(
      join(dir, "workspace.toml"),
      `${WORKSPACE_TOML}\n[orchestrator]\nmax_supervisor_turns = 7\n`,
    );
    expect(usage(planId).maxTurns).toBe(7);
  });

  test("answer- and instruction-only turns are not charged, even past the cap", async () => {
    const { planId, api } = enqueueDefaultPlan();
    useTurns(planId, 1);
    const { supervisor, turns, opts } = makeSupervisor((toolbox) => {
      toolbox.call("amend_contract", { contract: "new", reason: "asked" });
    });
    opts.settings = settings({ maxSupervisorTurns: 1, maxTurnsPerTask: 0 });
    answerTrigger(planId, api);
    await pass(supervisor);
    instruct(planId);
    await pass(supervisor);
    expect(turns).toHaveLength(2);
    expect(usage(planId)).toMatchObject({ turns: 1, personTurns: 2 });
    expect(usage(planId).busiestTask).toBeUndefined();
    expect(turnEvents(planId).map((event) => event.detail.charged)).toEqual([
      undefined,
      false,
      false,
    ]);
  });

  test("a turn with mixed triggers is charged", async () => {
    const { planId } = enqueueDefaultPlan();
    const { supervisor, turns } = makeSupervisor((toolbox) => {
      toolbox.call("retry_task", { task: "api", reason: "try again" });
    });
    settle("failed", "typecheck failed");
    instruct(planId);
    await pass(supervisor);
    expect(turns).toHaveLength(1);
    expect(usage(planId)).toMatchObject({ turns: 1, personTurns: 0 });
    expect(turnEvents(planId)[0]!.detail.charged).toBe(true);
  });

  test("a task gets 5 turns of its own; earlier events without `charged` count", async () => {
    const { planId, api } = enqueueDefaultPlan();
    useTurns(planId, 4, api);
    const { supervisor, turns } = makeSupervisor((toolbox) => {
      toolbox.call("retry_task", { task: "api", reason: "try again" });
    });
    for (let i = 0; i < 2; i++) {
      settle("failed", `typecheck failed (${i})`);
      await pass(supervisor);
    }
    expect(turns).toHaveLength(1);
    expect(usage(planId)).toMatchObject({ turns: 5, busiestTask: { localId: "api", turns: 5 } });
    expect(
      readPlanView(dir, planId)!.questions.some((q) =>
        q.question.includes("limit of 5 supervisor turns"),
      ),
    ).toBe(true);
  });

  test("a person starts at most 100 turns on one plan", async () => {
    const { planId } = enqueueDefaultPlan();
    withPlans((plans) => {
      for (let i = 0; i < 100; i++) plans.supervision().incrementTurns(planId, 1, true);
    });
    const { supervisor, turns } = makeSupervisor();
    answerTrigger(planId);
    instruct(planId);
    await pass(supervisor);
    expect(turns).toHaveLength(0);
    expect(withPlans((plans) => plans.supervision().pendingTriggers(planId))).toHaveLength(0);
    expect(usage(planId).instructions[0]!.reply).toContain("100 person-initiated turns");
    expect(readPlanView(dir, planId)!.questions).toHaveLength(0);
    expect(kinds(planId)).toContain("supervisor_capped");
  });

  /** Additions recorded before `personRequested` existed, each with its task. */
  function oldAdditions(planId: string, count: number): void {
    withPlans((plans) => {
      for (let i = 0; i < count; i++) {
        const localId = `old-${i}`;
        plans.addTask(planId, {
          localId,
          title: localId,
          brief: BRIEF(localId),
          repo: "backend",
          dependsOn: [],
          taskKey: `key-${localId}`,
        });
        plans.appendEvent(planId, "supervisor_add_task", "supervisor", { localId });
      }
    });
  }

  const addFix = (toolbox: SupervisorToolbox) =>
    toolbox.call("add_plan_task", {
      title: "Fix up",
      brief: BRIEF("Fix it"),
      repo: "backend",
      reason: "needed",
    });

  const additionEvents = (planId: string) =>
    withPlans((plans) => plans.eventsOfKind(planId, "supervisor_add_task"));

  test("an instruction-only turn adds tasks past the cap without counting them", async () => {
    const { planId } = enqueueDefaultPlan();
    oldAdditions(planId, 10);
    const results: unknown[] = [];
    const { supervisor } = makeSupervisor((toolbox) => {
      results.push(addFix(toolbox), addFix(toolbox));
    });
    instruct(planId);
    await pass(supervisor);
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    expect(
      additionEvents(planId)
        .slice(-2)
        .map((event) => event.detail.personRequested),
    ).toEqual([true, true]);
    expect(usage(planId)).toMatchObject({ addedTasks: 10, maxAddedTasks: 10 });
    expect(readPlanView(dir, planId)!.questions).toHaveLength(0);
  });

  test.each([
    ["a failure", () => void settle("failed", "typecheck failed")],
    [
      "a failure and an instruction",
      (planId: string) => {
        settle("failed", "typecheck failed");
        instruct(planId);
      },
    ],
    ["an answer", (planId: string) => answerTrigger(planId)],
  ])("at the cap, a turn for %s asks instead of adding", async (_, trigger) => {
    const { planId } = enqueueDefaultPlan();
    oldAdditions(planId, 10);
    const results: unknown[] = [];
    const { supervisor } = makeSupervisor((toolbox) => {
      results.push(addFix(toolbox));
    });
    trigger(planId);
    await pass(supervisor);
    expect(results).toMatchObject([{ ok: false, refused: true }]);
    expect(additionEvents(planId)).toHaveLength(10);
    expect(
      readPlanView(dir, planId)!.questions.some((q) =>
        q.question.includes("already added 10 tasks"),
      ),
    ).toBe(true);
  });

  test("old additions count, and the configured cap wins", async () => {
    const { planId } = enqueueDefaultPlan();
    oldAdditions(planId, 1);
    const results: unknown[] = [];
    const { supervisor, opts } = makeSupervisor((toolbox) => {
      results.push(addFix(toolbox), addFix(toolbox));
    });
    opts.settings = settings({ maxAddedTasks: 2 });
    settle("failed", "typecheck failed");
    await pass(supervisor);
    expect(results).toMatchObject([{ ok: true }, { ok: false, refused: true }]);
    expect(additionEvents(planId).at(-1)!.detail.personRequested).toBe(false);
  });

  test("max_added_tasks = 0 asks even for an instruction", async () => {
    const { planId } = enqueueDefaultPlan();
    const results: unknown[] = [];
    const { supervisor, opts } = makeSupervisor((toolbox) => {
      results.push(addFix(toolbox));
    });
    opts.settings = settings({ maxAddedTasks: 0 });
    instruct(planId);
    await pass(supervisor);
    expect(results).toMatchObject([{ ok: false, refused: true }]);
    expect(additionEvents(planId)).toHaveLength(0);
  });

  test.each([
    [5, 10],
    [15, 15],
  ])("a %i-task plan may add %i tasks by default; a setting wins", (tasks, cap) => {
    const planId = proposeSized(tasks);
    expect(enqueuePlan({ workspaceDir: dir, planId, actor: "cli" }).ok).toBe(true);
    // Added tasks do not grow the default: it follows the original plan.
    oldAdditions(planId, 3);
    expect(usage(planId)).toMatchObject({ addedTasks: 3, maxAddedTasks: cap });
    writeFileSync(
      join(dir, "workspace.toml"),
      `${WORKSPACE_TOML}\n[orchestrator]\nmax_added_tasks = 4\n`,
    );
    expect(usage(planId).maxAddedTasks).toBe(4);
  });

  test("a database from before person turns were counted gains the new columns", () => {
    const { planId } = enqueueDefaultPlan();
    useTurns(planId, 2);
    const db = new Database(workspaceDbPath(dir));
    db.run("ALTER TABLE plan_supervisor DROP COLUMN person_turn_count");
    db.run("ALTER TABLE plan_questions DROP COLUMN acceptable");
    db.run("ALTER TABLE plan_questions DROP COLUMN accept_option");
    db.run("ALTER TABLE plan_questions DROP COLUMN recommended_option");
    db.run("ALTER TABLE plan_questions DROP COLUMN recommendation_reason");
    db.run(
      `INSERT INTO plan_questions (plan_id, question, options, asked_by, created_at)
       VALUES (?, 'old', '["Yes","No"]', 'supervisor', 1)`,
      [planId],
    );
    db.close();
    expect(usage(planId)).toMatchObject({ turns: 2, personTurns: 0 });
    // Read before anything migrated the table, and again after.
    expect(readPlanView(dir, planId)!.questions[0]).not.toHaveProperty("recommendation");
    const recommendation = { option: "A", reason: "It is safer." };
    withPlans((plans) => {
      plans.supervision().incrementTurns(planId, 1, true);
      plans.supervision().addQuestion({
        planId,
        question: "q",
        options: ["A"],
        askedBy: "rules",
        acceptance: {},
        recommendation,
      });
    });
    expect(usage(planId)).toMatchObject({ turns: 2, personTurns: 1 });
    const [old, added] = readPlanView(dir, planId)!.questions;
    expect(old).toMatchObject({ question: "old", options: ["Yes", "No"] });
    expect(old).not.toHaveProperty("recommendation");
    expect(added).toMatchObject({ acceptance: {}, recommendation });
  });
});
