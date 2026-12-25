import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveHarness } from "@devintern/agent-harness";

import { chooseModel, MODEL_ROUTING_ENV } from "../src/lib/agent/model-routing";
import type { TaskModelRoutingRule } from "../src/lib/agent/model-routing";
import { resolveAgentModel } from "../src/lib/agent/model";
import { resolveExecutionPreferences } from "../src/lib/agent/execution-preferences";
import {
  clearAgentRuntimeOverrides,
  getAgentRuntimeOverrides,
  setAgentRuntimeOverrides,
} from "../src/lib/agent/runtime-overrides";
import {
  beginRun,
  endRun,
  getActiveRunContext,
  recordRunBranch,
  recordRunStage,
  resetRunRecorder,
  RunStore,
} from "../src/lib/state/run-recorder";
import type { RunMeta, RunRecord } from "../src/lib/state/run-recorder";
import { MAX_DETAIL_LENGTH } from "../src/lib/state/run-stage-rows";
import { INJECTED_CREATED_AT_ENV } from "../src/lib/state/session-pickup";
import type { DeferredProgress, SessionPickupDecision } from "../src/lib/state/session-pickup";
import { applyModelRouting } from "../src/lib/task/apply-model-routing";
import type { ModelRoutingInput } from "../src/lib/task/apply-model-routing";
import { WORKSPACE_REPO_ENV } from "../src/lib/workspace/env";

const ENV_KEYS = [
  "WEBHOOK_QUEUE_DB",
  "AGENT_MODEL",
  "AGENT_HARNESS",
  "CLAUDE_CODE_MODEL",
  "CODEX_MODEL",
  MODEL_ROUTING_ENV,
  WORKSPACE_REPO_ENV,
  INJECTED_CREATED_AT_ENV,
];
const TASK: RunMeta = { origin: "task", taskKey: "PROJ-1", tracker: "jira", repo: "web" };
const SMALL = { size: "small" as const, traits: [] };

let dir: string;
let saved: (string | undefined)[];

beforeEach(() => {
  saved = ENV_KEYS.map((key) => process.env[key]);
  for (const key of ENV_KEYS) delete process.env[key];
  dir = mkdtempSync(join(tmpdir(), "apply-model-routing-"));
  process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
  process.env[WORKSPACE_REPO_ENV] = "web";
  // Environment models are defaults, so a rule has to beat both of them.
  process.env.AGENT_MODEL = "env-default";
  process.env.CLAUDE_CODE_MODEL = "env-claude";
  resetRunRecorder();
  clearAgentRuntimeOverrides();
});

afterEach(() => {
  resetRunRecorder();
  clearAgentRuntimeOverrides();
  for (const [index, key] of ENV_KEYS.entries()) {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }
  rmSync(dir, { recursive: true, force: true });
});

function useRules(...rules: Partial<TaskModelRoutingRule>[]): void {
  process.env[MODEL_ROUTING_ENV] = JSON.stringify(
    rules.map((rule) => ({
      id: "r",
      harness: "claude-code",
      models: [{ model: "routed", weight: 1 }],
      split: false,
      ...rule,
    })),
  );
}

const SPLIT = {
  id: "trial",
  split: true,
  models: [
    { model: "opus", weight: 50 },
    { model: "sonnet", weight: 50 },
  ],
};

/** Route the active run and return what its implementation would use. */
function route({
  harness = "claude-code",
  ...input
}: Partial<ModelRoutingInput> & { harness?: string } = {}): string | undefined {
  clearAgentRuntimeOverrides();
  applyModelRouting({
    taskKey: "PROJ-1",
    agent: resolveHarness({ harnessName: harness }),
    agentRequested: false,
    prediction: SMALL,
    pickup: undefined,
    ...input,
  });
  return resolveAgentModel(harness);
}

function activeRun(): RunRecord {
  const store = new RunStore();
  try {
    return store.getRun(getActiveRunContext()!.id)!;
  } finally {
    store.close();
  }
}

/** Start the task's next run, finishing the one before it. */
function nextRun(meta: Partial<RunMeta> = {}, previous: "failed" | "deferred" = "failed"): void {
  endRun(previous);
  beginRun({ ...TASK, ...meta });
}

function resuming(deferred: Partial<DeferredProgress> = {}): SessionPickupDecision {
  return {
    kind: "resume",
    session: {
      runId: 1,
      taskKey: "PROJ-1",
      status: "deferred",
      branch: "feature/proj-1",
      deferred: { feasibilityDone: true, ...deferred },
    },
  };
}

describe("applyModelRouting", () => {
  test("a matching rule overrides the environment models and is recorded", () => {
    useRules({});
    beginRun(TASK);
    expect(route()).toBe("routed");
    expect(activeRun().modelRouting).toEqual({
      rule: "r",
      model: "routed",
      harness: "claude-code",
      split: false,
    });
  });

  test("a split records its weights and gives every task its own stable model", () => {
    useRules(SPLIT);
    const seen = new Set<string | undefined>();
    for (let i = 0; i < 12; i++) {
      const taskKey = `PROJ-${i}`;
      nextRun({ taskKey });
      const model = route({ taskKey });
      expect(model).toBe(chooseModel(SPLIT, taskKey));
      seen.add(model);
      expect(activeRun().modelRouting).toMatchObject({
        rule: "trial",
        split: true,
        weights: { opus: 50, sonnet: 50 },
      });
    }
    expect(seen).toEqual(new Set(["opus", "sonnet"]));
  });

  test("without rules, a match, or a prediction the default stays", () => {
    beginRun(TASK);
    expect(route()).toBe("env-claude");
    useRules({ size: ["large"] });
    expect(route()).toBe("env-claude");
    useRules({});
    expect(route({ prediction: undefined })).toBe("env-claude");
    expect(activeRun().modelRouting).toBeUndefined();
  });

  test("keeps the task's effort", () => {
    useRules({});
    beginRun(TASK);
    setAgentRuntimeOverrides({ effort: "high" });
    applyModelRouting({
      taskKey: "PROJ-1",
      agent: resolveHarness({ harnessName: "claude-code" }),
      agentRequested: false,
      prediction: SMALL,
      pickup: undefined,
    });
    expect(getAgentRuntimeOverrides()).toEqual({
      effort: "high",
      model: "routed",
      harness: "claude-code",
    });
  });

  test.each(["Model: haiku", "Harness: claude-code"])("a `%s` line wins", (line) => {
    const { agentRequested } = resolveExecutionPreferences({
      description: `## Execution preferences\n\n${line}\n`,
      currentAgent: resolveHarness({ harnessName: "claude-code" }),
    });
    useRules({});
    beginRun(TASK);
    expect(route({ agentRequested })).toBe("env-claude");
    expect(activeRun().modelRouting).toBeUndefined();
  });

  test("an effort line alone is no model choice", () => {
    const { agentRequested } = resolveExecutionPreferences({
      description: "## Execution preferences\n\nEffort: high\n",
      currentAgent: resolveHarness({ harnessName: "claude-code" }),
    });
    expect(agentRequested).toBe(false);
  });

  test("a run on another harness gets nothing, and the way back keeps the decision", () => {
    useRules(SPLIT);
    beginRun(TASK);
    const first = route();
    recordRunBranch("feature/proj-1");

    nextRun({ harness: "codex" }, "deferred");
    expect(route({ harness: "codex", pickup: resuming(), prediction: undefined })).toBe(
      "env-default",
    );
    expect(activeRun().modelRouting).toBeUndefined();

    nextRun({}, "deferred");
    expect(route({ pickup: resuming(), prediction: undefined })).toBe(first);
  });

  test("the first decision sticks when the prediction, weights, or matchers change", () => {
    useRules(SPLIT);
    beginRun(TASK);
    const first = route();
    const other = first === "opus" ? "sonnet" : "opus";

    useRules({
      ...SPLIT,
      size: ["large"],
      models: [
        { model: first!, weight: 1 },
        { model: other, weight: 1_000_000 },
      ],
    });
    nextRun();
    expect(route()).toBe(first);
    expect(activeRun().modelRouting?.weights).toEqual({ opus: 50, sonnet: 50 });
    nextRun();
    expect(route({ prediction: undefined })).toBe(first);
  });

  test("a removed rule, model, or harness is decided again", () => {
    useRules({ id: "old", models: [{ model: "a", weight: 1 }] });
    beginRun(TASK);
    expect(route()).toBe("a");
    useRules({ id: "old", models: [{ model: "b", weight: 1 }] });
    nextRun();
    expect(route()).toBe("b");
    useRules({ id: "new", models: [{ model: "c", weight: 1 }] });
    nextRun();
    expect(route()).toBe("c");
    useRules({ id: "new", harness: "codex", models: [{ model: "c", weight: 1 }] });
    nextRun();
    expect(route()).toBe("env-claude");
  });

  test("an explicit choice made later wins over the recorded one", () => {
    useRules({});
    beginRun(TASK);
    route();
    nextRun();
    expect(route({ agentRequested: true })).toBe("env-claude");
  });

  test("another repo's task, or an earlier ad-hoc task with the same key, is not the same task", () => {
    useRules({ models: [{ model: "a", weight: 1 }] });
    beginRun(TASK);
    route();
    const both = [
      { model: "a", weight: 1 },
      { model: "b", weight: 1_000_000_000 },
    ];
    useRules({ models: both });
    nextRun({ repo: "api" });
    expect(route()).toBe("b");
    nextRun();
    expect(route()).toBe("a");
    process.env[INJECTED_CREATED_AT_ENV] = String(Date.now() + 60_000);
    nextRun();
    expect(route()).toBe("b");
  });

  test("a resumed run that skips the check uses the deferred run's prediction", () => {
    useRules({ size: ["small"] });
    beginRun({ ...TASK, harness: "codex" });
    recordRunBranch("feature/proj-1");
    recordRunStage("feasibility", { status: "succeeded", detail: SMALL });
    route({ harness: "codex" });
    nextRun({}, "deferred");
    expect(route({ prediction: undefined, pickup: resuming() })).toBe("routed");
  });

  test("no first choice is made for an implementation that already began, and the log says so", () => {
    const log = spyOn(console, "log");
    useRules({});
    beginRun(TASK);
    recordRunBranch("feature/proj-1");
    recordRunStage("feasibility", { status: "succeeded", detail: SMALL });
    nextRun({}, "deferred");
    const session = { id: "s", harness: "claude-code", cwd: "/x", runStartedAt: 1 };
    for (const deferred of [
      { implementation: { runStartedAt: 1, step: "verify" } },
      { interruptedSessions: [session] },
    ]) {
      expect(route({ prediction: undefined, pickup: resuming(deferred) })).toBe("env-claude");
    }
    const skipped = log.mock.calls.filter(([line]) => String(line).includes("already began"));
    log.mockRestore();
    expect(skipped).toHaveLength(2);
    const elsewhere = { interruptedSessions: [{ ...session, harness: "codex" }] };
    expect(route({ prediction: undefined, pickup: resuming(elsewhere) })).toBe("routed");
  });

  test("an interrupted implementation is routed again when its rule stopped offering the model", () => {
    const session = { id: "s", harness: "claude-code", cwd: "/x", runStartedAt: 1 };
    const model = (name: string) => ({ models: [{ model: name, weight: 1 }] });
    for (const [index, deferred] of [
      { interruptedSessions: [session] },
      { implementation: { runStartedAt: 1, step: "verify" } },
    ].entries()) {
      const taskKey = `PROJ-${index}`;
      const resumed = { taskKey, prediction: undefined, pickup: resuming(deferred) };
      useRules({ id: "old", ...model("a") });
      nextRun({ taskKey });
      expect(route({ taskKey })).toBe("a");
      recordRunBranch("feature/proj-1");
      recordRunStage("feasibility", { status: "succeeded", detail: SMALL });

      nextRun({ taskKey }, "deferred");
      expect(route(resumed)).toBe("a");
      useRules({ id: "old", ...model("b") });
      nextRun({ taskKey }, "deferred");
      expect(route(resumed)).toBe("b");
      useRules({ id: "new", ...model("c") });
      nextRun({ taskKey }, "deferred");
      expect(route(resumed)).toBe("c");
      expect(activeRun().modelRouting).toMatchObject({ rule: "new", model: "c" });
    }
  });

  test("a truncated prediction does not lose the earlier decision", () => {
    const huge = { ...SMALL, reasoning: "x".repeat(MAX_DETAIL_LENGTH) };
    useRules({});
    beginRun(TASK);
    expect(route()).toBe("routed");
    recordRunBranch("feature/proj-1");
    recordRunStage("feasibility", { status: "succeeded", detail: huge });
    nextRun({}, "deferred");
    expect(route({ prediction: undefined, pickup: resuming() })).toBe("routed");
    // Without a decision to reuse, there is no prediction to choose from.
    useRules({ id: "new" });
    nextRun({}, "deferred");
    expect(route({ prediction: undefined, pickup: resuming() })).toBe("env-claude");
  });

  test("when recording fails a fixed model still applies and a split does not", () => {
    beginRun(TASK);
    const db = new Database(process.env.WEBHOOK_QUEUE_DB!);
    db.run(`CREATE TRIGGER no_routing BEFORE UPDATE OF model_rule ON runs
            BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    db.close();
    useRules({});
    expect(route()).toBe("routed");
    useRules(SPLIT);
    expect(route()).toBe("env-claude");
    expect(activeRun().modelRouting).toBeUndefined();
  });
});
