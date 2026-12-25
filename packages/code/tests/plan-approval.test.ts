/** The rules of plan approval: who needs a plan, what counts as an answer, what is stored. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkerState } from "../src/lib/state/worker-state";
import { parseApproval, readPlanAnswer } from "../src/lib/task/plan-approval/answer";
import {
  hasPlanLabel,
  needsPlan,
  PLAN_APPROVAL_ENV,
  planApprovalModeFromEnv,
} from "../src/lib/task/plan-approval/mode";
import type { PlanApprovalMode } from "../src/lib/task/plan-approval/mode";
import { endedAtPlanApproval } from "../src/lib/task/plan-approval/outcome";
import { formatPlanPrompt, parsePlan } from "../src/lib/task/plan-approval/plan";
import { formatApprovedPlanSection } from "../src/lib/task/plan-approval/prompt-section";
import {
  clearPlanRecord,
  loadPlanRecord,
  parsePlanRecord,
  savePlanRecord,
} from "../src/lib/task/plan-approval/record";
import type { PlanRecord } from "../src/lib/task/plan-approval/record";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { resolvePlanApproval } from "../src/lib/workspace/config-teams-repos";
import { ACTIONED_SOURCE_ENV } from "../src/lib/workspace/env";
import { createFleetTaskExecutor } from "../src/lib/workspace/fleet-executor";
import type { FleetExecutorOptions } from "../src/lib/workspace/fleet-executor";
import { openWorkspaceState } from "../src/lib/workspace/state";
import type { Comment, FormattedTaskDetails } from "../src/types/task-tracker";

const POSTED = Date.parse("2026-05-01T10:00:00Z");

function comment(body: unknown, created = "2026-05-01T11:00:00Z", author = "ada"): Comment {
  return { id: created, author, body: body as string, created, updated: created };
}

describe("approval line", () => {
  test.each([
    "approve",
    "Approved",
    "LGTM",
    "lgtm!",
    "Go ahead.",
    "go  ahead 👍",
    "👍 approved",
    ":+1: approve",
    "**approve**",
    "`approve`",
    "@devintern approve",
    "@devintern-bot: approve",
    "@acme-helper[bot] lgtm",
    "@@DevIntern Bot approve",
    "[@devintern](https://example.com/devintern) approve",
    "\n\n  approve  ",
  ])("%j approves", (text) => {
    expect(parseApproval(text, [])).toEqual({});
  });

  test.each([
    "approve, but use Postgres",
    "I approve",
    "not approved",
    "do not approve",
    "approve?? no",
    "Approve it",
    "looks good",
    "yes",
    "👍",
    "> approve",
    "~~approve~~",
    "@ada approve",
    "",
    "Use Postgres\napprove",
  ])("%j is feedback", (text) => {
    expect(parseApproval(text, [])).toBeNull();
  });

  test("a configured bot name is a mention too", () => {
    expect(parseApproval("@shipit approve", ["@shipit"])).toEqual({});
    expect(parseApproval("@shipit approve", [])).toBeNull();
  });

  test("later lines become instructions", () => {
    expect(parseApproval("approve\n\nKeep the old flag.\nAdd a note.", [])).toEqual({
      instructions: "Keep the old flag.\nAdd a note.",
    });
  });
});

describe("reading the answer", () => {
  test("nothing newer than the plan is no answer", () => {
    expect(readPlanAnswer([], POSTED)).toEqual({ kind: "none" });
    const old = [comment("approve", "2026-05-01T09:00:00Z"), comment("approve", "not a date")];
    expect(readPlanAnswer(old, POSTED)).toEqual({ kind: "none" });
  });

  test("the newest comment decides, whatever the order", () => {
    const feedback = comment("Use Postgres", "2026-05-01T11:00:00Z");
    const approval = comment("approve", "2026-05-01T12:00:00Z", "bo");
    for (const comments of [
      [feedback, approval],
      [approval, feedback],
    ]) {
      expect(readPlanAnswer(comments, POSTED)).toEqual({ kind: "approved", by: "bo" });
    }
  });

  test("a comment after the approval turns it into feedback, with everything said since", () => {
    const approval = comment("approve", "2026-05-01T11:00:00Z");
    const second = comment("wait, use Postgres", "2026-05-01T12:00:00Z");
    expect(readPlanAnswer([second, approval], POSTED)).toEqual({
      kind: "feedback",
      comments: [approval, second],
    });
  });

  test("reads Jira's document format", () => {
    const adf = (text: string) => ({
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
    expect(readPlanAnswer([comment(adf("Approve"))], POSTED).kind).toBe("approved");
    expect(readPlanAnswer([comment(adf("approve, but later"))], POSTED).kind).toBe("feedback");
  });
});

describe("which tickets need a plan", () => {
  const large = { size: "large" as const };
  const small = { size: "small" as const };

  test.each<
    [PlanApprovalMode, string[], { size: "small" | "large" } | undefined, boolean, boolean]
  >([
    ["off", [], large, false, false],
    ["off", ["DevIntern-Plan"], undefined, false, true],
    ["off", [], large, true, false],
    ["large", [], large, false, true],
    ["large", [], small, false, false],
    ["large", [], undefined, false, false],
    ["large", ["devintern-plan"], small, false, true],
    ["large", [], small, true, true],
    ["always", [], undefined, false, true],
    ["always", [], small, false, true],
  ])("%s with labels %j, %j, planned=%s: %s", (mode, labels, prediction, planned, expected) => {
    expect(needsPlan({ mode, labels, prediction, planned })).toBe(expected);
  });

  test("the label ignores case and space, not other names", () => {
    expect(hasPlanLabel([" DEVINTERN-PLAN "])).toBe(true);
    expect(hasPlanLabel(["devintern", "devintern-planner"])).toBe(false);
  });

  test("a run without the variable is not covered", () => {
    expect(planApprovalModeFromEnv({})).toBeUndefined();
    expect(planApprovalModeFromEnv({ [PLAN_APPROVAL_ENV]: "sometimes" })).toBeUndefined();
    expect(planApprovalModeFromEnv({ [PLAN_APPROVAL_ENV]: "off" })).toBe("off");
  });
});

describe("plan_approval config", () => {
  const config = (defaults: string, repo = "") =>
    parseWorkspaceConfig(`
[defaults]
tracker = "jira"
task_query = "status = Todo"
${defaults}

[[repos]]
name = "backend"
remote = "git@example.com:acme/backend.git"
${repo}
`);
  const resolved = (defaults: string, repo?: string) => {
    const parsed = config(defaults, repo);
    return resolvePlanApproval(parsed.defaults, parsed.repos[0]!);
  };

  test("is off by default, and a repo replaces the default", () => {
    expect(resolved("")).toBe("off");
    expect(resolved('plan_approval = "always"')).toBe("always");
    expect(resolved('plan_approval = "always"', 'plan_approval = "off"')).toBe("off");
    expect(resolved("", 'plan_approval = "large"')).toBe("large");
  });

  test("names the key of an unknown value", () => {
    expect(() => config('plan_approval = "sometimes"')).toThrow(
      "[defaults].plan_approval must be one of: off, large, always.",
    );
    expect(() => config("", 'plan_approval = "sometimes"')).toThrow("plan_approval must be one of");
  });

  test("needs ticket comments", () => {
    const skip = 'worker_task_args = "--create-pr --skip-comments"';
    expect(() => config(`${skip}\nplan_approval = "large"`)).toThrow("[defaults].plan_approval");
    expect(() => config(skip, 'plan_approval = "always"')).toThrow('"backend".plan_approval');
    expect(() => config(`${skip}\nplan_approval = "off"`)).not.toThrow();
    expect(() => config(skip)).not.toThrow();
  });
});

const answer = {
  change: "",
  summary: "Add a CSV export.",
  approach: ["Add the endpoint", "Add the button"],
  files: [
    { path: "src/export.ts", isNew: true },
    { path: "src/app.ts", isNew: false },
  ],
  tests: "Unit tests for the endpoint",
  notIncluded: ["PDF export"],
  decisions: ["At most 10,000 rows, because the page times out", "UTF-8 only"],
};

describe("the agent's plan", () => {
  test("becomes the comment's sections", () => {
    expect(parsePlan(`Here it is:\n${JSON.stringify(answer)}`)).toBe(
      [
        "Add a CSV export.",
        "**Approach**\n\n1. Add the endpoint\n2. Add the button",
        "**Files likely to change:** `src/export.ts` (new), `src/app.ts`",
        "**Tests:** Unit tests for the endpoint",
        "**Not included:** PDF export",
        "**Decisions to check:**\n\n- At most 10,000 rows, because the page times out\n- UTF-8 only",
      ].join("\n\n"),
    );
  });

  test("leaves out empty sections and starts a revision with what changed", () => {
    const plan = parsePlan(
      JSON.stringify({ ...answer, change: "Uses Postgres.", decisions: [], notIncluded: [] }),
    );
    expect(plan).toStartWith("**Changed since the last plan:** Uses Postgres.");
    expect(plan).not.toContain("Decisions to check");
    expect(plan).not.toContain("Not included");
  });

  test.each([
    ["nothing", ""],
    ["prose", "I could not find the code."],
    ["no steps", JSON.stringify({ ...answer, approach: [] })],
    ["blank steps", JSON.stringify({ ...answer, approach: [" "] })],
    ["no summary", JSON.stringify({ ...answer, summary: "" })],
    ["a runaway plan", JSON.stringify({ ...answer, approach: ["x".repeat(20_000)] })],
  ])("%s is not a plan", (_name, output) => {
    expect(() => parsePlan(output)).toThrow();
  });
});

describe("prompts", () => {
  const taskDetails = {
    key: "PROJ-1",
    summary: "Export",
    issueType: "Story",
    status: "To Do",
    description: "Export the list",
    labels: [],
    components: [],
    fixVersions: [],
    comments: [],
    attachments: [],
    linkedResources: [],
    relatedIssues: [],
  } as unknown as FormattedTaskDetails;

  test("the first plan has no history and asks for decisions a reviewer could reject", () => {
    const prompt = formatPlanPrompt({ taskDetails });
    expect(prompt).toContain("Export the list");
    expect(prompt).toContain("choices the ticket leaves open that a reviewer could reject");
    expect(prompt).not.toContain("## Previous Plan");
  });

  test("a revision gets the plan before it and the feedback", () => {
    const prompt = formatPlanPrompt({
      taskDetails,
      previous: {
        plan: "Use SQLite",
        feedback: [comment("Use Postgres instead")],
        descriptionChanged: false,
      },
    });
    expect(prompt).toContain("Use SQLite");
    expect(prompt).toContain("**ada**: Use Postgres instead");
  });

  test("the approved plan and the approver's remarks are framed as ticket content", () => {
    const section = formatApprovedPlanSection({
      kind: "approved",
      afterPlan: true,
      plan: "1. Add the endpoint",
      approval: { by: "ada", at: 1, instructions: "Keep the old flag" },
    });
    expect(section).toContain("Deviations from the approved plan");
    expect(section).toContain("1. Add the endpoint");
    expect(section).toContain("Keep the old flag");
    expect(section.match(/BEGIN UNTRUSTED/g)).toHaveLength(2);
  });
});

describe("plan record", () => {
  const record: PlanRecord = {
    plan: "1. Do it",
    descriptionHash: "abc",
    postedAt: POSTED,
    feasibility: { size: "large", traits: ["ui"] },
  };
  const ENV_KEYS = ["WEBHOOK_QUEUE_DB", ACTIONED_SOURCE_ENV] as const;
  let dir: string;
  let saved: (string | undefined)[];

  beforeEach(() => {
    saved = ENV_KEYS.map((key) => process.env[key]);
    dir = mkdtempSync(join(tmpdir(), "plan-record-"));
    process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
    process.env[ACTIONED_SOURCE_ENV] = "jira:a";
  });

  afterEach(() => {
    for (const [index, key] of ENV_KEYS.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("is kept per source and removed on request", () => {
    savePlanRecord("PROJ-1", record);
    expect(loadPlanRecord("PROJ-1")).toEqual(record);
    process.env[ACTIONED_SOURCE_ENV] = "jira:b";
    expect(loadPlanRecord("PROJ-1")).toBeNull();
    process.env[ACTIONED_SOURCE_ENV] = "jira:a";
    clearPlanRecord("PROJ-1");
    expect(loadPlanRecord("PROJ-1")).toBeNull();
  });

  test("a stored value that is not a record counts as none", () => {
    const state = new WorkerState();
    state.setMeta("plan-approval:jira:a:PROJ-1", '{"plan":"x","approval":true}');
    state.close();
    expect(loadPlanRecord("PROJ-1")).toBeNull();
  });

  test.each([
    "",
    "null",
    "[]",
    JSON.stringify({ ...record, plan: "" }),
    JSON.stringify({ ...record, postedAt: "yesterday" }),
    JSON.stringify({ ...record, feasibility: { size: "huge" } }),
    JSON.stringify({ ...record, approval: { by: "ada" } }),
  ])("rejects %s", (raw) => {
    expect(parsePlanRecord(raw)).toBeNull();
  });
});

test("only a run that waits for an answer ended at plan approval", () => {
  const waiting = {
    status: "escalated",
    outcomeClass: "review_hold",
    failureStage: "plan_approval",
  };
  expect(endedAtPlanApproval(waiting)).toBe(true);
  expect(endedAtPlanApproval({ ...waiting, status: "failed" })).toBe(false);
  expect(endedAtPlanApproval({ ...waiting, failureStage: "verify" })).toBe(false);
});

describe("the worker's hand-over to a run", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "plan-approval-executor-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** The mode the task process of one run gets. */
  async function handedOver(options: Partial<FleetExecutorOptions>): Promise<string | undefined> {
    const state = openWorkspaceState(dir);
    let mode: string | undefined = "never ran";
    const execute = createFleetTaskExecutor(
      {
        config: parseWorkspaceConfig(`
[defaults]
tracker = "jira"
task_query = "status = Todo"
plan_approval = "always"

[[repos]]
name = "backend"
remote = "git@example.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@example.com:acme/web.git"
plan_approval = "large"
`),
        workspaceDir: dir,
        skips: state.skips,
        repoManager: {
          ensureBareClone: async () => "",
          fetch: async () => {},
          ensureBaseWorktree: async () => "",
          ensurePrJobWorktree: async () => "",
          createTaskWorktree: async (_repo: unknown, key: string) => join(dir, key),
          removeTaskWorktree: async () => {},
          sweepStaleWorktrees: async () => [],
        },
        runTask: async (_key, _args, opts) => {
          mode = opts.env[PLAN_APPROVAL_ENV];
          return true;
        },
      },
      { repo: "backend", ...options },
    );
    try {
      await execute("T-1", { key: "T-1", labels: [], components: [] });
    } finally {
      state.close();
    }
    return mode;
  }

  test("tracker tickets get the repo's mode", async () => {
    expect(await handedOver({})).toBe("always");
    expect(await handedOver({ repo: "web" })).toBe("large");
  });

  test.each(["local", "error_monitor"] as const)("%s runs get none", async (runOrigin) => {
    expect(await handedOver({ runOrigin })).toBeUndefined();
  });
});
