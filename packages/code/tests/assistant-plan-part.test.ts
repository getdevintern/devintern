import { describe, expect, test } from "bun:test";

import { createProposalPartMapper, planPartInput } from "../src/lib/assistant/proposal-parts";
import type { PlanView } from "../src/lib/plans/plan-view";

const TOOL = "mcp__devintern__propose_plan";

const PLAN: PlanView = {
  id: "plan_0123456789",
  title: "Retries",
  goal: "Retry checkout",
  contract: "Use RetryPolicy.",
  status: "draft",
  createdBy: "cli",
  createdAt: 1,
  updatedAt: 1,
  progress: { total: 2, done: 0, settled: 0 },
  paused: false,
  supervisor: {
    state: "idle",
    turns: 0,
    maxTurns: 40,
    personTurns: 0,
    maxTurnsPerTask: 5,
    addedTasks: 0,
    maxAddedTasks: 10,
    maxAutoRetries: 3,
    instructions: [],
  },
  questions: [],
  warnings: ['Task "a": the brief is short'],
  tasks: [
    { localId: "a", title: "First", repo: "backend", dependsOn: [], status: "not_enqueued" },
    {
      localId: "b",
      title: "Second",
      repo: "web",
      dependsOn: ["a"],
      dependencyMode: "merged",
      status: "not_enqueued",
    },
  ],
  events: [],
};

const call = { toolCallId: "t1", toolName: TOOL, input: {} };
const success = {
  content: [{ type: "text", text: JSON.stringify({ ok: true, planId: PLAN.id }) }],
};

describe("propose_plan part mapping", () => {
  const mapper = createProposalPartMapper(
    () => null,
    (id) => (id === PLAN.id ? PLAN : null),
  );

  test("holds the call back until its result", () => {
    expect(mapper.call(call)).toBeNull();
  });

  test("a stored plan becomes a typed tool-proposePlan part", () => {
    const mapped = mapper.result(call, success, false);
    expect(mapped).toMatchObject({ toolName: "proposePlan", dynamic: false });
    expect(mapped.input).toEqual(planPartInput(PLAN));
    expect(mapped.input).toMatchObject({
      planId: PLAN.id,
      warnings: PLAN.warnings,
      tasks: [
        { localId: "a", repo: "backend", dependsOn: [] },
        { localId: "b", repo: "web", dependsOn: ["a"], dependencyMode: "merged" },
      ],
    });
  });

  test("an error result, or an unknown plan, stays a generic tool part", () => {
    expect(mapper.result(call, "boom", true)).toMatchObject({ dynamic: true });
    const unknown = {
      content: [{ type: "text", text: JSON.stringify({ ok: true, planId: "plan_x" }) }],
    };
    expect(mapper.result(call, unknown, false)).toMatchObject({ dynamic: true });
  });
});
