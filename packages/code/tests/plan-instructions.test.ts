import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { AssistantUsageLimits } from "../src/lib/assistant/usage-limits";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { setPlanPaused } from "../src/lib/plans/plan-controls";
import { instructPlanSupervisor } from "../src/lib/plans/plan-instruct";
import { PlanSupervisor } from "../src/lib/plans/plan-supervisor";
import { listPlanSummaries, readPlanView } from "../src/lib/plans/plan-view";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { readSupervisorStatus } from "../src/lib/plans/supervisor-state";
import type { SupervisorToolbox } from "../src/lib/plans/supervisor-toolbox";
import type { SupervisorTurnSpec } from "../src/lib/plans/supervisor-turn";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { PlanStore } from "../src/lib/state/plans";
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
`;

const BRIEF =
  "## Goal\nAdd retries.\n\nChange only the files named here and keep the public API stable. " +
  "Write the code in small commits and keep the existing style of the surrounding module. " +
  "Do not touch unrelated modules, configuration, or generated files in this change.\n\n" +
  "## Acceptance\n- covered by a test\n";

const NOW = 1_800_000_000_000;

let dir: string;
let clock = NOW;
let limits: Record<string, number | null>;
let maxTurns = 10;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-instructions-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  clock = NOW;
  limits = {};
  maxTurns = 10;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const usageLimits: AssistantUsageLimits = {
  limitedUntil: (harness) => limits[harness] ?? null,
  record: (harness) => {
    limits[harness] = clock + 3_600_000;
    return limits[harness]!;
  },
};

type Script = (toolbox: SupervisorToolbox, spec: SupervisorTurnSpec) => void | Promise<void>;

function makeSupervisor(script: Script = () => {}) {
  const turns: SupervisorTurnSpec[] = [];
  const settings = (): OrchestratorSettings => ({
    conformanceReview: false,
    maxSupervisorTurns: maxTurns,
    maxTurnsPerTask: 5,
    maxAutoRetries: 3,
  });
  const supervisor = new PlanSupervisor({
    workspaceDir: dir,
    settings,
    assistant: () => ({
      settings: { enabled: true, maxConcurrentTurns: DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS },
      checkoutPaths: [],
    }),
    harnessChain: () => ["claude-code"],
    supportedHarnesses: () => ["claude-code"],
    usageLimits,
    now: () => clock,
    log: () => {},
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
  });
  return { supervisor, turns };
}

function propose() {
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
  return proposed.plan.id;
}

function activePlan(): string {
  const planId = propose();
  const enqueued = enqueuePlan({ workspaceDir: dir, planId, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  return planId;
}

function withPlans<T>(fn: (plans: PlanStore) => T): T {
  const plans = new PlanStore(workspaceDbPath(dir));
  try {
    return fn(plans);
  } finally {
    plans.close();
  }
}

const view = (planId: string) => readPlanView(dir, planId, 200)!;
const kinds = (planId: string) => view(planId).events.map((event) => event.kind);

describe("recording an instruction", () => {
  test("stores the trimmed message with its actor and a timeline event", () => {
    const planId = activePlan();
    const outcome = instructPlanSupervisor(
      dir,
      planId,
      { message: "  retry api  " },
      "dashboard:me",
    );
    expect(outcome).toMatchObject({
      ok: true,
      instruction: { actor: "dashboard:me", message: "retry api" },
    });
    const event = view(planId).events.find((e) => e.kind === "instruction")!;
    expect(event).toMatchObject({ actor: "dashboard:me", detail: { message: "retry api" } });
    expect(view(planId).supervisor.instructions).toHaveLength(1);
  });

  test("rejects an empty, over-long or malformed message", () => {
    const planId = activePlan();
    for (const input of [{ message: "   " }, { message: "x".repeat(4001) }, {}, null, "text"]) {
      expect(instructPlanSupervisor(dir, planId, input, "cli")).toMatchObject({
        ok: false,
        code: "invalid",
      });
    }
  });

  test("refuses unknown, draft, completed, cancelled and paused plans", () => {
    expect(instructPlanSupervisor(dir, "plan_abc123", { message: "x" }, "cli")).toMatchObject({
      ok: false,
      code: "not_found",
    });
    const draft = propose();
    expect(instructPlanSupervisor(dir, draft, { message: "x" }, "cli")).toMatchObject({
      ok: false,
      code: "not_active",
      error: expect.stringContaining("draft"),
    });
    for (const status of ["completed", "cancelled"] as const) {
      const planId = activePlan();
      withPlans((plans) => plans.transition(planId, ["active"], status));
      expect(instructPlanSupervisor(dir, planId, { message: "x" }, "cli")).toMatchObject({
        ok: false,
        code: "not_active",
        error: expect.stringContaining(status),
      });
    }
    const paused = activePlan();
    setPlanPaused(dir, paused, true, "cli");
    expect(instructPlanSupervisor(dir, paused, { message: "x" }, "cli")).toMatchObject({
      ok: false,
      code: "paused",
      error: expect.stringContaining("resume"),
    });
  });
});

describe("handling an instruction", () => {
  test("the next turn sees it with its actor, and the reply lands under it", async () => {
    const planId = activePlan();
    const { supervisor, turns } = makeSupervisor((toolbox) => {
      toolbox.call("ask_question", { planId, question: "Which backoff?", options: ["a", "b"] });
    });
    instructPlanSupervisor(dir, planId, { message: "Prefer jittered backoff" }, "mcp");
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain("Prefer jittered backoff");
    expect(turns[0]!.prompt).toContain("from mcp");
    const [instruction] = view(planId).supervisor.instructions;
    expect(instruction).toMatchObject({ actor: "mcp", message: "Prefer jittered backoff" });
    expect(instruction!.handledAt).toBeDefined();
    expect(instruction!.reply).toContain("1 question(s) asked");
    expect(kinds(planId)).toContain("instruction_reply");
    expect(withPlans((plans) => plans.supervision().pendingInstructions(planId))).toHaveLength(0);
    // Consumed: the next pass starts no turn.
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(1);
    expect(view(planId).supervisor).toMatchObject({ turns: 0, personTurns: 1 });
  });

  test("the supervisor's own words are the reply when it wrote some", async () => {
    const planId = activePlan();
    const { supervisor } = makeSupervisor();
    instructPlanSupervisor(dir, planId, { message: "do something" }, "cli");
    await supervisor.tick();
    await supervisor.idle();
    // The fake harness wrote nothing and changed nothing: that is the reply, and a person is asked.
    expect(view(planId).supervisor.instructions[0]!.reply).toBe("The supervisor changed nothing.");
    expect(view(planId).questions.some((q) => q.question.includes("did not act"))).toBe(true);
  });

  test("a request it may not carry out becomes a question, not an action", async () => {
    const planId = activePlan();
    const results: unknown[] = [];
    const { supervisor } = makeSupervisor((toolbox) => {
      results.push(toolbox.call("cancel_task", { task: "api", reason: "asked to" }));
    });
    instructPlanSupervisor(dir, planId, { message: "Cancel the running api task" }, "dashboard");
    await supervisor.tick();
    await supervisor.idle();
    expect(results[0]).toMatchObject({ ok: false, refused: true });
    expect(kinds(planId)).toContain("action_refused");
    expect(view(planId).questions.some((q) => q.question.includes("cancel_task"))).toBe(true);
    expect(view(planId).supervisor.instructions[0]!.reply).toContain("may not do alone");
  });

  test("past the turn cap an instruction becomes a question and no turn runs", async () => {
    const planId = activePlan();
    maxTurns = 0;
    const { supervisor, turns } = makeSupervisor();
    instructPlanSupervisor(dir, planId, { message: "Add a fix-up task" }, "mcp");
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(0);
    const open = view(planId).questions.filter((q) => q.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("Add a fix-up task");
    expect(kinds(planId)).toContain("supervisor_capped");
    expect(view(planId).supervisor.instructions[0]!.reply).toContain("asked a question");
    expect(view(planId).supervisor.turns).toBe(0);
  });

  test("never interrupts a running turn: it waits, and turns stay serialized", async () => {
    const planId = activePlan();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const { supervisor, turns } = makeSupervisor(async () => {
      if (!first) return;
      first = false;
      await gate;
    });
    instructPlanSupervisor(dir, planId, { message: "first" }, "cli");
    await supervisor.tick();
    await Bun.sleep(20);
    expect(view(planId).supervisor).toMatchObject({ state: "running" });
    expect(view(planId).supervisor.detail).toContain("instruction from cli");
    instructPlanSupervisor(dir, planId, { message: "second" }, "cli");
    await supervisor.tick();
    expect(turns).toHaveLength(1);
    release();
    await supervisor.idle();
    expect(view(planId).supervisor.state).not.toBe("running");
    await supervisor.tick();
    await supervisor.idle();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.prompt).toContain("second");
    expect(turns[1]!.prompt).not.toContain("from cli:\n  > first");
  });

  test("a plan with an unhandled instruction does not complete", async () => {
    const planId = activePlan();
    const { supervisor } = makeSupervisor();
    withPlans((plans) =>
      plans.supervision().addInstruction({ planId, actor: "cli", message: "x" }),
    );
    const queue = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      const claimed = queue.claimNext([], Number.MAX_SAFE_INTEGER)!;
      queue.finish(claimed.id, "done");
      expect(queue.completeSettledPlans()).toEqual([]);
    } finally {
      queue.close();
    }
    void supervisor;
  });
});

describe("supervisor state", () => {
  test("idle, waiting for an answer, paused, usage-limited, and inactive", async () => {
    const planId = activePlan();
    const { supervisor } = makeSupervisor();
    expect(view(planId).supervisor.state).toBe("idle");
    expect(listPlanSummaries(dir)[0]!.supervisorState).toBe("idle");

    withPlans((plans) =>
      plans.supervision().addQuestion({ planId, question: "Q?", askedBy: "supervisor" }),
    );
    expect(view(planId).supervisor.state).toBe("waiting_for_answer");
    expect(listPlanSummaries(dir)[0]!.supervisorState).toBe("waiting_for_answer");

    setPlanPaused(dir, planId, true, "cli");
    expect(view(planId).supervisor.state).toBe("paused");
    setPlanPaused(dir, planId, false, "cli");

    // Usage-limited: work is pending but the harness is paused.
    limits["claude-code"] = clock + 3_600_000;
    instructPlanSupervisor(dir, planId, { message: "go" }, "cli");
    await supervisor.tick();
    await supervisor.idle();
    expect(view(planId).supervisor).toMatchObject({
      state: "usage_limited",
      until: clock + 3_600_000,
    });
    expect(listPlanSummaries(dir)[0]!.supervisorState).toBe("usage_limited");
    // Once the window has passed the plan reads idle again.
    const status = withPlans((plans) => readSupervisorStatus(plans, planId, clock + 2 * 3_600_000));
    expect(status.state).toBe("waiting_for_answer");

    withPlans((plans) => plans.transition(planId, ["active"], "cancelled"));
    expect(view(planId).supervisor.state).toBe("inactive");
    expect(listPlanSummaries(dir)[0]!.supervisorState).toBe("inactive");
  });

  test("a turn marker left by a dead worker is cleared when a supervisor starts", () => {
    const planId = activePlan();
    withPlans((plans) => plans.supervision().markTurnRunning(planId, "api (failure)", clock));
    expect(withPlans((plans) => plans.supervision().turnRunning(planId))).not.toBeNull();
    const { supervisor } = makeSupervisor();
    supervisor.start(3_600_000);
    supervisor.stop();
    expect(withPlans((plans) => plans.supervision().turnRunning(planId))).toBeNull();
  });
});
