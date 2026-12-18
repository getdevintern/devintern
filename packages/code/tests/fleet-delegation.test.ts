/**
 * Delegation wired through the real fleet executor and poller, with a fake
 * repo manager, task runner, and Linear API.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { saveLinearOAuthCredential } from "@devintern/task-trackers";

import type { RelayEnvelope } from "../src/lib/relay/acquirer";
import { AgentSessionStore } from "../src/lib/state/agent-sessions";
import { reportAgentSessionOutcome } from "../src/lib/task/agent-session-report";
import { acquireTicketLocks, isTicketLocked, ticketLocksDir } from "../src/lib/task/ticket-lock";
import { resetWorkerFailover, startWorkerFailover } from "../src/lib/worker/failover";
import { cliResultToTaskResult, runWithFailover } from "../src/lib/worker/failover-run";
import { HARNESS_UNAVAILABLE_EXIT_CODE } from "../src/lib/worker/usage-limit-protocol";
import { RunStore } from "../src/lib/state/run-recorder";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { buildFleetDelegation } from "../src/lib/workspace/fleet-delegation";
import {
  createGatedFleetTaskExecutor,
  createWorkspaceTaskAcquirer,
} from "../src/lib/workspace/fleet-executor";
import type { RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import { toRoutableTask } from "../src/lib/workspace/router";
import { openWorkspaceState } from "../src/lib/workspace/state";

const CONFIG = `
[defaults]
tracker = "linear"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"

[[routing.rules]]
repo = "api"
labels = ["backend"]
`;

describe("fleet delegation wiring", () => {
  const originalFetch = globalThis.fetch;
  let dir: string;
  let state: ReturnType<typeof openWorkspaceState>;
  let activities: Array<{ type: string; body?: string }>;
  let worktrees: string[];
  let runs: string[];
  let runEnvs: Array<Record<string, string | undefined>>;
  let runTaskResult: true | "deferred";
  let finishRun: ReturnType<typeof Promise.withResolvers<void>>;
  let promptSignal: string | null;
  /** Answers `api.github.com` requests; unset means the test expects none. */
  let github: ((url: URL) => Response) | undefined;

  const repoManager: RepoManagerLike = {
    ensureBareClone: async () => "",
    fetch: async () => {},
    ensureBaseWorktree: async () => "",
    ensurePrJobWorktree: async () => "",
    createTaskWorktree: async (_repo, key) => {
      worktrees.push(key);
      return join(dir, key);
    },
    removeTaskWorktree: async () => {},
    sweepStaleWorktrees: async () => [],
  };

  const runTask = async (
    key: string,
    _args?: string[],
    opts?: { env: Record<string, string | undefined>; signal?: AbortSignal },
  ) => {
    runs.push(key);
    runEnvs.push(opts?.env ?? {});
    // Like the real runner: an aborted signal ends the child as `interrupted`.
    const aborted = Promise.withResolvers<"interrupted">();
    opts?.signal?.addEventListener("abort", () => aborted.resolve("interrupted"));
    return Promise.race([finishRun.promise.then(() => runTaskResult), aborted.promise]);
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "fleet-delegation-"));
    state = openWorkspaceState(dir);
    activities = [];
    worktrees = [];
    runs = [];
    runEnvs = [];
    runTaskResult = true;
    finishRun = Promise.withResolvers<void>();
    promptSignal = "stop";
    github = undefined;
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
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.host === "api.github.com") {
        if (!github) throw new Error(`unexpected GitHub request: ${url}`);
        return github(url);
      }
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes("IssueDelegate")) {
        return Response.json({
          data: { viewer: { id: "app" }, issue: { delegate: { id: "app" } } },
        });
      }
      if (query.includes("AgentSessionPrompts")) {
        const node = {
          id: "prompt-1",
          createdAt: new Date().toISOString(),
          signal: promptSignal,
          user: null,
          content: { __typename: "AgentActivityPromptContent", body: "Stop" },
        };
        return Response.json({ data: { agentSession: { activities: { nodes: [node] } } } });
      }
      activities.push(variables.input.content);
      return Response.json({ data: { agentActivityCreate: { success: true } } });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  function setup(
    labels = ["backend"],
    overrides: Pick<
      Parameters<typeof buildFleetDelegation>[0],
      "addressMr" | "agentSelection"
    > = {},
  ) {
    const config = parseWorkspaceConfig(CONFIG);
    const supervisor = createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 });
    const delegation = buildFleetDelegation({
      config,
      workspaceDir: dir,
      state,
      repoManager,
      supervisor,
      sources: [
        {
          tracker: "linear",
          query: () => "ready",
          searchTasks: async () => ({ tasks: [] }),
          getTracker: () =>
            ({ getTask: async (key: string) => ({ key, labels }) }) as unknown as TaskTrackerClient,
        },
      ],
      intervalSeconds: 60,
      runTask,
      ...overrides,
    })!;
    return { config, supervisor, handlers: delegation.handlers };
  }

  const envelope = (eventType: RelayEnvelope["eventType"], task = "ENG-1"): RelayEnvelope => ({
    seq: 1,
    source: "linear",
    eventType,
    ref: { task, agentSession: `session-${task}` },
    deliveryId: crypto.randomUUID(),
    ts: new Date().toISOString(),
  });

  const delegate = async (handlers: ReturnType<typeof setup>["handlers"], task?: string) => {
    await handlers.acknowledgeDelegation(envelope("task.delegated", task));
    return handlers.delegateTask(envelope("task.delegated", task));
  };

  test("runs a delegated issue through routing and the executor", async () => {
    const { handlers } = setup();
    finishRun.resolve();
    await delegate(handlers);
    expect(runs).toEqual(["ENG-1"]);
    expect(activities.map((activity) => activity.type)).toEqual(["thought", "response"]);
  });

  test("says another run holds a ticket locked outside the worker", async () => {
    const taken = acquireTicketLocks([{ key: "ENG-1" }], dir);
    if (!taken.ok) throw new Error("lock not taken");
    runTaskResult = "deferred";
    finishRun.resolve();
    try {
      await delegate(setup().handlers);
    } finally {
      taken.locks.release();
    }
    expect(activities.at(-1)?.body).toBe("Another run holds this issue; DevIntern will retry.");
    expect(runEnvs[0]?.DEVINTERN_WORKER_REPORTS_DEFERRAL).toBe("1");
  });

  test("a polled run with a two-agent failover chain posts one deferral per retry", async () => {
    await startWorkerFailover({ raw: "claude-code,codex", checkInstalled: false });
    const store = new AgentSessionStore(state.dbPath);
    store.open("session-ENG-3", "ENG-3", "");
    const children: string[] = [];
    // What each task child does when its agent cannot start: hold the thought
    // and exit; real failover then starts the next agent.
    const failingChild = async (
      _key: string,
      _args: string[],
      opts: { env: Record<string, string | undefined> },
    ) => {
      const result = await runWithFailover(async (env) => {
        const agent = env.AGENT_HARNESS!;
        children.push(agent);
        await reportAgentSessionOutcome(
          { id: children.length, origin: "task", taskKey: "ENG-3" },
          "deferred",
          `${agent} could not start`,
          { env: { ...env, TASK_TRACKER: "linear" }, dbPath: state.dbPath },
        );
        return HARNESS_UNAVAILABLE_EXIT_CODE;
      }, opts.env);
      return cliResultToTaskResult(result);
    };
    const execute = createGatedFleetTaskExecutor(
      {
        config: parseWorkspaceConfig(CONFIG),
        workspaceDir: dir,
        skips: state.skips,
        repoManager,
        runTask: failingChild,
        isHarnessExhausted: () => false,
      },
      { source: "poll:linear" },
    );
    const routable = toRoutableTask({ key: "ENG-3", labels: ["backend"], components: [] });
    try {
      expect(await execute("ENG-3", routable)).toBe("deferred");
      expect(children).toEqual(["claude-code", "codex"]);
      expect(activities).toEqual([
        { type: "thought", body: "Paused: codex could not start. DevIntern will retry." },
      ]);
    } finally {
      resetWorkerFailover();
      store.close();
    }
  });

  test.each([
    // [limited harness, runs after two attempts, waiting thoughts]
    ["codex", 0, 1],
    ["claude-code", 2, 2],
  ])(
    "a delegation pinned to codex waits on codex's own window (%s limited)",
    async (limited, started, thoughts) => {
      const failover = await startWorkerFailover({ raw: "claude-code", checkInstalled: false });
      failover.recordLimit(limited);
      runTaskResult = "deferred";
      finishRun.resolve();
      try {
        const { handlers } = setup(["backend"], { agentSelection: { harness: "codex" } });
        await delegate(handlers);
        await handlers.delegateTask(envelope("task.delegated"));
      } finally {
        resetWorkerFailover();
      }
      expect(runs).toHaveLength(started);
      // The first thought is the "picked up" one.
      expect(activities.filter((activity) => activity.type === "thought")).toHaveLength(
        1 + thoughts,
      );
    },
  );

  test("checking a ticket lock does not take it", () => {
    expect(isTicketLocked("ENG-1", dir)).toBe(false);
    expect(existsSync(join(ticketLocksDir(dir), "ENG-1.lock"))).toBe(false);
    const taken = acquireTicketLocks([{ key: "ENG-1" }], dir);
    if (!taken.ok) throw new Error("lock not taken");
    expect(isTicketLocked("ENG-1", dir)).toBe(true);
    taken.locks.release();
  });

  test("reports an issue no routing rule matches", async () => {
    const { handlers } = setup([]);
    await delegate(handlers);
    expect(runs).toEqual([]);
    expect(activities.at(-1)).toEqual({
      type: "error",
      body: "No routing rule matches this issue to a repository.",
    });
  });

  test("stop cancels a delegation that is waiting for a slot", async () => {
    const { handlers } = setup();
    const first = delegate(handlers, "ENG-1");
    await Bun.sleep(20);
    const second = delegate(handlers, "ENG-2");
    await Bun.sleep(20);

    await handlers.promptTask(envelope("task.prompted", "ENG-2"));
    expect(activities.at(-1)?.body).toBe("Stopped. Nothing further is queued for this session.");

    finishRun.resolve();
    await Promise.all([first, second]);
    expect(runs).toEqual(["ENG-1"]);
    expect(worktrees).toEqual(["ENG-1"]);
  });

  test.each([
    [undefined, "Stopped. No pull request was opened."],
    [
      "https://github.com/acme/api/pull/4",
      "Stopped. The existing pull request was left as is: https://github.com/acme/api/pull/4",
    ],
  ])("stop cancels a running delegated run (earlier PR: %s)", async (prUrl, body) => {
    const { handlers } = setup();
    const records = new RunStore(state.dbPath);
    if (prUrl) {
      records.finishRun(
        records.createRun({ origin: "task", taskKey: "ENG-1", prUrl }),
        "succeeded",
      );
    }
    const delegated = delegate(handlers);
    await Bun.sleep(20);
    const runId = records.createRun({ origin: "task", taskKey: "ENG-1" });

    await handlers.promptTask(envelope("task.prompted"));
    await delegated;

    expect(records.getRun(runId)?.status).toBe("abandoned");
    expect(activities.map((activity) => activity.type)).toEqual(["thought", "response"]);
    expect(activities.at(-1)?.body).toBe(body);
    records.close();
  });

  describe("stop while the run is publishing", () => {
    const branch = "feature/eng-1";
    const sha = "a".repeat(40);
    const prUrl = "https://github.com/acme/api/pull/9";
    const refs = [{ ref: `refs/heads/${branch}`, object: { sha } }];
    const answer =
      (remoteRefs: unknown[], pulls: unknown[]) =>
      (url: URL): Response =>
        Response.json(url.pathname.includes("/matching-refs/") ? remoteRefs : pulls);
    const unreachable = () => new Response("nope", { status: 401 });

    /** Delegate, let `during` record what the run did, then stop it. */
    async function stopAfter(
      during: (records: RunStore, runId: number) => void,
      options: { token?: boolean; earlier?: (records: RunStore) => void } = {},
    ) {
      if (options.token ?? true) writeFileSync(join(dir, ".env"), "GITHUB_TOKEN=test-token\n");
      const { handlers } = setup();
      const records = new RunStore(state.dbPath);
      try {
        options.earlier?.(records);
        await Bun.sleep(5);
        const delegated = delegate(handlers);
        await Bun.sleep(20);
        const runId = records.createRun({ origin: "task", taskKey: "ENG-1" });
        during(records, runId);
        await handlers.promptTask(envelope("task.prompted"));
        await delegated;
        return { body: activities.at(-1)?.body, run: records.getRun(runId)! };
      } finally {
        records.close();
      }
    }

    test("before the push the message is unchanged and nothing is looked up", async () => {
      const { body } = await stopAfter(() => {});
      expect(body).toBe("Stopped. No pull request was opened.");
    });

    test("after the push and before the pull request it names the branch", async () => {
      github = answer(refs, []);
      const { body } = await stopAfter((records, id) =>
        records.setRunPush(id, { branch, sha, confirmed: true }),
      );
      expect(body).toBe(
        "Stopped. No pull request was opened. The branch feature/eng-1 was already pushed.",
      );
    });

    test("a push killed before it was confirmed is checked against the remote", async () => {
      github = answer(refs, []);
      const { body } = await stopAfter((records, id) => records.setRunPush(id, { branch, sha }));
      expect(body).toBe(
        "Stopped. No pull request was opened. The branch feature/eng-1 was already pushed.",
      );
    });

    const otherSha = "b".repeat(40);
    const otherRefs = [{ ref: refs[0]!.ref, object: { sha: otherSha } }];
    const pull = (createdAt = new Date()) => ({
      number: 9,
      html_url: prUrl,
      created_at: createdAt.toISOString(),
    });

    test.each([
      ["no such branch", [], undefined],
      ["branch still at its earlier commit", otherRefs, otherSha],
    ])("a push that never landed reads as nothing pushed (%s)", async (_name, remote, before) => {
      github = answer(remote, []);
      const { body } = await stopAfter((records, id) =>
        records.setRunPush(id, { branch, sha, before }),
      );
      expect(body).toBe("Stopped. No pull request was opened.");
    });

    test("an amended commit the hook-fix agent pushed is not reported as nothing pushed", async () => {
      github = answer(otherRefs, []);
      const { body } = await stopAfter((records, id) => records.setRunPush(id, { branch, sha }));
      expect(body).toBe(
        "Stopped. No pull request was opened. DevIntern could not check whether the branch feature/eng-1 was pushed.",
      );
    });

    test.each([
      ["the branch is at a commit the run did not record", answer(otherRefs, [pull()])],
      [
        "the branch head lookup failed",
        (url: URL) =>
          url.pathname.includes("/matching-refs/") ? unreachable() : Response.json([pull()]),
      ],
    ])("an open pull request is linked, not recorded, when %s", async (_name, host) => {
      github = host;
      const { body, run } = await stopAfter((records, id) =>
        records.setRunPush(id, { branch, sha }),
      );
      expect(body).toBe(`Stopped. The pull request was left as is: ${prUrl}`);
      expect(run.prUrl).toBeUndefined();
      expect(state.workerState.listOpenAgentPrs("acme/api")).toEqual([]);
    });

    test("an unconfirmed push the remote branch shows landed records its pull request", async () => {
      github = answer(refs, [pull()]);
      const { run } = await stopAfter((records, id) => records.setRunPush(id, { branch, sha }));
      expect(run.prUrl).toBe(prUrl);
      expect(state.workerState.listOpenAgentPrs("acme/api").map((pr) => pr.prNumber)).toEqual([9]);
    });

    test("an open pull request is linked, not recorded, when the run pushed nothing", async () => {
      github = answer(otherRefs, [pull()]);
      const { body, run } = await stopAfter((records, id) =>
        records.setRunPush(id, { branch, sha, before: otherSha }),
      );
      expect(body).toBe(`Stopped. The pull request was left as is: ${prUrl}`);
      expect(run.prUrl).toBeUndefined();
    });

    test("a pull request older than the stopped run is linked but not attached to it", async () => {
      github = answer(refs, [pull(new Date(Date.now() - 3_600_000))]);
      const { body, run } = await stopAfter((records, id) =>
        records.setRunPush(id, { branch, sha, confirmed: true }),
      );
      expect(body).toBe(`Stopped. The pull request was left as is: ${prUrl}`);
      expect(run.prUrl).toBeUndefined();
      expect(state.workerState.listOpenAgentPrs("acme/api")).toEqual([]);
    });

    test("a pull request an earlier run recorded is linked but not attached", async () => {
      github = answer(refs, [pull()]);
      const { body, run } = await stopAfter(
        (records, id) => records.setRunPush(id, { branch, sha, confirmed: true }),
        {
          earlier: (records) =>
            records.finishRun(
              records.createRun({ origin: "task", taskKey: "ENG-1", prUrl }),
              "succeeded",
            ),
        },
      );
      expect(body).toBe(`Stopped. The pull request was left as is: ${prUrl}`);
      expect(run.prUrl).toBeUndefined();
    });

    test("a pull request created but not recorded is linked and recorded", async () => {
      github = answer(refs, [pull()]);
      const { body, run } = await stopAfter((records, id) =>
        records.setRunPush(id, { branch, sha, confirmed: true }),
      );
      expect(body).toBe(`Stopped. The pull request was left as is: ${prUrl}`);
      expect(run.prUrl).toBe(prUrl);
      expect(run.prNumber).toBe(9);
      expect(state.workerState.listOpenAgentPrs("acme/api").map((pr) => pr.prNumber)).toEqual([9]);
    });

    test("a pull request the stopped run recorded is not called existing", async () => {
      const { body } = await stopAfter((records, id) => records.setRunPr(id, { url: prUrl }));
      expect(body).toBe(`Stopped. The pull request was left as is: ${prUrl}`);
    });

    test("a failed lookup after a confirmed push does not claim there is no PR", async () => {
      github = unreachable;
      const { body } = await stopAfter((records, id) =>
        records.setRunPush(id, { branch, sha, confirmed: true }),
      );
      expect(body).toBe(
        "Stopped. The branch feature/eng-1 was already pushed. DevIntern could not check whether a pull request was opened.",
      );
    });

    test("a failed lookup after an unconfirmed push claims neither", async () => {
      github = unreachable;
      const { body } = await stopAfter((records, id) => records.setRunPush(id, { branch, sha }));
      expect(body).toBe(
        "Stopped. DevIntern could not check whether the branch feature/eng-1 was pushed or a pull request was opened.",
      );
    });

    test("without a code-host credential it says it could not check", async () => {
      const { body } = await stopAfter(
        (records, id) => records.setRunPush(id, { branch, sha, confirmed: true }),
        { token: false },
      );
      expect(body).toBe(
        "Stopped. The branch feature/eng-1 was already pushed. DevIntern could not check whether a pull request was opened.",
      );
    });

    test("an earlier run's push is not attributed to the stopped run", async () => {
      const { body } = await stopAfter(() => {}, {
        earlier: (records) => {
          const id = records.createRun({ origin: "task", taskKey: "ENG-1" });
          records.setRunPush(id, { branch, sha, confirmed: true });
          records.finishRun(id, "failed");
        },
      });
      expect(body).toBe("Stopped. No pull request was opened.");
    });

    test("an earlier pull request is still mentioned next to the pushed branch", async () => {
      const earlierUrl = "https://github.com/acme/api/pull/4";
      github = answer(refs, []);
      const { body } = await stopAfter(
        (records, id) => records.setRunPush(id, { branch, sha, confirmed: true }),
        {
          earlier: (records) =>
            records.finishRun(
              records.createRun({ origin: "task", taskKey: "ENG-1", prUrl: earlierUrl }),
              "succeeded",
            ),
        },
      );
      expect(body).toBe(
        `Stopped. No pull request was opened. The branch feature/eng-1 was already pushed. The existing pull request was left as is: ${earlierUrl}`,
      );
    });
  });

  test("a reply reaches the registered open GitLab merge request", async () => {
    const webUrl = "https://gitlab.com/acme/api/-/merge_requests/3";
    state.workerState.recordAgentChangeRequest(
      {
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
        projectPath: "acme/api",
        number: 3,
        webUrl,
      },
      { taskKey: "ENG-1" },
    );
    const runs = new RunStore(state.dbPath);
    const runId = runs.createRun({ origin: "task", taskKey: "ENG-1", prUrl: webUrl });
    runs.finishRun(runId, "succeeded");
    promptSignal = null;
    const applied: Array<[number, string]> = [];
    const { handlers } = setup(["backend"], {
      addressMr: async (mr, trigger) => {
        applied.push([mr.changeNumber, trigger.body]);
        return true;
      },
    });

    await handlers.promptTask(envelope("task.prompted"));

    expect(applied).toEqual([[3, "Stop"]]);
    expect(activities.at(-1)?.body).toBe(`Handled your reply on ${webUrl}`);
  });

  test("the poller leaves a delegated issue alone while its run is in flight", async () => {
    const { config, supervisor, handlers } = setup();
    const poller = createWorkspaceTaskAcquirer({
      config,
      workspaceDir: dir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      supervisor,
      runTask,
      detector: {
        source: "tasks:linear",
        changesSince: async () => ({ changed: true, nextCursor: "1" }),
      },
      searchTasks: async () => ({
        tasks: [{ key: "ENG-1", updated: "1", labels: ["backend"] }],
      }),
      query: "ready",
      intervalSeconds: 60,
    });

    const delegated = delegate(handlers);
    await Bun.sleep(20);
    const tick = poller.tick();
    await Bun.sleep(20);
    finishRun.resolve();
    await Promise.all([delegated, tick]);
    expect(runs).toEqual(["ENG-1"]);
  });
});
