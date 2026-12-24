import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getHarness } from "@devintern/agent-harness";

import { parseClarityResponse } from "../src/lib/agent/clarity";
import {
  parseTaskPrediction,
  renderTraitDefinitions,
  TASK_TRAITS,
} from "../src/lib/agent/task-prediction";
import { runContext } from "../src/lib/cli/context";
import { beginRun, getActiveRunContext, RunStore } from "../src/lib/state/run-recorder";
import { finishTaskRun } from "../src/lib/state/task-run";
import { TaskFormatter } from "../src/lib/task/formatter";
import { taskSteps } from "../src/lib/task/pipeline";
import { JiraFormatter } from "../src/lib/trackers/jira/jira-formatter";
import { formatClarityAssessmentMarkdown } from "../src/lib/trackers/shared/markdown-comment-formatter";
import type { FormattedTaskDetails } from "../src/types/task-tracker";

const VERDICT = {
  isImplementable: true,
  clarityScore: 8,
  issues: [],
  recommendations: [],
  assumptions: [],
  outOfScope: [],
  summary: "Clear enough.",
};
const PREDICTION = {
  size: "large",
  sizeConfidence: "low",
  sizeReason: "Every tracker client changes.",
  traits: ["ux", "security"],
};
const TASK = {
  key: "TEST-1",
  summary: "Add export",
  comments: [],
  attachments: [],
  linkedResources: [],
  relatedIssues: [],
  labels: [],
  components: [],
} as unknown as FormattedTaskDetails;

const parse = (fields: object) => parseClarityResponse(JSON.stringify({ ...VERDICT, ...fields }));

describe("parseClarityResponse prediction", () => {
  test("keeps valid values next to an unchanged verdict", () => {
    expect(parse(PREDICTION)).toEqual({ ...VERDICT, ...PREDICTION } as never);
  });

  test("an answer without the fields has no prediction", () => {
    expect(Object.keys(parse({})).sort()).toEqual(Object.keys(VERDICT).sort());
  });

  test.each([
    ["size", { ...PREDICTION, size: "huge" }, { traits: PREDICTION.traits }],
    ["a missing size", { ...PREDICTION, size: undefined }, { traits: PREDICTION.traits }],
    [
      "confidence",
      { ...PREDICTION, sizeConfidence: 0.7 },
      { size: "large", sizeReason: PREDICTION.sizeReason, traits: PREDICTION.traits },
    ],
    [
      "reason",
      { ...PREDICTION, sizeReason: " " },
      { size: "large", sizeConfidence: "low", traits: PREDICTION.traits },
    ],
    [
      "traits",
      { ...PREDICTION, traits: "ux" },
      { size: "large", sizeConfidence: "low", sizeReason: PREDICTION.sizeReason },
    ],
    ["every value", { size: 3, sizeConfidence: null, sizeReason: {}, traits: null }, {}],
  ])("drops invalid values without failing the check: %s", (_name, fields, expected) => {
    const assessment = parse(fields);
    expect(assessment).toEqual({ ...VERDICT, ...expected } as never);
    expect(JSON.parse(JSON.stringify(assessment))).toEqual({ ...VERDICT, ...expected });
  });

  test("drops unknown and repeated traits and keeps the others", () => {
    expect(parse({ traits: ["ux", "backend", 7, "docs", "ux"] }).traits).toEqual(["ux", "docs"]);
    expect(parse({ traits: [] }).traits).toEqual([]);
  });

  test("a value that is not an object has no prediction", () => {
    expect(parseTaskPrediction(null)).toEqual({});
    expect(parseTaskPrediction("large")).toEqual({});
  });
});

describe("trait definitions", () => {
  test("the bundled prompt asks for the fields and lists every trait", () => {
    const prompt = TaskFormatter.formatClarityAssessment(TASK, undefined, undefined, undefined, {
      useAmbientOverrides: false,
    });
    for (const field of ["size", "sizeConfidence", "sizeReason", "traits"]) {
      expect(prompt).toContain(`"${field}"`);
    }
    for (const { id, description } of TASK_TRAITS) {
      expect(prompt).toContain(`- "${id}": ${description}`);
    }
  });

  test("an added trait reaches the prompt text and the parser", () => {
    const traits = [...TASK_TRAITS, { id: "data", description: "data migrations" }];
    expect(renderTraitDefinitions(traits)).toContain('- "data": data migrations');
    expect(parseTaskPrediction({ traits: ["data"] }, traits).traits).toEqual(["data"]);
  });
});

test("tracker comments leave the prediction out", () => {
  const assessment = parse(PREDICTION);
  for (const comment of [
    formatClarityAssessmentMarkdown(assessment),
    JSON.stringify(JiraFormatter.createClarityAssessmentADF(assessment)),
  ]) {
    expect(comment).toContain("Clear enough.");
    expect(comment).not.toContain(PREDICTION.sizeReason);
    expect(comment).not.toContain("security");
  }
});

describe("feasibility step", () => {
  let dir: string;
  let savedPromptsDir: string | undefined;
  let savedContext: Pick<typeof runContext, "options" | "resolvedAgent">;
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "task-prediction-"));
    savedPromptsDir = process.env.DEVINTERN_PROMPTS_DIR;
    savedContext = { options: runContext.options, resolvedAgent: runContext.resolvedAgent };
    spies = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "warn").mockImplementation(() => {}),
    ];
    beginRun({ origin: "task", taskKey: "TEST-1", harness: "claude-code" });
  });

  afterEach(async () => {
    await finishTaskRun("abandoned", "test over");
    for (const spy of spies) spy.mockRestore();
    if (savedPromptsDir === undefined) delete process.env.DEVINTERN_PROMPTS_DIR;
    else process.env.DEVINTERN_PROMPTS_DIR = savedPromptsDir;
    Object.assign(runContext, savedContext);
    rmSync(dir, { recursive: true, force: true });
  });

  /** Run the step against an agent that prints `answer` and logs each call's arguments. */
  async function check(answer: object, skipClarityCheck = false) {
    // Read up front: a rejected task finishes its run.
    const { id } = getActiveRunContext()!;
    const agent = join(dir, "agent.sh");
    const calls = join(dir, "calls");
    writeFileSync(
      agent,
      `#!/bin/sh\nprintf '%s\\n' "$@" >> '${calls}'\necho CALL-END >> '${calls}'\ncat <<'EOF'\n${JSON.stringify(answer)}\nEOF\n`,
    );
    chmodSync(agent, 0o755);
    const options = { skipComments: true } as typeof runContext.options;
    const resolvedAgent = { harness: getHarness("claude-code")!, path: agent };
    Object.assign(runContext, { options: { ...options }, resolvedAgent });
    const step = taskSteps.find((candidate) => candidate.name === "feasibility")!;
    await step.run({
      taskDetails: TASK,
      workflowKey: "TEST-1",
      tracker: {},
      attachmentMap: new Map(),
      totalTasks: 1,
      skipClarityCheck,
    } as unknown as Parameters<typeof step.run>[0]);

    // The step leaves the options and the agent the implementation will use alone.
    expect(runContext.options).toEqual(options);
    expect(runContext.resolvedAgent).toBe(resolvedAgent);
    const store = new RunStore();
    try {
      const log = existsSync(calls) ? readFileSync(calls, "utf8") : "";
      return { run: store.getRun(id)!, stages: store.listStages(id), log };
    } finally {
      store.close();
    }
  }

  const agentCalls = (log: string) => log.split("CALL-END\n").length - 1;

  test("stores the prediction in the stage detail with one agent call", async () => {
    const { run, stages, log } = await check({ ...VERDICT, ...PREDICTION });
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({ stage: "feasibility", status: "succeeded" });
    expect(JSON.parse(stages[0]!.detail!)).toEqual({ ...VERDICT, ...PREDICTION });
    expect(run.harness).toBe("claude-code");
    expect(agentCalls(log)).toBe(1);
  });

  test("invalid values neither fail nor repeat the check", async () => {
    const { stages, log } = await check({ ...VERDICT, size: "XL", traits: { ux: true } });
    expect(stages.map((stage) => stage.status)).toEqual(["succeeded"]);
    expect(JSON.parse(stages[0]!.detail!)).toEqual(VERDICT);
    expect(agentCalls(log)).toBe(1);
  });

  test.each([
    [true, "succeeded", "large"],
    [false, "failed", "small"],
  ] as const)("the verdict (%p) decides the outcome, not the size", async (ok, status, size) => {
    const exit = spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
    spies.push(exit);
    const { stages } = await check({ ...VERDICT, isImplementable: ok, size });
    expect(stages.find((stage) => stage.stage === "feasibility")?.status).toBe(status);
    expect(exit).toHaveBeenCalledTimes(ok ? 0 : 1);
  });

  test("a prompt override without the new fields keeps working", async () => {
    const prompts = join(dir, "prompts");
    mkdirSync(prompts);
    writeFileSync(
      join(prompts, "clarity.md"),
      [
        "---",
        "name: clarity",
        "description: old override",
        "placeholders:",
        "  - key",
        "requiredSections:",
        '  - "## Old"',
        "---",
        "## Old",
        "Assess {{key}} and answer with isImplementable.",
      ].join("\n"),
    );
    process.env.DEVINTERN_PROMPTS_DIR = prompts;
    const { stages, log } = await check(VERDICT);
    expect(log).toContain("## Old");
    expect(log).not.toContain("sizeConfidence");
    expect(stages[0]?.status).toBe("succeeded");
    expect(JSON.parse(stages[0]!.detail!)).toEqual(VERDICT);
  });

  test("a skipped check records no prediction", async () => {
    const { stages, log } = await check({ ...VERDICT, ...PREDICTION }, true);
    expect(stages).toEqual([]);
    expect(agentCalls(log)).toBe(0);
  });
});
