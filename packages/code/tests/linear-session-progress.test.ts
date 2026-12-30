import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getHarness } from "@devintern/agent-harness";
import { saveLinearOAuthCredential } from "@devintern/task-trackers";

import type { ClarityAssessment } from "../src/lib/agent/clarity";
import { publishImplementation } from "../src/lib/agent/run-harness-finalize";
import type { DeliveryState } from "../src/lib/agent/run-harness-finalize";
import { runContext } from "../src/lib/cli/context";
import { AgentSessionStore } from "../src/lib/state/agent-sessions";
import { beginRun, recordRunPr } from "../src/lib/state/run-recorder";
import { finishTaskRun } from "../src/lib/state/task-run";
import {
  reportAgentSessionOpeningPullRequest,
  reportAgentSessionRunStarted,
  reportAgentSessionStarted,
} from "../src/lib/task/agent-session-report";
import { taskSteps } from "../src/lib/task/pipeline";

const PR_URL = "https://github.com/acme/app/pull/12";
const ENV_KEYS = ["TASK_TRACKER", "DEVINTERN_WORKSPACE_DIR", "DEVINTERN_WORKSPACE_REPO"] as const;

interface Activity {
  content: { type: string; action?: string; parameter?: string; result?: string; body?: string };
  ephemeral?: boolean;
}

let dir: string;
let savedEnv: Array<string | undefined>;
let savedContext: Pick<typeof runContext, "options" | "resolvedAgent">;
let activities: Activity[];
let plans: string[][];
let comments: ClarityAssessment[];
let refuse: "plan" | "thought" | "elicitation" | undefined;
let spies: Array<{ mockRestore(): void }>;

/** Records what reaches Linear's GraphQL API. */
async function fakeLinear(_url: unknown, init?: RequestInit): Promise<Response> {
  const { variables } = JSON.parse(String(init?.body)) as {
    variables: { input: Activity & { plan?: Array<{ status: string }> } };
  };
  const { input } = variables;
  const refused = () => Response.json({ errors: [{ message: "refused" }] });
  if (input.plan) {
    if (refuse === "plan") return refused();
    plans.push(input.plan.map((step) => step.status));
    return Response.json({ data: { agentSessionUpdate: { success: true } } });
  }
  if (refuse === input.content?.type) return refused();
  activities.push(input);
  return Response.json({ data: { agentActivityCreate: { success: true } } });
}

const posted = () =>
  activities.map(({ content }) => [content.type, content.action ?? "", content.result ?? ""]);

function openSession(): void {
  const store = new AgentSessionStore();
  store.open("session-1", "DAN-7", "");
  store.close();
}

function sessionStatus(): string | undefined {
  const store = new AgentSessionStore();
  try {
    return store.get("session-1")?.status;
  } finally {
    store.close();
  }
}

/** Run the pipeline's feasibility step against an agent that answers `assessment`. */
async function assess(assessment: Partial<ClarityAssessment>): Promise<void> {
  const answer = {
    isImplementable: true,
    clarityScore: 9,
    summary: "Clear enough.",
    issues: [],
    recommendations: [],
    assumptions: ["CSV only"],
    outOfScope: ["PDF export"],
    ...assessment,
  };
  const agent = join(dir, "agent.sh");
  writeFileSync(agent, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(answer)}\nEOF\n`);
  chmodSync(agent, 0o755);
  runContext.options = { skipComments: false } as typeof runContext.options;
  runContext.resolvedAgent = { harness: getHarness("claude-code")!, path: agent };
  const step = taskSteps.find((candidate) => candidate.name === "feasibility")!;
  await step.run({
    taskDetails: {
      key: "DAN-7",
      summary: "Add export",
      comments: [],
      attachments: [],
      linkedResources: [],
      relatedIssues: [],
      labels: [],
      components: [],
    },
    workflowKey: "DAN-7",
    tracker: {
      postClarityComment: async (_key: string, value: ClarityAssessment) => {
        comments.push(value);
      },
    },
    attachmentMap: new Map(),
    totalTasks: 1,
    skipClarityCheck: false,
  } as unknown as Parameters<typeof step.run>[0]);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "session-progress-"));
  savedEnv = ENV_KEYS.map((key) => process.env[key]);
  process.env.TASK_TRACKER = "linear";
  process.env.DEVINTERN_WORKSPACE_DIR = dir;
  process.env.DEVINTERN_WORKSPACE_REPO = "web-app";
  savedContext = { options: runContext.options, resolvedAgent: runContext.resolvedAgent };
  activities = [];
  plans = [];
  comments = [];
  refuse = undefined;
  await saveLinearOAuthCredential(
    {
      version: 1,
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: Date.now() + 24 * 60 * 60_000,
      organizationId: "org",
      organizationName: "Acme",
      appUserId: "app-user",
      scopes: ["read", "write"],
      clientId: "client",
    },
    { workspaceDir: dir },
  );
  spies = [
    spyOn(globalThis, "fetch").mockImplementation(fakeLinear as typeof fetch),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
  beginRun({ origin: "task", taskKey: "DAN-7" });
});

afterEach(async () => {
  await finishTaskRun("abandoned", "test over");
  const store = new AgentSessionStore();
  store.settle("session-1");
  store.close();
  for (const spy of spies) spy.mockRestore();
  ENV_KEYS.forEach((key, index) => {
    if (savedEnv[index] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[index];
  });
  Object.assign(runContext, savedContext);
  // The store file is shared by the tests of this process.
  const cleanup = new AgentSessionStore();
  (cleanup as unknown as { db: { run(sql: string): void } }).db.run("DELETE FROM agent_sessions");
  cleanup.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("plan and progress of a delegated run", () => {
  beforeEach(openSession);

  test("advances the plan and posts one action per phase", async () => {
    await reportAgentSessionRunStarted();
    await reportAgentSessionStarted();
    await reportAgentSessionOpeningPullRequest();
    recordRunPr({ url: PR_URL });
    await finishTaskRun("succeeded");

    expect(plans).toEqual([
      ["inProgress", "pending", "pending"],
      ["completed", "inProgress", "pending"],
      ["completed", "completed", "inProgress"],
      ["completed", "completed", "completed"],
    ]);
    expect(activities.map(({ content }) => content)).toEqual([
      { type: "action", action: "Implementing", parameter: "web-app" },
      { type: "action", action: "Opening pull request", parameter: "web-app" },
      { type: "response", body: `Done. Pull request: ${PR_URL}` },
    ]);
  });

  test("a failure cancels the current step and leaves the rest pending", async () => {
    await reportAgentSessionRunStarted();
    await reportAgentSessionStarted();
    await finishTaskRun("failed", "agent crashed");

    expect(plans.at(-1)).toEqual(["completed", "canceled", "pending"]);
    expect(activities.at(-1)?.content.type).toBe("error");
  });

  test("a success without a pull request cancels that step", async () => {
    await reportAgentSessionStarted();
    await finishTaskRun("succeeded");
    expect(plans.at(-1)).toEqual(["completed", "completed", "canceled"]);
  });

  test("a pull request opened by a run that fell short completes the plan", async () => {
    await reportAgentSessionOpeningPullRequest();
    recordRunPr({ url: PR_URL });
    await finishTaskRun("escalated", "goal not met");
    expect(plans.at(-1)).toEqual(["completed", "completed", "completed"]);
  });

  test("publishing announces the pull request phase before pushing", async () => {
    await publishImplementation({
      context: {
        enableGit: true,
        createPr: true,
        prTargetBranch: "no-such-base",
        taskKey: "DAN-7",
        taskSummary: "Add export",
        task: {},
      },
      helpers: { validatePrePushHook: async () => ({ success: false }) },
    } as unknown as DeliveryState);

    expect(posted()).toEqual([["action", "Opening pull request", ""]]);
    expect(plans).toEqual([["completed", "completed", "inProgress"]]);
  });

  test("a refused plan is logged and the run carries on", async () => {
    refuse = "plan";
    await reportAgentSessionStarted();
    await finishTaskRun("succeeded");
    expect(activities.map(({ content }) => content.type)).toEqual(["action", "response"]);
  });
});

describe("feasibility assessment", () => {
  test("goes to the session of a delegated issue, not to a comment", async () => {
    openSession();
    await assess({});

    expect(comments).toEqual([]);
    expect(posted()).toEqual([
      ["action", "Checking", ""],
      ["action", "Checking", "Ready (clarity 9/10)"],
      ["thought", "", ""],
    ]);
    expect(activities.map((activity) => activity.ephemeral ?? false)).toEqual([true, false, false]);
    expect(activities[2]?.content.body).toContain("**Feasibility: ready** (clarity 9/10)");
    expect(activities[2]?.content.body).toContain("- CSV only");
    expect(activities[2]?.content.body).toContain("- PDF export");
    expect(sessionStatus()).toBe("pending");
  });

  test("stays a comment for a run without a session", async () => {
    await assess({});
    expect(comments).toHaveLength(1);
    expect(activities).toEqual([]);
  });

  test("an issue that is not ready and has no session is commented once", async () => {
    spies.push(spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit));
    await assess({ isImplementable: false, clarityScore: 2 });
    expect(comments).toHaveLength(1);
  });

  test("falls back to a comment when Linear refuses the thought", async () => {
    openSession();
    refuse = "thought";
    await assess({});
    expect(comments).toHaveLength(1);
  });

  test("comments the missing details when Linear refuses the elicitation", async () => {
    openSession();
    refuse = "elicitation";
    spies.push(spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit));

    await assess({
      isImplementable: false,
      clarityScore: 2,
      recommendations: ["Name the columns"],
    });

    expect(comments).toHaveLength(1);
    expect(comments[0]?.recommendations).toEqual(["Name the columns"]);
    expect(sessionStatus()).toBe("settled");
  });

  test("an issue that is not ready ends with an elicitation", async () => {
    openSession();
    await reportAgentSessionRunStarted();
    const exit = spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
    spies.push(exit);

    await assess({
      isImplementable: false,
      clarityScore: 2,
      issues: [{ category: "Scope", description: "Which data?", severity: "critical" }],
      recommendations: ["Name the columns"],
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(comments).toEqual([]);
    expect(activities.map(({ content }) => content.type)).toEqual([
      "action",
      "action",
      "thought",
      "elicitation",
    ]);
    expect(activities.at(-1)?.content.body).toContain("- Scope: Which data?");
    expect(activities.at(-1)?.content.body).toContain("- Name the columns");
    expect(plans.at(-1)).toEqual(["canceled", "pending", "pending"]);
    expect(sessionStatus()).toBe("settled");
  });
});
