import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { LinearClient } from "@devintern/task-trackers";

import { adoptAgentCreatedChangeRequest } from "../src/lib/agent/adopt-change-request";
import { AgentSessionStore } from "../src/lib/state/agent-sessions";
import { beginRun } from "../src/lib/state/run-recorder";
import { finishTaskRun } from "../src/lib/state/task-run";
import { isDelegatedRun } from "../src/lib/task/agent-session-report";
import { moveToInProgress } from "../src/lib/task/in-progress-transition";
import { linkPullRequestToTask } from "../src/lib/task/link-pull-request";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { LinearTaskTrackerClient } from "../src/lib/trackers/linear/linear-task-tracker-client";

const PR_URL = "https://github.com/acme/app/pull/163";

interface GraphQLCall {
  operation: string;
  variables: Record<string, unknown>;
}

/** A Linear tracker over a fake GraphQL API holding one issue, `DAN-7`. */
function linear(options: { stateType?: string; refuse?: string[] } = {}) {
  const calls: GraphQLCall[] = [];
  const fetchImpl = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const operation = query.match(/(?:query|mutation)\s+(\w+)/)?.[1] ?? "";
    calls.push({ operation, variables });
    if (options.refuse?.includes(operation)) {
      return Response.json({ errors: [{ message: `${operation} refused` }] });
    }
    if (operation === "TeamStates") {
      const state = (id: string, type: string, position: number) => ({
        id,
        name: id,
        type,
        position,
      });
      const nodes = [
        state("Backlog", "backlog", 0),
        state("In Review", "started", 3),
        state("Doing", "started", 2),
        state("Done", "completed", 1),
      ];
      return Response.json({ data: { team: { states: { nodes } } } });
    }
    if (operation.startsWith("Attachment") || operation === "IssueUpdate") {
      const field = operation[0]!.toLowerCase() + operation.slice(1);
      return Response.json({ data: { [field]: { success: true } } });
    }
    const type = options.stateType ?? "backlog";
    const issue = {
      id: "issue-uuid",
      identifier: "DAN-7",
      team: { id: "team-uuid", key: "DAN" },
      state: { id: "current", name: type, type },
      labels: { nodes: [] },
      attachments: { nodes: [] },
    };
    return Response.json({ data: { issue, issues: { nodes: [issue] } } });
  };
  const tracker = new LinearTaskTrackerClient({ apiKey: "lin_api_test" });
  (tracker as unknown as { linearClient: LinearClient }).linearClient = new LinearClient({
    apiKey: "lin_api_test",
    fetchImpl: fetchImpl as typeof fetch,
  });
  const sent = (operation: string) => calls.filter((call) => call.operation === operation);
  return { tracker: tracker as TaskTrackerClient, sent };
}

describe("in-progress transition of a delegated issue", () => {
  const move = (tracker: TaskTrackerClient, configuredStatus?: string, delegated: boolean = true) =>
    moveToInProgress({
      tracker,
      taskKey: "DAN-7",
      configuredStatus,
      delegated: () => delegated,
    });

  test("moves a backlog issue to the first started state by position", async () => {
    const { tracker, sent } = linear();
    expect(await move(tracker)).toBe(true);
    expect(sent("IssueUpdate").map((call) => call.variables.input)).toEqual([{ stateId: "Doing" }]);
  });

  for (const stateType of ["started", "completed", "canceled"]) {
    test(`leaves a ${stateType} issue alone`, async () => {
      const { tracker, sent } = linear({ stateType });
      expect(await move(tracker)).toBe(false);
      expect(sent("IssueUpdate")).toEqual([]);
    });
  }

  test("a configured status wins", async () => {
    const { tracker, sent } = linear();
    expect(await move(tracker, "In Review")).toBe(true);
    expect(sent("IssueUpdate").map((call) => call.variables.input)).toEqual([
      { stateId: "In Review" },
    ]);
  });

  test("leaves an issue that was not delegated alone", async () => {
    const { tracker, sent } = linear();
    expect(await move(tracker, undefined, false)).toBe(false);
    expect(sent("IssueUpdate")).toEqual([]);
  });

  test("a refused transition does not fail the run", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { tracker } = linear({ refuse: ["IssueUpdate"] });
      expect(await move(tracker)).toBe(false);
      expect(warn.mock.calls.join("\n")).toContain("IssueUpdate refused");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("delegated run detection", () => {
  let dir: string;
  let dbPath: string;
  const env = { TASK_TRACKER: "linear" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "delegated-run-"));
    dbPath = join(dir, "queue.db");
  });

  afterEach(async () => {
    await finishTaskRun("abandoned", "test over");
    rmSync(dir, { recursive: true, force: true });
  });

  test("only an issue with a pending agent session is delegated", () => {
    beginRun({ origin: "task", taskKey: "DAN-7" });
    expect(isDelegatedRun({ env, dbPath })).toBe(false);

    const store = new AgentSessionStore(dbPath);
    store.open("session-1", "DAN-7", "");
    store.close();
    expect(isDelegatedRun({ env, dbPath })).toBe(true);
    expect(isDelegatedRun({ env: { TASK_TRACKER: "jira" }, dbPath })).toBe(false);
  });
});

describe("pull request attachment", () => {
  const link = (tracker: TaskTrackerClient, url = PR_URL, skipComments = false) =>
    linkPullRequestToTask({
      tracker,
      taskKey: "DAN-7",
      summary: "Add export",
      url,
      skipComments,
    });

  test("links a GitHub pull request with its URL and title", async () => {
    const { tracker, sent } = linear();
    await link(tracker);
    expect(sent("AttachmentLinkGitHubPR").map((call) => call.variables)).toEqual([
      { issueId: "issue-uuid", url: PR_URL, title: "PR #163: [DAN-7] Add export" },
    ]);
    expect(sent("AttachmentCreate")).toEqual([]);
  });

  test("falls back to a URL attachment when the GitHub link is refused", async () => {
    const { tracker, sent } = linear({ refuse: ["AttachmentLinkGitHubPR"] });
    await link(tracker);
    expect(sent("AttachmentCreate")).toHaveLength(1);
  });

  test("attaches a GitLab merge request as a URL", async () => {
    const url = "https://gitlab.com/acme/app/-/merge_requests/5";
    const { tracker, sent } = linear();
    await link(tracker, url);
    expect(sent("AttachmentLinkGitHubPR")).toEqual([]);
    expect(sent("AttachmentCreate").map((call) => call.variables.input)).toEqual([
      { issueId: "issue-uuid", url, title: "PR #5: [DAN-7] Add export" },
    ]);
  });

  test("a failed attachment is logged and swallowed", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { tracker } = linear({ refuse: ["AttachmentLinkGitHubPR", "AttachmentCreate"] });
      await link(tracker);
      expect(warn.mock.calls.join("\n")).toContain("AttachmentCreate refused");
    } finally {
      warn.mockRestore();
    }
  });

  test("--skip-comments writes nothing", async () => {
    const { tracker, sent } = linear();
    await link(tracker, PR_URL, true);
    expect(sent("AttachmentLinkGitHubPR")).toEqual([]);
  });

  test("a pull request adopted after a failure is attached when its branch names the issue", async () => {
    const { tracker, sent } = linear();
    const adopt = (branch: string) =>
      adoptAgentCreatedChangeRequest({
        taskKey: "DAN-7",
        branch,
        labels: [],
        manager: {
          findOpenChangeRequest: async () => ({
            provider: "github",
            instanceUrl: "https://github.com",
            projectPath: "acme/app",
            number: 163,
            webUrl: PR_URL,
          }),
          applyLabelsToChangeRequest: async () => {},
        },
        record: () => {},
        ticket: { tracker, taskKey: "DAN-7", summary: "Add export" },
      });

    await adopt("feature/unrelated");
    await adopt("feature/dan-70");
    await adopt("feature/jordan-7");
    expect(sent("AttachmentLinkGitHubPR")).toEqual([]);
    await adopt("feature/dan-7");
    expect(sent("AttachmentLinkGitHubPR")).toHaveLength(1);
    await adopt("feature/dan-7-attempt-2");
    expect(sent("AttachmentLinkGitHubPR")).toHaveLength(2);
  });
});
