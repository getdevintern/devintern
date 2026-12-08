import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { saveLinearOAuthCredential } from "@devintern/task-trackers";
import type { LinearAgentActivityContent, LinearAgentPrompt } from "@devintern/task-trackers";

import type { TaskPollOutcome } from "../src/lib/acquirers/task-polling";
import { adoptAgentCreatedChangeRequest } from "../src/lib/agent/adopt-change-request";
import { RelayAcquirer } from "../src/lib/relay/acquirer";
import type { RelayEnvelope } from "../src/lib/relay/acquirer";
import { createDelegationHandlers } from "../src/lib/relay/delegation-handlers";
import type { DelegationHandlerOptions } from "../src/lib/relay/delegation-types";
import { dashboardFeedbackReply } from "../src/lib/review/dashboard-feedback";
import type { DashboardFeedbackTrigger } from "../src/lib/review/mention-trigger";
import { AgentSessionStore } from "../src/lib/state/agent-sessions";
import { beginRun, recordRunPr } from "../src/lib/state/run-recorder";
import type { RunRecord } from "../src/lib/state/run-recorder";
import { finishTaskRun } from "../src/lib/state/task-run";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import {
  reportAgentSessionPullRequest,
  reportAgentSessionStarted,
  shortReason,
} from "../src/lib/task/agent-session-report";
import { createAgentSessionApi } from "../src/lib/trackers/linear/agent-session";
import type { AgentSessionApi } from "../src/lib/trackers/linear/agent-session";

const PR_URL = "https://github.com/acme/webapp/pull/7";
const MR_URL = "https://gitlab.com/acme/webapp/-/merge_requests/3";

function envelope(overrides: Partial<RelayEnvelope> = {}): RelayEnvelope {
  return {
    seq: 1,
    source: "linear",
    eventType: "task.delegated",
    ref: { task: "ENG-42", agentSession: "session-1" },
    deliveryId: crypto.randomUUID(),
    ts: new Date().toISOString(),
    ...overrides,
  };
}

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "linear-delegation-"));
  dbPath = join(dir, "queue.db");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("delegation handlers", () => {
  let store: AgentSessionStore;
  let events: string[];
  let activities: LinearAgentActivityContent[];
  let triggers: DashboardFeedbackTrigger[];
  let mrReplies: Array<{ url: string; trigger: DashboardFeedbackTrigger }>;
  let prompts: LinearAgentPrompt[];
  let runs: Array<Partial<RunRecord>>;
  let delegated: boolean;

  beforeEach(() => {
    store = new AgentSessionStore(dbPath);
    events = [];
    activities = [];
    triggers = [];
    mrReplies = [];
    prompts = [];
    runs = [];
    delegated = true;
  });

  afterEach(() => store.close());

  const api: AgentSessionApi = {
    post: async (_sessionId, content) => {
      events.push(content.type);
      activities.push(content);
    },
    setPlan: async (_sessionId, plan) => {
      events.push(`plan:${plan.map((step) => step.status).join()}`);
    },
    setExternalUrls: async () => {},
    prompts: async () => prompts,
    isDelegated: async () => delegated,
  };

  function handlers(
    options: {
      oauth?: boolean;
      sessionApi?: AgentSessionApi;
      result?: TaskPollOutcome | (() => TaskPollOutcome);
      actioned?: boolean;
      unrouted?: boolean;
      addressResult?: TaskPollOutcome;
      deferral?: "claimed" | "no_agent";
      childReason?: () => string;
      ticketLocked?: () => boolean;
      agentsExhausted?: () => boolean;
    } = {},
  ) {
    const deps: DelegationHandlerOptions = {
      store,
      sources: () => [
        {
          team: "",
          api: () => (options.oauth === false ? null : (options.sessionApi ?? api)),
          getTask: async (key) => ({ key, labels: [] }),
          ticketLocked: options.ticketLocked,
          agentsExhausted: options.agentsExhausted,
          execute: async (key, routable, { onUnrouted, onDeferred }) => {
            events.push(`execute:${key}:${routable.labels.length} labels`);
            if (options.unrouted) onUnrouted("unrouted");
            if (options.deferral) onDeferred(options.deferral);
            if (options.childReason) store.note("session-1", options.childReason());
            const result = options.result ?? true;
            return typeof result === "function" ? result() : result;
          },
          isTaskActionedUnchanged: async () => options.actioned ?? false,
        },
      ],
      taskRuns: () => runs as RunRecord[],
      isAgentPrOpen: (slug, number) => slug === "acme/webapp" && number === 7,
      addressPr: async (_slug, _number, trigger) => {
        triggers.push(trigger);
        return options.addressResult ?? true;
      },
      isAgentMrOpen: (url) => url === MR_URL,
      addressMr: async (url, trigger) => {
        mrReplies.push({ url, trigger });
        return options.addressResult ?? true;
      },
      workerLabel: "build-box",
    };
    return createDelegationHandlers(deps);
  }

  const deliver = async (target: ReturnType<typeof handlers>, value = envelope()) => {
    await target.acknowledgeDelegation(value);
    await target.delegateTask(value);
  };

  test("posts the thought before running an issue that has no ready label", async () => {
    await deliver(handlers());

    expect(events.slice(0, 2)).toEqual(["thought", "execute:ENG-42:0 labels"]);
    expect(activities[0]).toEqual({
      type: "thought",
      body: "Picked up by DevIntern on build-box; starting shortly.",
    });
  });

  test("a redelivery neither repeats the thought nor runs a settled session", async () => {
    const target = handlers();
    await deliver(target);
    const count = events.length;
    await deliver(target);
    expect(events).toHaveLength(count);
  });

  test("an API-key setup ignores delegation", async () => {
    await deliver(handlers({ oauth: false }));
    expect(events).toEqual([]);
    expect(store.listPending()).toEqual([]);
  });

  test("a blocked delegation stays pending, says so once, and is retried", async () => {
    let result: TaskPollOutcome = "waiting";
    const target = handlers({ result: () => result });
    await deliver(target);
    await target.drain();
    expect(activities.filter((a) => a.type === "thought")).toHaveLength(2);
    expect(store.listPending()).toHaveLength(1);

    result = true;
    await target.drain();
    expect(activities.at(-1)?.type).toBe("response");
    expect(store.listPending()).toEqual([]);
  });

  /** Thoughts after the first, "picked up" one. */
  const waits = () => activities.flatMap((a) => (a.type === "thought" ? [a.body] : [])).slice(1);

  test.each([
    ["another run holds the ticket", { deferral: "claimed" as const }, /^Another run holds/],
    ["no agent is free", { deferral: "no_agent" as const }, /^No agent slot is free/],
    ["the cause is unknown", {}, /^DevIntern could not start a run yet/],
  ])("posts one thought per deferred retry when %s", async (_name, options, body) => {
    const target = handlers({ ...options, result: "deferred" });
    await deliver(target);
    expect(waits()).toHaveLength(1);
    await target.drain();
    expect(waits()).toEqual([expect.stringMatching(body), expect.stringMatching(body)]);
  });

  test("a deferred run's own reason is the only thought of that retry", async () => {
    let run = 0;
    const body = "Paused: agent could not start. DevIntern will retry.";
    const target = handlers({ result: "deferred", childReason: () => `held:${++run}\n${body}` });
    await deliver(target);
    await target.drain();
    expect(waits()).toEqual([body, body]);
  });

  test.each(["ticketLocked", "agentsExhausted"] as const)(
    "does not retry while %s still holds",
    async (gate) => {
      let blocked = false;
      const target = handlers({
        result: () => {
          blocked = true;
          return "deferred";
        },
        [gate]: () => blocked,
      });
      await deliver(target);
      await target.drain();
      expect(events.filter((event) => event.startsWith("execute"))).toHaveLength(1);
      expect(waits()).toHaveLength(1);
      blocked = false;
      await target.drain();
      expect(waits()).toHaveLength(2);
    },
  );

  const received = "Received by DevIntern on build-box; checking this issue.";
  const pickedUp = "Picked up by DevIntern on build-box; starting shortly.";

  test("a failed delegate check still posts a first activity, then goes on", async () => {
    const check = api.isDelegated;
    api.isDelegated = async () => {
      throw new Error("linear returned 503");
    };
    const target = handlers();
    try {
      await target.acknowledgeDelegation(envelope());
      expect(activities).toEqual([{ type: "thought", body: received }]);
    } finally {
      api.isDelegated = check;
    }
    await target.delegateTask(envelope());
    expect(activities[1]).toEqual({ type: "thought", body: pickedUp });
    expect(events[2]).toBe("execute:ENG-42:0 labels");
  });

  test.each([
    ["a hung check", undefined, 5_000, received],
    ["a slow check that answers", 4_000, 4_000, pickedUp],
  ])(
    "the first activity takes at most 8s with %s and a hung post",
    async (_name, checkMs, postedAt, body) => {
      await saveLinearOAuthCredential(
        {
          version: 1,
          accessToken: "access",
          refreshToken: "refresh",
          expiresAt: Date.now() + 12 * 3_600_000,
          organizationId: "org",
          organizationName: "Acme",
          appUserId: "app",
          scopes: ["read", "write"],
          clientId: "client",
        },
        { workspaceDir: dir },
      );
      jest.useFakeTimers();
      try {
        const posts: Array<{ at: number; body?: string }> = [];
        const start = Date.now();
        const sessionApi = createAgentSessionApi(
          { DEVINTERN_WORKSPACE_DIR: dir },
          {
            createClient: () => ({
              createAgentActivity: (_sessionId, content) => {
                posts.push({
                  at: Date.now() - start,
                  body: "body" in content ? content.body : undefined,
                });
                return new Promise<void>(() => {});
              },
              setAgentSessionExternalUrls: async () => {},
              setAgentSessionPlan: async () => {},
              getAgentSessionPrompts: async () => [],
              isIssueDelegatedToViewer: () =>
                new Promise<boolean>((resolve) => {
                  if (checkMs !== undefined) setTimeout(() => resolve(true), checkMs);
                }),
            }),
          },
        )!;
        let done = false;
        const acknowledged = handlers({ sessionApi })
          .acknowledgeDelegation(envelope())
          .then(() => {
            done = true;
          });
        const advance = async (ms: number) => {
          jest.advanceTimersByTime(ms);
          for (let turn = 0; turn < 20; turn++) await Promise.resolve();
        };

        await advance(postedAt);
        expect(posts).toEqual([{ at: postedAt, body }]);
        await advance(7_999 - postedAt);
        expect(done).toBe(false);
        await advance(1);
        expect(done).toBe(true);
        await acknowledged;
      } finally {
        jest.useRealTimers();
      }
    },
  );

  test.each([
    ["a failed run that reported nothing", { result: false as const }, "error"],
    ["a retry-gate skip", { result: "skipped" as const }, "error"],
    ["an unrouted issue", { unrouted: true }, "error"],
    ["an issue that already has a PR", { actioned: true }, "response"],
  ])("answers the session for %s", async (_name, options, type) => {
    await deliver(handlers(options));
    expect(activities.at(-1)?.type).toBe(type as "error");
    expect(store.listPending()).toEqual([]);
  });

  const reply = (overrides: Partial<LinearAgentPrompt> = {}): LinearAgentPrompt => ({
    id: "activity-1",
    body: "Rename the flag",
    createdAt: new Date().toISOString(),
    author: "Sam",
    ...overrides,
  });
  const prompted = () => envelope({ eventType: "task.prompted" });

  test("a reply goes to the issue's open pull request once", async () => {
    runs = [{ status: "succeeded", prUrl: PR_URL }];
    prompts = [reply()];
    const target = handlers();
    await target.promptTask(prompted());
    await target.promptTask(prompted());

    expect(triggers).toEqual([
      {
        kind: "dashboard",
        proposalId: "linear-activity-1",
        body: "Rename the flag",
        actor: "linear:Sam",
      },
    ]);
    expect(events).toEqual(["thought", "response"]);
  });

  test("a reply during a run waits and is applied afterwards", async () => {
    runs = [{ status: "in_progress" }];
    prompts = [reply()];
    const target = handlers();
    await target.promptTask(prompted());
    expect(triggers).toEqual([]);

    runs = [{ status: "succeeded", prUrl: PR_URL }];
    await target.drain();
    expect(triggers).toHaveLength(1);
  });

  test("a reply with no run or pull request asks what to do", async () => {
    prompts = [reply()];
    await handlers().promptTask(prompted());
    expect(events).toEqual(["elicitation"]);
    expect(triggers).toEqual([]);
  });

  test("a reply finds the open pull request behind newer runs without one", async () => {
    runs = [
      { status: "in_progress", origin: "estimate" },
      { status: "failed", origin: "task" },
      { status: "succeeded", origin: "task", prUrl: PR_URL },
    ];
    prompts = [reply()];
    await handlers().promptTask(prompted());
    expect(triggers).toHaveLength(1);
  });

  test("a reply goes to the issue's open GitLab merge request once", async () => {
    runs = [{ status: "succeeded", prUrl: MR_URL }];
    prompts = [reply()];
    const target = handlers();
    await target.promptTask(prompted());
    await target.promptTask(prompted());

    expect(mrReplies).toEqual([
      {
        url: MR_URL,
        trigger: {
          kind: "dashboard",
          proposalId: "linear-activity-1",
          body: "Rename the flag",
          actor: "linear:Sam",
        },
      },
    ]);
    expect(triggers).toEqual([]);
    expect(activities).toEqual([
      { type: "thought", body: `Applying your reply to ${MR_URL}` },
      { type: "response", body: `Handled your reply on ${MR_URL}` },
    ]);
  });

  test("a failed merge request reply is reported", async () => {
    runs = [{ status: "succeeded", prUrl: MR_URL }];
    prompts = [reply()];
    await handlers({ addressResult: false }).promptTask(prompted());

    expect(activities.at(-1)).toEqual({
      type: "error",
      body: `DevIntern could not apply your reply to ${MR_URL}`,
    });
    expect(store.listQueuedPrompts()).toEqual([]);
  });

  test.each(["deferred", "interrupted"] as const)(
    "a %s merge request reply stays queued and is retried",
    async (outcome) => {
      runs = [{ status: "succeeded", prUrl: MR_URL }];
      prompts = [reply()];
      await handlers({ addressResult: outcome }).promptTask(prompted());
      expect(events).toEqual(["thought"]);
      expect(store.listQueuedPrompts()).toHaveLength(1);

      await handlers().drain();
      expect(events).toEqual(["thought", "response"]);
      expect(store.listQueuedPrompts()).toEqual([]);
    },
  );

  test("a stop request drops a queued merge request reply", async () => {
    runs = [{ status: "succeeded", prUrl: MR_URL }];
    prompts = [reply()];
    const target = handlers({ addressResult: "deferred" });
    await target.promptTask(prompted());
    prompts = [reply({ id: "activity-2", signal: "stop", body: "Stop" })];
    await target.promptTask(prompted());
    await target.drain();

    expect(mrReplies).toHaveLength(1);
    expect(store.listQueuedPrompts()).toEqual([]);
  });

  test("a reply on a closed merge request asks what to do", async () => {
    runs = [{ status: "succeeded", prUrl: "https://gitlab.com/acme/webapp/-/merge_requests/2" }];
    prompts = [reply()];
    await handlers().promptTask(prompted());

    expect(events).toEqual(["elicitation"]);
    expect(JSON.stringify(activities)).not.toContain("only");
    expect(mrReplies).toEqual([]);
  });

  test("a mention on an issue that is not delegated starts nothing", async () => {
    delegated = false;
    await deliver(handlers());
    expect(events).toEqual(["elicitation"]);
    expect(store.listPending()).toEqual([]);
  });

  test("a newer session closes the one it replaces, once", async () => {
    const posts: string[] = [];
    const record = api.post;
    api.post = async (sessionId, content) => {
      posts.push(`${sessionId}:${content.type}`);
    };
    try {
      const target = handlers({ result: "interrupted" });
      await deliver(target);
      const newer = envelope({ ref: { task: "ENG-42", agentSession: "session-2" } });
      await target.acknowledgeDelegation(newer);
      await target.acknowledgeDelegation(newer);

      expect(posts).toEqual(["session-1:thought", "session-2:thought", "session-1:response"]);
      expect(store.listPending().map((session) => session.sessionId)).toEqual(["session-2"]);
    } finally {
      api.post = record;
    }
  });

  test("a stop request drops the pending delegation", async () => {
    const target = handlers({ result: "waiting" });
    await deliver(target);
    prompts = [reply({ signal: "stop", body: "Stop" })];
    await target.promptTask(prompted());

    expect(store.listPending()).toEqual([]);
    expect(activities.at(-1)?.type).toBe("response");
    expect(triggers).toEqual([]);
  });

  test("a stop request cancels the plan step under way", async () => {
    const target = handlers({ result: "waiting" });
    await deliver(target);
    store.setPlan("session-1", [
      { content: "Implement", status: "inProgress" },
      { content: "Open pull request", status: "pending" },
    ]);
    prompts = [reply({ signal: "stop", body: "Stop" })];
    await target.promptTask(prompted());

    expect(events.slice(-2)).toEqual(["plan:canceled,pending", "response"]);
  });

  test("keeps the guidance the envelope carries with its session", async () => {
    await handlers().acknowledgeDelegation(envelope({ guidance: [{ body: "Use the api repo." }] }));

    expect(store.get("session-1")?.context).toEqual({ guidance: "Use the api repo." });
  });

  test("a Linear reply is not quoted on the pull request", () => {
    const body = dashboardFeedbackReply(
      { kind: "dashboard", proposalId: "linear-1", body: "secret plan", actor: "linear:Sam" },
      "addressed",
    );
    expect(body).toContain("from a Linear agent session by `Sam (Linear)`.");
    expect(body).not.toContain("secret plan");
  });
});

describe("relay delegation dispatch", () => {
  test("acknowledges ahead of an earlier run of the same task", async () => {
    const workerState = new WorkerState(dbPath);
    const queue = new WebhookQueue({ dbPath });
    const calls: string[] = [];
    const finishChanged = Promise.withResolvers<void>();
    const delegated = Promise.withResolvers<void>();
    let served = false;
    const acquirer = new RelayAcquirer({
      relayUrl: "http://relay.test",
      relayToken: "drt_test",
      workerState,
      queue,
      isAgentPr: () => false,
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        if (served) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        served = true;
        const events = [envelope({ seq: 1, eventType: "task.changed" }), envelope({ seq: 2 })];
        return Response.json({ events, cursor: 2 });
      }) as typeof fetch,
      handlers: {
        addressPr: async () => true,
        handlePrComment: async () => true,
        evaluateTask: async () => {
          calls.push("changed");
          await finishChanged.promise;
        },
        acknowledgeDelegation: async () => {
          calls.push("acknowledged");
        },
        delegateTask: async () => {
          calls.push("delegated");
          delegated.resolve();
        },
      },
    });
    acquirer.start();
    await Bun.sleep(20);
    expect(calls).toHaveLength(2);
    expect(calls).toContain("acknowledged");
    finishChanged.resolve();
    await delegated.promise;
    expect(calls.at(-1)).toBe("delegated");
    await acquirer.stop();
    workerState.close();
    queue.close();
  });
});

describe("run activities", () => {
  test("local paths never reach Linear", () => {
    expect(
      shortReason("git: cannot lock '/home/sam/.devintern/worktrees/a/.git' for origin/main"),
    ).toBe("git: cannot lock '<path>' for origin/main");
    expect(shortReason("spawn ~/bin/agent failed at file:///tmp/x see https://a.dev/b/c")).toBe(
      "spawn <path> failed at <path> see https://a.dev/b/c",
    );
    expect(shortReason(String.raw`cannot open C:\Users\sam\repo`)).toBe("cannot open <path>");
  });

  const originalFetch = globalThis.fetch;
  const keys = ["TASK_TRACKER", "DEVINTERN_WORKSPACE_DIR", "WEBHOOK_QUEUE_DB"] as const;
  let saved: Record<string, string | undefined>;
  let posted: Array<{ type: string; body?: string; action?: string }>;
  let failPosts: boolean;
  let failUpdates: boolean;
  let updates: unknown[];
  let store: AgentSessionStore;

  beforeEach(async () => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.TASK_TRACKER = "linear";
    process.env.DEVINTERN_WORKSPACE_DIR = dir;
    await saveLinearOAuthCredential(
      {
        version: 1,
        accessToken: "access",
        refreshToken: "refresh",
        expiresAt: Date.now() + 12 * 3_600_000,
        organizationId: "org",
        organizationName: "Acme",
        appUserId: "app",
        scopes: ["read", "write"],
        clientId: "client",
      },
      { workspaceDir: dir },
    );
    posted = [];
    failPosts = false;
    failUpdates = false;
    updates = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      if (failPosts) throw new Error("linear is down");
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes("agentSessionUpdate")) {
        if (failUpdates) return Response.json({ errors: [{ message: "rejected" }] });
        // Plan updates are covered in linear-session-progress.test.ts.
        if (variables.input.externalUrls) updates.push(variables);
        return Response.json({ data: { agentSessionUpdate: { success: true } } });
      }
      posted.push(variables.input.content);
      return Response.json({ data: { agentActivityCreate: { success: true } } });
    }) as typeof fetch;
    // The recorder keeps its first store, so share the preload's queue DB.
    store = new AgentSessionStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    store.close();
  });

  async function runTask(status: "succeeded" | "failed", prUrl?: string): Promise<string> {
    const sessionId = crypto.randomUUID();
    const taskKey = `ENG-${sessionId.slice(0, 8)}`;
    store.open(sessionId, taskKey, "");
    beginRun({ origin: "task", taskKey });
    await reportAgentSessionStarted();
    if (prUrl) {
      recordRunPr({ url: prUrl });
      await reportAgentSessionPullRequest(prUrl, "Pull request");
    }
    await finishTaskRun(status, status === "failed" ? "tests failed\nstack" : undefined);
    return sessionId;
  }

  test("success posts an action, then the pull request link", async () => {
    const sessionId = await runTask("succeeded", PR_URL);
    expect(posted.map((content) => content.type)).toEqual(["action", "response"]);
    expect(posted[1]?.body).toContain(PR_URL);
    expect(store.get(sessionId)?.status).toBe("settled");
  });

  test("the pull request becomes the session's external URL", async () => {
    const sessionId = await runTask("succeeded", PR_URL);
    expect(updates).toEqual([
      { id: sessionId, input: { externalUrls: [{ label: "Pull request", url: PR_URL }] } },
    ]);
  });

  test("a pull request adopted after a failed run is linked too", async () => {
    const sessionId = crypto.randomUUID();
    const taskKey = `ENG-${sessionId.slice(0, 8)}`;
    store.open(sessionId, taskKey, "");
    beginRun({ origin: "task", taskKey });
    await adoptAgentCreatedChangeRequest({
      taskKey,
      branch: "feature/x",
      labels: [],
      manager: {
        findOpenChangeRequest: async () => ({
          provider: "github",
          instanceUrl: "https://github.com",
          projectPath: "acme/webapp",
          number: 7,
          webUrl: PR_URL,
        }),
        applyLabelsToChangeRequest: async () => {},
      },
      record: () => {},
    });
    await finishTaskRun("failed", "tests failed");
    expect(updates).toEqual([
      { id: sessionId, input: { externalUrls: [{ label: "Pull request", url: PR_URL }] } },
    ]);
  });

  test("a rejected external URL update does not fail the run", async () => {
    failUpdates = true;
    const sessionId = await runTask("succeeded", PR_URL);
    expect(updates).toEqual([]);
    expect(posted.map((content) => content.type)).toEqual(["action", "response"]);
    expect(store.get(sessionId)?.status).toBe("settled");
  });

  test.each([
    ["posts its own deferral once per run", "", ["action", "thought", "action", "thought"]],
    ["leaves its deferral to the delegating worker", "1", ["action", "action"]],
  ])("a deferred run %s", async (_name, held, types) => {
    const sessionId = crypto.randomUUID();
    const taskKey = `ENG-${sessionId.slice(0, 8)}`;
    store.open(sessionId, taskKey, "");
    process.env.DEVINTERN_WORKER_REPORTS_DEFERRAL = held;
    try {
      for (let retry = 0; retry < 2; retry++) {
        beginRun({ origin: "task", taskKey });
        await reportAgentSessionStarted();
        await finishTaskRun("deferred", "agent could not start");
      }
    } finally {
      delete process.env.DEVINTERN_WORKER_REPORTS_DEFERRAL;
    }
    expect(posted.map((content) => content.type)).toEqual(types);
    expect(store.get(sessionId)?.note).toStartWith(held ? "held:" : "deferred:");
  });

  test("failure posts an action, then a short error", async () => {
    await runTask("failed");
    expect(posted.map((content) => content.type)).toEqual(["action", "error"]);
    expect(posted[1]?.body).toBe("DevIntern could not finish this issue: tests failed");
  });

  test("a session opened during a run gets the outcome; the replaced one is not reported twice", async () => {
    const taskKey = `ENG-${crypto.randomUUID().slice(0, 8)}`;
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    expect(store.open(first, taskKey, "", 1)).toEqual([]);
    beginRun({ origin: "task", taskKey });
    await reportAgentSessionStarted();
    expect(store.open(second, taskKey, "", 2)).toEqual([first]);
    await finishTaskRun("succeeded");

    expect(posted.map((content) => content.type)).toEqual(["action", "response"]);
    expect(store.get(second)?.status).toBe("settled");
  });

  test("activity failures never fail the run", async () => {
    failPosts = true;
    await expect(runTask("succeeded", PR_URL)).resolves.toBeString();
    expect(posted).toEqual([]);
  });

  test("an API key alone gives no session access", () => {
    expect(
      createAgentSessionApi({ DEVINTERN_WORKSPACE_DIR: join(dir, "empty"), LINEAR_API_KEY: "k" }),
    ).toBeNull();
  });
});
