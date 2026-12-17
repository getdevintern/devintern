/** Response parsers against older, newer and partly broken worker payloads. */

import { describe, expect, test } from "bun:test";

import { UNEXPECTED_RESPONSE } from "./parse";
import {
  parseAgentPrsResponse,
  parsePrDiffResponse,
  parsePrDiscussionResponse,
} from "./parsers/agent-prs";
import {
  parseNotificationListResponse,
  parseNotificationUnreadResponse,
} from "./parsers/notifications";
import { parseOverviewResponse } from "./parsers/overview";
import { parsePlansResponse, parsePlanView } from "./parsers/plans";
import { parseRunDetailResponse, parseRunsResponse } from "./parsers/runs";
import { parseStatsResponse } from "./parsers/stats";
import { parseTaskDetails, parseTaskOptionsResponse } from "./parsers/tasks";
import {
  parseAutomationsResponse,
  parseLogsResponse,
  parseQueuedWorkResponse,
  parseSourcesResponse,
  parseWorkerResponse,
} from "./parsers/worker";
import { parseWorkspaceResponse } from "./parsers/workspace";

const run = { id: 7, origin: "task", status: "succeeded", startedAt: 100 };

describe("runs", () => {
  test("keeps fields a newer worker added", () => {
    const body = { runs: [{ ...run, newField: { a: 1 } }], total: 1, cursor: "abc" };
    expect(parseRunsResponse(body)).toEqual(body as never);
  });

  test("keeps enum members a newer worker added", () => {
    const [row] = parseRunsResponse({ runs: [{ ...run, status: "paused" }], total: 1 }).runs;
    expect(row?.status as string).toBe("paused");
  });

  test("drops a bad optional field and keeps the row", () => {
    const [row] = parseRunsResponse({ runs: [{ ...run, prNumber: "12" }], total: 1 }).runs;
    expect(row).toEqual(run as never);
    expect(row && "prNumber" in row).toBe(false);
  });

  test("drops only the rows it cannot use", () => {
    const body = { runs: [null, "x", { status: "failed" }, run], total: 4 };
    expect(parseRunsResponse(body).runs.map((row) => row.id)).toEqual([7]);
  });

  test("fills missing required fields", () => {
    expect(parseRunsResponse({})).toEqual({ runs: [], total: 0 });
    expect(parseRunsResponse({ runs: [{ id: 1 }] }).runs).toEqual([
      { id: 1, origin: "manual", status: "abandoned", startedAt: 0 },
    ]);
  });

  test.each([[null], ["html"], [[]], [3]])("rejects a body that is not an object: %p", (body) => {
    expect(() => parseRunsResponse(body)).toThrow(UNEXPECTED_RESPONSE);
  });
});

describe("run detail", () => {
  test("parses a body from a worker without the later additions", () => {
    expect(parseRunDetailResponse({ run })).toEqual({
      run,
      stages: [],
      retry: { eligible: false, audit: [] },
      harnessLogs: [],
      artifacts: [],
    } as never);
  });

  test("needs the run itself", () => {
    expect(() => parseRunDetailResponse({ stages: [] })).toThrow(UNEXPECTED_RESPONSE);
  });

  test("one bad nested value does not take the page with it", () => {
    const detail = parseRunDetailResponse({
      run,
      stages: [{ id: 1, stage: "verify", status: "failed" }, { id: "bad" }],
      retry: { eligible: true, audit: [{ id: 2, resultRun: "nope" }, null] },
      newerAttempt: "nope",
      lineage: {
        parent: { runId: "bad" },
        spawned: [{ kind: "from_the_future" }, { kind: "tracker_issue", key: "ABC-1" }],
      },
    });
    expect(detail.stages.map((stage) => stage.id)).toEqual([1]);
    expect(detail.retry.audit.map((entry) => entry.id)).toEqual([2]);
    expect(detail.retry.audit[0]?.resultRun).toBeUndefined();
    expect(detail.newerAttempt).toBeUndefined();
    expect(detail.lineage).toEqual({
      parent: null,
      spawned: [{ kind: "tracker_issue", key: "ABC-1" }],
    });
  });
});

describe("overview", () => {
  test("fills absent sections", () => {
    const overview = parseOverviewResponse({ generatedAt: 1 });
    expect(overview.worker.status).toBe("unknown");
    expect(overview.capacity.runs).toEqual([]);
    expect(overview.capacity.maxConcurrency).toBeNull();
    expect(overview.harnesses.stateAvailable).toBe(true);
    expect(overview.trackers.sources).toEqual([]);
  });

  test("keeps good harness entries next to a bad one", () => {
    const overview = parseOverviewResponse({
      harnesses: { entries: [{ priority: 0 }, { name: "claude", state: "healthy", extra: 1 }] },
    });
    expect(overview.harnesses.entries.map((entry) => entry.name)).toEqual(["claude"]);
    expect(overview.harnesses.entries[0]).toHaveProperty("extra", 1);
  });
});

describe("stats", () => {
  test("keeps null stats", () => {
    expect(parseStatsResponse({ window: "7d", stats: null }).stats).toBeNull();
  });

  test("leaves fields absent from older workers absent", () => {
    const { stats } = parseStatsResponse({ window: "7d", stats: { totals: { runs: 3 } } });
    expect(stats?.totals).toEqual({ runs: 3, byStatus: {} } as never);
    expect(stats?.shipped).toBeUndefined();
    expect(stats?.activity).toBeUndefined();
    expect(stats?.mergedPrsPerWeek).toBeUndefined();
    expect(stats?.successRate).toBeNull();
  });

  test("keeps unknown origins and drops bad counts", () => {
    const { stats } = parseStatsResponse({
      stats: { byOrigin: { task: 2, future: 1, manual: "x" } },
    });
    expect(stats?.byOrigin).toEqual({ task: 2, future: 1 } as never);
  });
});

describe("worker endpoints", () => {
  test("worker without schedule, sources or caps", () => {
    const worker = parseWorkerResponse({ worker: { status: "running", pid: 4 } });
    expect(worker.worker).toEqual({ status: "running", pid: 4 });
    expect(worker.queue.injected).toEqual({ pending: 0, running: 0 });
    expect(worker.sources).toBeUndefined();
    expect(worker.dailyCap).toBeUndefined();
    expect("schedule" in worker).toBe(false);
    expect(parseWorkerResponse({ schedule: null }).schedule).toBeNull();
  });

  test("sources keep a null last success out of the way", () => {
    const { sources } = parseSourcesResponse({
      sources: [{ sourceId: "a", status: "ok", lastSuccessAt: null }],
    });
    expect(sources[0]?.lastSuccessAt).toBeUndefined();
  });

  test("automations drop a malformed last run, not the automation", () => {
    const { automations } = parseAutomationsResponse({
      automations: [{ id: "nightly", lastRun: { status: "failed" } }, {}],
    });
    expect(automations).toEqual([{ id: "nightly", enabled: false, prompt: "" }]);
  });

  test("queue rows and their dependency links are filtered independently", () => {
    const { items, cancelled } = parseQueuedWorkResponse({
      items: [
        { id: "ad-hoc:1", kind: "ad-hoc", dependencyLinks: [{ key: "a" }, 5] },
        { kind: "ad-hoc" },
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.dependencyLinks).toEqual([{ key: "a", status: "unknown" }]);
    expect(cancelled).toBeUndefined();
  });

  test("log entries keep a null timestamp", () => {
    const logs = parseLogsResponse({ entries: [{ index: 0, message: "hi" }, {}] });
    expect(logs.entries).toEqual([
      { index: 0, timestamp: null, level: "info", stream: "out", message: "hi" },
    ]);
  });
});

describe("workspace", () => {
  test("ok config with missing sections", () => {
    const workspace = parseWorkspaceResponse({
      status: "ok",
      config: { repos: [{ name: "web" }, { remote: "nameless" }] },
    });
    if (workspace.status !== "ok") throw new Error("expected ok");
    expect(workspace.config.repos).toEqual([{ name: "web", remote: "", envKeys: [] }]);
    expect(workspace.config.worker.schedule).toBeNull();
    expect(workspace.config.automations).toEqual([]);
  });

  test("missing and invalid variants", () => {
    expect(parseWorkspaceResponse({ status: "missing", error: "no file" }).status).toBe("missing");
    expect(parseWorkspaceResponse({ status: "invalid", problems: ["x", 1] })).toMatchObject({
      status: "invalid",
      problems: ["x"],
    });
  });

  test("rejects a body without a known status", () => {
    expect(() => parseWorkspaceResponse({})).toThrow(UNEXPECTED_RESPONSE);
  });

  test("an unknown status shows the worker's explanation", () => {
    expect(() => parseWorkspaceResponse({ status: "reloading", error: "reload running" })).toThrow(
      "reload running",
    );
    expect(() => parseWorkspaceResponse({ status: "locked", problems: ["a", "b"] })).toThrow(
      "a; b",
    );
  });
});

describe("notifications", () => {
  test("one bad notification or link does not empty the list", () => {
    const { notifications } = parseNotificationListResponse({
      notifications: [
        { kind: "escalated" },
        { id: 2, kind: "pr_opened", links: [{ label: "PR", runId: "x" }, {}], future: true },
      ],
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ id: 2, links: [{ label: "PR" }], future: true });
  });

  test("unread counts default to zero", () => {
    expect(parseNotificationUnreadResponse({ unread: 3 })).toEqual({ unread: 3, unreadHigh: 0 });
  });
});

describe("plans", () => {
  test("plan list drops only rows without an id", () => {
    const { plans } = parsePlansResponse({ plans: [{ id: "p1" }, { title: "no id" }] });
    expect(plans.map((plan) => plan.id)).toEqual(["p1"]);
  });

  test("plan view from a worker without a supervisor", () => {
    const plan = parsePlanView({
      id: "p1",
      tasks: [
        {
          localId: "a",
          decisions: [
            { kind: "future", eventId: 1 },
            { kind: "accepted", eventId: 2 },
          ],
          conformance: "bad",
        },
      ],
    });
    expect(plan.supervisor.state).toBe("inactive");
    expect(plan.supervisor.instructions).toEqual([]);
    expect(plan.tasks[0]?.decisions?.map((decision) => decision.kind)).toEqual(["accepted"]);
    expect(plan.tasks[0]?.conformance).toBeUndefined();
    expect(plan.report).toBeUndefined();
  });
});

describe("tasks", () => {
  test("task details with missing lists", () => {
    expect(parseTaskDetails({ taskKey: "local-a", extra: 1 })).toMatchObject({
      taskKey: "local-a",
      dependsOn: [],
      runs: [],
      extra: 1,
    });
  });

  test("task options keep usable harnesses", () => {
    const options = parseTaskOptionsResponse({ harnesses: [{ name: "claude" }, {}] });
    expect(options.harnesses.map((harness) => harness.name)).toEqual(["claude"]);
  });
});

describe("agent PRs", () => {
  test("list drops a malformed latest run, not the PR", () => {
    const { prs } = parseAgentPrsResponse({
      prs: [{ prUrl: "https://x/pull/1", latestRun: {} }, {}],
    });
    expect(prs).toHaveLength(1);
    expect(prs[0]?.latestRun).toBeUndefined();
  });

  test("diff variants", () => {
    expect(parsePrDiffResponse({ available: true, files: [{ path: "a.ts" }, {}] })).toMatchObject({
      available: true,
      files: [{ path: "a.ts", status: "modified", additions: null, deletions: null }],
      totalFiles: null,
    });
    expect(parsePrDiffResponse({ available: false, reason: "no token" })).toEqual({
      available: false,
      prUrl: "",
      reason: "no token",
    });
    expect(() => parsePrDiffResponse({})).toThrow(UNEXPECTED_RESPONSE);
  });

  test("discussion with a bad comment", () => {
    expect(
      parsePrDiscussionResponse({ available: true, comments: [{ id: "c1" }, { body: "?" }] }),
    ).toMatchObject({ description: null, comments: [{ id: "c1" }], errors: [] });
  });
});
