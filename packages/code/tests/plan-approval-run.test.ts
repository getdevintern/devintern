/**
 * What a run does with a ticket's plan: the gate that reads the answer and the
 * step that posts a plan, against a fake GitHub API and a scripted agent.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getHarness } from "@devintern/agent-harness";

import { runContext } from "../src/lib/cli/context";
import { DashboardData } from "../src/lib/observability/dashboard-data";
import { handleRetryRun } from "../src/lib/observability/dashboard-run-retry";
import { taskRetryEnv } from "../src/lib/observability/task-retry-env";
import { queryRunStats } from "../src/lib/state/run-stats";
import { shouldSkipRetry } from "../src/lib/state/retry-gate";
import { getRetryState } from "../src/lib/state/retry-state";
import { beginRun, resetRunRecorder, RunStore } from "../src/lib/state/run-recorder";
import { finishTaskRun } from "../src/lib/state/task-run";
import { taskSteps, settleImplementationRun } from "../src/lib/task/pipeline";
import {
  endStoppedPlanRun,
  openPlanGate,
  unansweredPlanReason,
} from "../src/lib/task/plan-approval/gate";
import type { PlanGate } from "../src/lib/task/plan-approval/gate";
import { PLAN_APPROVAL_ENV } from "../src/lib/task/plan-approval/mode";
import type { PlanApprovalMode } from "../src/lib/task/plan-approval/mode";
import { PLAN_COMMENTS_OFF_REASON, PLAN_WAIT_REASON } from "../src/lib/task/plan-approval/outcome";
import { loadPlanRecord } from "../src/lib/task/plan-approval/record";
import { dropUnusedBranch } from "../src/lib/task/plan-approval/unused-branch";
import { runTaskSteps } from "../src/lib/task/step-runner";
import { GitHubTaskTrackerClient } from "../src/lib/trackers/github/github-task-tracker-client";
import { ACTIONED_SOURCE_ENV } from "../src/lib/workspace/env";

const KEY = "7";
const ENV_KEYS = [
  "WEBHOOK_QUEUE_DB",
  "TASK_TRACKER",
  ACTIONED_SOURCE_ENV,
  PLAN_APPROVAL_ENV,
] as const;

const realFetch = globalThis.fetch;
let dir: string;
let savedEnv: (string | undefined)[];
let savedContext: Pick<typeof runContext, "options" | "resolvedAgent" | "activeTaskContext">;
let github: {
  body: string;
  labels: string[];
  comments: { id: number; body: string; user: { login: string }; created_at: string }[];
  refuseComments: boolean;
  isPrivate: boolean;
  writers: string[];
};

async function respond(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? "GET";
  if (pathname === "/repos/acme/webapp") return Response.json({ private: github.isPrivate });
  if (pathname === "/user") return Response.json({ login: "devintern-bot", type: "Bot" });
  const permission = /\/collaborators\/([^/]+)\/permission$/.exec(pathname);
  if (permission) {
    const canWrite = github.writers.includes(permission[1]!);
    return Response.json({ permission: canWrite ? "write" : "read" });
  }
  if (pathname.endsWith("/issues/7/comments")) {
    if (method !== "POST") return Response.json(github.comments);
    if (github.refuseComments) return Response.json({ message: "nope" }, { status: 403 });
    say("devintern-bot", (JSON.parse(String(init?.body)) as { body: string }).body, 0);
    return Response.json(github.comments.at(-1));
  }
  if (pathname.endsWith("/issues/7")) {
    return Response.json({
      number: 7,
      title: "Export",
      body: github.body,
      state: "open",
      labels: github.labels.map((name) => ({ name })),
      user: { login: "ada" },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
}

let clock = 0;
/** The tracker's clock, which need not agree with the worker's. */
let trackerNow = () => Date.now();

/** Add a comment, after everything said so far. */
function say(login: string, body: string, delay = 60_000): void {
  clock = Math.max(clock + 1000, trackerNow()) + delay;
  const created_at = new Date(clock).toISOString();
  github.comments.push({ id: github.comments.length + 1, body, user: { login }, created_at });
}

const planComments = () => github.comments.filter((c) => c.body.startsWith("## Plan for approval"));

/** Script the agent's answers; each call appends its prompt to a file. */
function script(answers: { plan?: unknown; feasibility?: unknown }): void {
  writeFileSync(join(dir, "plan.json"), JSON.stringify(answers.plan ?? null));
  writeFileSync(join(dir, "feasibility.json"), JSON.stringify(answers.feasibility ?? null));
}

const lines = (file: string) =>
  existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trim().split("\n") : [];
const agentCalls = () => lines("calls");
const lastPrompt = () => readFileSync(join(dir, "prompt"), "utf8");

const plan = (step: string) => ({ summary: "Add an export.", approach: [step], tests: "Unit" });
const feasible = (size: string) => ({
  isImplementable: true,
  clarityScore: 9,
  summary: "Clear",
  issues: [],
  recommendations: [],
  size,
  sizeConfidence: "high",
  sizeReason: "Because",
  traits: [],
});

interface Result {
  gate: PlanGate;
  /** Why the run ended before the implementation; undefined when it goes on. */
  halted?: string;
}

/** One pickup of the ticket, up to where the implementation would start. */
async function pickup(mode: PlanApprovalMode | undefined): Promise<Result> {
  if (mode === undefined) delete process.env[PLAN_APPROVAL_ENV];
  else process.env[PLAN_APPROVAL_ENV] = mode;
  beginRun({ origin: "task", taskKey: KEY, tracker: "github", harness: "claude-code" });
  const tracker = new GitHubTaskTrackerClient("tok", "acme", "webapp");
  const task = await tracker.getTask(KEY);
  const comments = await tracker.getComments(KEY);
  const gate = openPlanGate({
    tracker,
    task,
    taskKey: KEY,
    comments,
    descriptionText: tracker.extractDescriptionText(task),
  });
  if (gate.kind === "stop") {
    await endStoppedPlanRun(KEY, gate.reason);
    return { gate, halted: gate.reason };
  }
  const steps = taskSteps.filter(({ name }) => name === "feasibility" || name === "plan-approval");
  const context = {
    task,
    taskKey: KEY,
    workflowKey: KEY,
    tracker,
    taskDetails: tracker.formatTaskDetails(task, comments, [], []),
    attachmentMap: new Map(),
    totalTasks: 1,
    skipClarityCheck: false,
    operatorReply: "",
    agentRequested: false,
    pickup: { kind: "fresh", reason: "test" },
    planGate: gate,
  } as unknown as Parameters<(typeof steps)[number]["run"]>[0];
  const result = await runTaskSteps(steps, context);
  const halted = result.kind === "halted" ? result.reason : undefined;
  if (halted) await finishTaskRun("escalated", halted);
  return { gate, ...(halted ? { halted } : {}) };
}

function latestRun() {
  const store = new RunStore();
  try {
    return store.listRuns({ taskKey: KEY })[0]!;
  } finally {
    store.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-approval-run-"));
  savedEnv = ENV_KEYS.map((key) => process.env[key]);
  savedContext = {
    options: runContext.options,
    resolvedAgent: runContext.resolvedAgent,
    activeTaskContext: runContext.activeTaskContext,
  };
  process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
  process.env.TASK_TRACKER = "github";
  process.env[ACTIONED_SOURCE_ENV] = "github:acme/webapp";
  resetRunRecorder();
  clock = 0;
  trackerNow = () => Date.now();
  github = {
    body: "Export the list",
    labels: [],
    comments: [],
    refuseComments: false,
    isPrivate: true,
    writers: ["ada"],
  };
  globalThis.fetch = respond as typeof fetch;

  const agent = join(dir, "agent.sh");
  // The prompt arrives as an argument or on stdin, depending on the harness.
  writeFileSync(
    agent,
    `#!/bin/sh
{ printf '%s\\n' "$@"; [ -t 0 ] || cat; } > "${dir}/prompt"
if grep -q "# Plan for Approval" "${dir}/prompt"; then kind=plan; else kind=feasibility; fi
echo $kind >> "${dir}/calls"
cat "${dir}/$kind.json"
`,
  );
  chmodSync(agent, 0o755);
  runContext.options = { skipComments: false } as typeof runContext.options;
  runContext.resolvedAgent = { harness: getHarness("claude-code")!, path: agent };
  script({ plan: plan("Use SQLite"), feasibility: feasible("small") });
});

afterEach(() => {
  resetRunRecorder();
  globalThis.fetch = realFetch;
  Object.assign(runContext, savedContext);
  for (const [index, key] of ENV_KEYS.entries()) {
    if (savedEnv[index] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[index];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("the first plan", () => {
  test("always: posts one plan and ends the run as waiting", async () => {
    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
    expect(planComments()).toHaveLength(1);
    expect(planComments()[0]!.body).toEndWith(
      "Reply `approve` to start. Any other reply is feedback, and DevIntern posts a revised plan.",
    );
    expect(agentCalls()).toEqual(["feasibility", "plan"]);
    expect(latestRun()).toMatchObject({
      status: "escalated",
      outcomeReason: PLAN_WAIT_REASON,
      outcomeClass: "review_hold",
      failureStage: "plan_approval",
    });
  });

  test("off, or a run the feature does not cover, posts nothing", async () => {
    expect((await pickup("off")).halted).toBeUndefined();
    github.labels = ["devintern-plan"];
    expect((await pickup(undefined)).halted).toBeUndefined();
    expect(planComments()).toEqual([]);
    expect(agentCalls()).toEqual(["feasibility", "feasibility"]);
  });

  test("the label asks for a plan with the setting off", async () => {
    github.labels = ["DevIntern-Plan"];
    expect((await pickup("off")).halted).toBe(PLAN_WAIT_REASON);
    expect(planComments()).toHaveLength(1);
  });

  test("large: only for a task predicted large", async () => {
    expect((await pickup("large")).halted).toBeUndefined();
    script({ plan: plan("Use SQLite"), feasibility: feasible("large") });
    expect((await pickup("large")).halted).toBe(PLAN_WAIT_REASON);
    expect(planComments()).toHaveLength(1);
  });

  test("with ticket comments off, a labeled ticket ends with the reason", async () => {
    github.labels = ["devintern-plan"];
    runContext.options = { skipComments: true } as typeof runContext.options;
    expect((await pickup("off")).halted).toBe(PLAN_COMMENTS_OFF_REASON);
    expect(latestRun().status).toBe("escalated");
    expect(agentCalls()).toEqual([]);
  });
});

describe("while nobody answered", () => {
  test("a forced retry neither implements, posts, nor starts an agent", async () => {
    await pickup("always");
    // `--force` skips the retry gate, so only the plan's own record can stop it.
    for (let retry = 0; retry < 2; retry += 1) {
      expect(await pickup("always")).toMatchObject({
        gate: { kind: "stop" },
        halted: PLAN_WAIT_REASON,
      });
    }
    expect(planComments()).toHaveLength(1);
    expect(agentCalls()).toEqual(["feasibility", "plan"]);
    expect(latestRun()).toMatchObject({ status: "escalated", failureStage: "plan_approval" });
  });

  test("a retry spawned by the standalone dashboard does not implement it", async () => {
    // The worker files the plan under a team; the plain CLI would not find it there.
    process.env[ACTIONED_SOURCE_ENV] = "github:platform";
    await pickup("always");
    writeFileSync(
      join(dir, "workspace.toml"),
      `[[teams]]
name = "platform"
tracker = "github"
task_query = "is:open"

[[repos]]
name = "webapp"
remote = "git@github.com:acme/webapp.git"
plan_approval = "always"
`,
    );
    const dbPath = process.env.WEBHOOK_QUEUE_DB!;
    const store = new RunStore();
    const run = store.createRun({
      origin: "task",
      taskKey: KEY,
      tracker: "github",
      team: "platform",
      repo: "webapp",
    });
    store.finishRun(run, "escalated", PLAN_WAIT_REASON);
    store.close();

    const out = join(dir, "child.json");
    const cli = join(dir, "fake-devintern.ts");
    writeFileSync(
      cli,
      `const out = ${JSON.stringify(out)};
await Bun.write(out + ".tmp", JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
require("fs").renameSync(out + ".tmp", out);`,
    );
    const savedScript = process.argv[1]!;
    process.argv[1] = cli;
    delete process.env[ACTIONED_SOURCE_ENV];
    delete process.env[PLAN_APPROVAL_ENV];
    const data = new DashboardData({ dbPath, workingDir: dir, workspaceDir: dir });
    try {
      expect((await handleRetryRun(data, String(run))).status).toBe(202);
      for (let tries = 0; !existsSync(out) && tries < 400; tries += 1) await Bun.sleep(25);
    } finally {
      process.argv[1] = savedScript;
      data.close();
    }
    const child = JSON.parse(readFileSync(out, "utf8")) as {
      argv: string[];
      env: Record<string, string>;
    };
    expect(child.argv).toEqual([KEY, "--force"]);
    expect(child.env).toMatchObject({
      WEBHOOK_QUEUE_DB: dbPath,
      DEVINTERN_WORKSPACE_TEAM: "platform",
      DEVINTERN_WORKSPACE_REPO: "webapp",
    });

    // Go on as that process: same variables, same ticket.
    process.env[ACTIONED_SOURCE_ENV] = child.env[ACTIONED_SOURCE_ENV];
    const mode = child.env[PLAN_APPROVAL_ENV] as PlanApprovalMode | undefined;
    expect(await pickup(mode)).toMatchObject({ gate: { kind: "stop" }, halted: PLAN_WAIT_REASON });
    expect(loadPlanRecord(KEY)).not.toBeNull();
    expect(planComments()).toHaveLength(1);
  });

  test("the retry gate skips polls until a person comments", async () => {
    await pickup("always");
    const tracker = new GitHubTaskTrackerClient("tok", "acme", "webapp");
    const gate = async () =>
      shouldSkipRetry({
        taskKey: KEY,
        state: getRetryState(KEY),
        description: github.body,
        comments: await tracker.getComments(KEY),
        tracker,
      });
    expect((await gate()).skip).toBe(true);
    expect(unansweredPlanReason(KEY)).toBe(PLAN_WAIT_REASON);
    say("ada", "approve");
    expect((await gate()).skip).toBe(false);
  });

  test("turning the setting off releases the ticket", async () => {
    await pickup("always");
    expect(await pickup("off")).toMatchObject({ gate: { kind: "open", afterPlan: true } });
    expect(planComments()).toHaveLength(1);
    expect(loadPlanRecord(KEY)).toBeNull();
  });

  test("stays out of the success and escalation rates", async () => {
    await pickup("always");
    await pickup("always");
    const db = new Database(process.env.WEBHOOK_QUEUE_DB!);
    try {
      const stats = queryRunStats(db, null, "UTC");
      expect(stats.rateBasis).toEqual({ terminal: 0, succeeded: 0, escalated: 0 });
      expect(stats.totals.byStatus.escalated).toBe(2);
    } finally {
      db.close();
    }
  });
});

describe("the environment of a spawned dashboard retry", () => {
  const run = { origin: "task", tracker: "github", repo: "webapp" } as const;

  test("adds nothing without a workspace", () => {
    expect(taskRetryEnv(run, dir, "queue.db")).toEqual({});
  });

  test("follows workspace.toml, and refuses an invalid one", () => {
    const write = (mode: string) =>
      writeFileSync(
        join(dir, "workspace.toml"),
        `[defaults]
tracker = "github"
task_query = "is:open"
plan_approval = "${mode}"

[[repos]]
name = "webapp"
remote = "git@github.com:acme/webapp.git"
`,
      );
    write("large");
    expect(taskRetryEnv(run, dir, "queue.db")).toMatchObject({
      [PLAN_APPROVAL_ENV]: "large",
      [ACTIONED_SOURCE_ENV]: "github",
    });
    expect(taskRetryEnv({ ...run, origin: "error_monitor" }, dir, "queue.db")).toEqual({});
    write("off");
    expect(taskRetryEnv(run, dir, "queue.db")[PLAN_APPROVAL_ENV]).toBe("off");
    write("sometimes");
    expect(() => taskRetryEnv(run, dir, "queue.db")).toThrow("plan_approval");
  });
});

describe("the answer", () => {
  test("approve goes on to implement, without a second feasibility check", async () => {
    await pickup("always");
    say("ada", "Approve\n\nKeep the old button.");
    const { gate, halted } = await pickup("always");
    expect(halted).toBeUndefined();
    expect(gate).toMatchObject({
      kind: "approved",
      afterPlan: true,
      approval: { by: "ada", instructions: "Keep the old button." },
    });
    expect(gate.kind === "approved" && gate.plan).toContain("Use SQLite");
    expect(getRetryState(KEY)).toBeNull();
    expect(agentCalls()).toEqual(["feasibility", "plan"]);
  });

  test("an approval holds for a retry, even after more comments", async () => {
    await pickup("always");
    say("ada", "approve");
    await pickup("always");
    say("ada", "How is it going?");
    expect(await pickup("always")).toMatchObject({ gate: { kind: "approved", afterPlan: false } });
    expect(planComments()).toHaveLength(1);
  });

  test("feedback leads to a second plan, and approve then takes that one", async () => {
    await pickup("always");
    say("ada", "approve, but use Postgres");
    script({ plan: { ...plan("Use Postgres"), change: "Postgres replaces SQLite." } });
    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
    expect(lastPrompt()).toContain("approve, but use Postgres");
    expect(lastPrompt()).toContain("Use SQLite");
    expect(planComments()).toHaveLength(2);
    expect(planComments()[1]!.body).toContain("Postgres replaces SQLite.");
    expect(agentCalls()).toEqual(["feasibility", "plan", "plan"]);

    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
    say("ada", "lgtm");
    const { gate } = await pickup("always");
    expect(gate.kind === "approved" && gate.plan).toContain("Use Postgres");
  });

  test("a reply that quotes the plan is feedback", async () => {
    await pickup("always");
    const quote = planComments()[0]!.body.replace(/^/gm, "> ");
    say("ada", `${quote}\n\nUse Postgres instead`);
    script({ plan: plan("Use Postgres") });
    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
    expect(planComments()).toHaveLength(2);
    expect(lastPrompt()).toContain("Use Postgres instead");
  });

  test("a worker clock that runs ahead does not hide a quick approval", async () => {
    const realNow = Date.now;
    const hourAhead = () => realNow() + 3_600_000;
    trackerNow = realNow;
    Date.now = hourAhead;
    try {
      await pickup("always");
      say("ada", "approve", 0);
      const tracker = new GitHubTaskTrackerClient("tok", "acme", "webapp");
      const decision = await shouldSkipRetry({
        taskKey: KEY,
        state: getRetryState(KEY),
        description: github.body,
        comments: await tracker.getComments(KEY),
        tracker,
      });
      expect(decision.skip).toBe(false);
      expect((await pickup("always")).gate.kind).toBe("approved");
    } finally {
      Date.now = realNow;
    }
  });

  test("an edited description voids the approval", async () => {
    await pickup("always");
    await Bun.sleep(5);
    say("ada", "approve");
    github.comments.at(-1)!.created_at = new Date().toISOString();
    await Bun.sleep(5);
    github.body = "Export the list as PDF";
    script({ plan: plan("Use a PDF library"), feasibility: feasible("small") });
    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
    expect(planComments()).toHaveLength(2);
    expect(lastPrompt()).toContain("The task description changed");
    // The approval above is older than the new plan.
    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
  });

  test("on a public repository only people with write access approve", async () => {
    github.isPrivate = false;
    await pickup("always");
    say("stranger", "approve");
    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
    expect(planComments()).toHaveLength(1);
    say("ada", "approve");
    expect((await pickup("always")).gate).toMatchObject({
      kind: "approved",
      approval: { by: "ada" },
    });
  });
});

describe("a plan that cannot be used", () => {
  test("a refused comment fails the run and leaves the ticket unplanned", async () => {
    github.refuseComments = true;
    await expect(pickup("always")).rejects.toThrow("the plan could not be posted");
    expect(loadPlanRecord(KEY)).toBeNull();
    expect(getRetryState(KEY)).toBeNull();
    github.refuseComments = false;
    expect((await pickup("always")).halted).toBe(PLAN_WAIT_REASON);
  });

  test("an answer without a plan is a failed agent step", async () => {
    script({ plan: { summary: "?" }, feasibility: feasible("small") });
    await expect(pickup("always")).rejects.toThrow("no usable plan");
    expect(planComments()).toEqual([]);
    expect(loadPlanRecord(KEY)).toBeNull();
    await finishTaskRun("failed", "x");
    expect(latestRun()).toMatchObject({ outcomeClass: "agent", failureStage: "plan_approval" });
  });
});

describe("the branch of a plan run", () => {
  function repository() {
    const git = (...args: string[]) => {
      const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
      const result = Bun.spawnSync(["git", ...identity, ...args], { cwd: dir });
      return result.stdout.toString().trim();
    };
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-b", "feature/7");
    return git;
  }

  test("is deleted when it has no commits", async () => {
    const git = repository();
    expect(await dropUnusedBranch(dir)).toBe(true);
    expect(git("branch", "--list", "feature/7")).toBe("");
  });

  test("is kept when it has any", async () => {
    const git = repository();
    git("commit", "--allow-empty", "-m", "work");
    expect(await dropUnusedBranch(dir)).toBe(false);
    expect(git("branch", "--show-current")).toBe("feature/7");
  });
});

describe("settlement", () => {
  async function settle(outcome: { status: "done" } | { status: "blocked"; reason: string }) {
    await pickup("always");
    say("ada", "approve");
    await pickup("always");
    const tracker = new GitHubTaskTrackerClient("tok", "acme", "webapp");
    await settleImplementationRun({
      tracker,
      task: await tracker.getTask(KEY),
      workflowKey: KEY,
      taskDir: dir,
      incomplete: false,
      outcome: outcome.status === "done" ? undefined : (outcome as never),
    });
  }

  test("a delivered ticket forgets its plan", async () => {
    await settle({ status: "done" });
    expect(loadPlanRecord(KEY)).toBeNull();
  });

  test("a blocked run keeps the approval for its retry", async () => {
    await settle({ status: "blocked", reason: "no access" });
    expect(loadPlanRecord(KEY)?.approval).toMatchObject({ by: "ada" });
  });
});
