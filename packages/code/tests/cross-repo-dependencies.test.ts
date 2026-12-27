/**
 * Cross-repo dependencies between ad-hoc tasks: `--after` may name a task in
 * any repo of the workspace. Such a dependency is always evaluated in merged
 * mode, its PR state is refreshed with its own repo's credentials, and reasons
 * name it `repo:key`.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { evaluateDependencyGate } from "../src/lib/dependencies/gate";
import type { DependencyFacts } from "../src/lib/dependencies/gate";
import { parseStackedOnMarker } from "../src/lib/dependencies/stacked-base";
import { collectQueuedWork } from "../src/lib/observability/queued-work";
import { resolveTaskLinks } from "../src/lib/observability/task-links";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import type { InjectedTask } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunStatus } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { createDependencyMergeStateResolver } from "../src/lib/workspace/dependency-merge-state";
import { InjectedTaskAcquirer } from "../src/lib/workspace/injected-acquirer";
import type { UnknownMergeStateLookup } from "../src/lib/workspace/injected-acquirer";
import { mergeUnobservableRepos } from "../src/lib/workspace/dependency-hosts";
import { enqueueInjectedTask } from "../src/lib/workspace/injected-enqueue";
import { collectInjectedTaskDetails } from "../src/lib/workspace/task-show";
import { updateInjectedTask } from "../src/lib/workspace/task-update";
import { resetWorkerFailover } from "../src/lib/worker/failover";
import type { TaskExecutionResult } from "../src/lib/acquirers/task-polling";

const SLUGS: Record<string, string> = { app: "acme/app", lib: "acme/lib" };

describe("cross-repo gate", () => {
  const facts = (overrides: Partial<DependencyFacts> = {}): DependencyFacts => ({
    key: "local-lib",
    work: "done",
    repo: "lib",
    crossRepo: true,
    latestRun: { status: "succeeded", prNumber: 12, branch: "feature/local-lib" },
    pr: { number: 12, branch: "feature/local-lib", state: "open" },
    ...overrides,
  });

  test("an open cross-repo PR is waited on even in stacked mode, and asked of its repo", () => {
    for (const mode of ["merged", "stacked"] as const) {
      const decision = evaluateDependencyGate(mode, [facts()]);
      expect(decision).toMatchObject({
        kind: "waiting",
        reason: "waiting for lib:local-lib PR #12 to merge",
      });
      if (decision.kind !== "waiting") throw new Error("expected waiting");
      expect(decision.mergeStateLookups).toEqual([
        { key: "local-lib", repo: "lib", pr: expect.objectContaining({ number: 12 }) },
      ]);
    }
  });

  test("a blocked cross-repo dependency is satisfied by its merge, asked of its repo", () => {
    const latestRun = { ...facts().latestRun!, status: "escalated", agentBlocked: true } as const;
    const decision = evaluateDependencyGate("stacked", [facts({ latestRun })]);
    if (decision.kind !== "blocked") throw new Error("expected blocked");
    expect(decision.reason).toBe("lib:local-lib escalated");
    expect(decision.mergeStateLookups).toEqual([
      { key: "local-lib", repo: "lib", pr: expect.objectContaining({ number: 12 }) },
    ]);
    const pr = { ...facts().pr!, state: "merged" } as const;
    expect(evaluateDependencyGate("stacked", [facts({ latestRun, pr })]).kind).toBe("ready");
  });

  test("two repos' PRs with the same number are both waited on", () => {
    const decision = evaluateDependencyGate("merged", [
      facts(),
      { ...facts(), key: "local-app-base", repo: "app", crossRepo: false },
    ]);
    expect(decision).toMatchObject({
      kind: "waiting",
      reason: "waiting for lib:local-lib PR #12 to merge; local-app-base PR #12 not merged",
    });
  });

  test("an unregistered repo blocks only an unsatisfied dependency", () => {
    expect(evaluateDependencyGate("merged", [facts({ repoUnavailable: true })])).toMatchObject({
      kind: "blocked",
      reason: expect.stringContaining('lib:local-lib: repo "lib" is no longer registered'),
    });
    const merged = facts({
      repoUnavailable: true,
      pr: { number: 12, branch: "feature/local-lib", state: "merged" },
    });
    expect(evaluateDependencyGate("merged", [merged]).kind).toBe("ready");
  });
});

describe("cross-repo ad-hoc dependencies", () => {
  let dir: string;
  let dbPath: string;
  let store: InjectedTaskStore;
  let runs: RunStore;
  let prs: WorkerState;
  let raw: Database;

  beforeEach(() => {
    resetWorkerFailover();
    dir = join(tmpdir(), `cross-repo-deps-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, "queue.db");
    store = new InjectedTaskStore(dbPath);
    runs = new RunStore(dbPath);
    prs = new WorkerState(dbPath);
    store.hasPending(); // create the schema
    raw = new Database(dbPath);
  });

  afterEach(() => {
    raw.close();
    prs.close();
    runs.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    resetWorkerFailover();
  });

  function add(
    title: string,
    options: {
      repo?: string;
      after?: string[];
      mode?: "merged" | "stacked";
      mergeUnobservable?: ReadonlyMap<string, string>;
    } = {},
  ): InjectedTask {
    return enqueueInjectedTask(store, dir, {
      repo: options.repo ?? "app",
      title,
      body: "",
      after: options.after,
      dependencyMode: options.mode ?? "merged",
      ...(options.mergeUnobservable ? { mergeUnobservable: options.mergeUnobservable } : {}),
    }).task;
  }

  function settle(taskKey: string, status: "pending" | "done" | "failed" | "cancelled"): void {
    raw.run("UPDATE injected_tasks SET status = ? WHERE task_key = ?", [status, taskKey]);
  }

  /** Record a finished run (optionally with a registered PR) in `repo`. */
  function finishRun(
    taskKey: string,
    repo: string,
    status: Exclude<RunStatus, "in_progress">,
    pr?: { number: number; branch?: string },
  ): void {
    const slug = SLUGS[repo]!;
    const runId = runs.createRun({ origin: "local", taskKey, repo: slug });
    if (pr) {
      const branch = pr.branch ?? `feature/${taskKey}`;
      runs.setRunPr(runId, { repo: slug, prNumber: pr.number });
      runs.setRunBranch(runId, branch);
      prs.recordAgentPr({ repo: slug, prNumber: pr.number, branch, taskKey });
    }
    runs.finishRun(runId, status);
  }

  function acquirer(
    executed: InjectedTask[],
    extra: Partial<ConstructorParameters<typeof InjectedTaskAcquirer>[0]> = {},
  ) {
    return new InjectedTaskAcquirer({
      store,
      execute: async (task): Promise<TaskExecutionResult> => {
        executed.push(task);
        return true;
      },
      intervalSeconds: 3600,
      isPaused: () => false,
      ...extra,
    });
  }

  describe("enqueue and update", () => {
    test("accepts a cross-repo --after and records a repo-qualified wait", () => {
      add("Lib", { repo: "lib" });
      const app = add("App", { after: ["local-lib"] });
      expect(app.dependsOn).toEqual(["local-lib"]);
      expect(app.dependencyState).toBe("waiting");
      expect(app.dependencyReason).toBe("lib:local-lib not started");
    });

    test("still rejects an unknown key", () => {
      add("Lib", { repo: "lib" });
      expect(() => add("App", { after: ["local-lib", "local-missing"] })).toThrow(
        /unknown dependency local-missing/,
      );
      expect(store.list()).toHaveLength(1);
    });

    test("rejects a cycle that spans two repos", () => {
      add("Lib", { repo: "lib" });
      add("App", { after: ["local-lib"] });
      expect(() =>
        updateInjectedTask(store, "local-lib", { addAfter: ["local-app"] }, { actor: "cli" }),
      ).toThrow(/dependency cycle: local-lib → local-app → local-lib/);
      expect(store.getByTaskKey("local-lib")?.dependsOn).toEqual([]);
    });

    test("task update adds and removes a cross-repo dependency", () => {
      add("Lib", { repo: "lib" });
      add("App");
      const added = updateInjectedTask(
        store,
        "local-app",
        { addAfter: ["local-lib"] },
        { actor: "cli" },
      );
      expect(added.outcome).toBe("updated");
      expect(added.task).toMatchObject({
        dependsOn: ["local-lib"],
        dependencyState: "waiting",
        dependencyReason: "lib:local-lib not started",
      });
      const removed = updateInjectedTask(
        store,
        "local-app",
        { removeAfter: ["local-lib"] },
        { actor: "cli" },
      );
      expect(removed.task?.dependsOn).toEqual([]);
      expect(removed.task?.dependencyState).toBeUndefined();
    });

    test("rejects a cross-repo dependency on a repo whose merges cannot be observed", () => {
      const mergeUnobservable = mergeUnobservableRepos(BITBUCKET_LIB_CONFIG);
      add("Lib", { repo: "lib" });
      expect(() => add("App", { after: ["local-lib"], mergeUnobservable })).toThrow(
        /cannot depend on local-lib \(repo lib\).*cannot see Bitbucket PRs merge/,
      );
      expect(store.list().map((task) => task.taskKey)).toEqual(["local-lib"]);
      // A same-repo dependency on the Bitbucket repo is still accepted.
      expect(
        add("Lib follow-up", { repo: "lib", after: ["local-lib"], mergeUnobservable }).dependsOn,
      ).toEqual(["local-lib"]);
      add("App");
      expect(() =>
        updateInjectedTask(
          store,
          "local-app",
          { addAfter: ["local-lib"] },
          { actor: "cli", mergeUnobservable },
        ),
      ).toThrow(/cannot depend on local-lib \(repo lib\)/);
      expect(store.getByTaskKey("local-app")?.dependsOn).toEqual([]);
    });

    test("--resume keeps cross-repo dependencies", () => {
      add("Lib", { repo: "lib" });
      add("App", { after: ["local-lib"] });
      settle("local-app", "failed");
      expect(store.requeueSettled("local-app")?.dependsOn).toEqual(["local-lib"]);
    });
  });

  describe("gate", () => {
    test("open PR waits; the merge (asked of the dependency's repo) makes it claimable", async () => {
      add("Lib", { repo: "lib" });
      const app = add("App", { after: ["local-lib"], mode: "stacked" });
      settle("local-lib", "done");
      finishRun("local-lib", "lib", "succeeded", { number: 12 });

      const asked: UnknownMergeStateLookup[] = [];
      let answer: "merged" | null = null;
      const executed: InjectedTask[] = [];
      const worker = acquirer(executed, {
        resolveMergeState: async (lookup) => {
          asked.push(lookup);
          return answer && { state: answer };
        },
      });
      await worker.tick();
      expect(executed).toHaveLength(0);
      expect(store.getById(app.id)).toMatchObject({
        dependencyState: "waiting",
        dependencyReason: "waiting for lib:local-lib PR #12 to merge",
      });
      expect(asked.map(({ repo, taskKey, pr }) => ({ repo, taskKey, pr: pr.number }))).toEqual([
        { repo: "lib", taskKey: "local-lib", pr: 12 },
      ]);

      answer = "merged";
      prs.markAgentPrClosed(SLUGS.lib!, 12, "merged");
      await worker.tick();
      expect(executed.map((task) => task.taskKey)).toEqual(["local-app"]);
      // A cross-repo dependency is never stacked on.
      expect(parseStackedOnMarker(readFileSync(app.taskFile, "utf8"))).toBeNull();
    });

    test("succeeded with nothing to deliver is claimable", async () => {
      add("Lib", { repo: "lib" });
      add("App", { after: ["local-lib"], mode: "stacked" });
      settle("local-lib", "done");
      finishRun("local-lib", "lib", "succeeded");
      const executed: InjectedTask[] = [];
      await acquirer(executed).tick();
      expect(executed.map((task) => task.taskKey)).toEqual(["local-app"]);
    });

    test("failed, cancelled, and closed-unmerged dependencies block, naming the repo", async () => {
      add("Lib", { repo: "lib" });
      const app = add("App", { after: ["local-lib"] });
      const executed: InjectedTask[] = [];

      settle("local-lib", "failed");
      await acquirer(executed).tick();
      expect(store.getById(app.id)).toMatchObject({
        dependencyState: "blocked",
        dependencyReason: "lib:local-lib failed",
      });

      settle("local-lib", "cancelled");
      await acquirer(executed).tick();
      expect(store.getById(app.id)?.dependencyReason).toBe("lib:local-lib was cancelled");

      settle("local-lib", "done");
      finishRun("local-lib", "lib", "succeeded", { number: 12 });
      prs.markAgentPrClosed(SLUGS.lib!, 12, "closed");
      await acquirer(executed).tick();
      expect(store.getById(app.id)).toMatchObject({
        dependencyState: "blocked",
        dependencyReason: "lib:local-lib PR #12 closed without merging",
      });
      expect(executed).toHaveLength(0);
    });

    test("a dependency whose repo left the workspace blocks instead of waiting", async () => {
      add("Lib", { repo: "lib" });
      const app = add("App", { after: ["local-lib"] });
      settle("local-lib", "done");
      finishRun("local-lib", "lib", "succeeded", { number: 12 });
      const executed: InjectedTask[] = [];
      await acquirer(executed, { isRepoRegistered: (repo) => repo === "app" }).tick();
      expect(executed).toHaveLength(0);
      expect(store.getById(app.id)).toMatchObject({
        dependencyState: "blocked",
        dependencyReason: expect.stringContaining('repo "lib" is no longer registered'),
      });
    });

    test("a stacked task stacks on its same-repo dependency only once the cross-repo PR merged", async () => {
      add("Lib", { repo: "lib" });
      add("Base");
      const app = add("App", { after: ["local-lib", "local-base"], mode: "stacked" });
      settle("local-lib", "done");
      finishRun("local-lib", "lib", "succeeded", { number: 12 });
      settle("local-base", "done");
      finishRun("local-base", "app", "succeeded", { number: 7, branch: "feature/local-base" });

      const executed: InjectedTask[] = [];
      await acquirer(executed).tick();
      expect(executed).toHaveLength(0);
      expect(store.getById(app.id)?.dependencyReason).toBe(
        "waiting for lib:local-lib PR #12 to merge",
      );

      prs.markAgentPrClosed(SLUGS.lib!, 12, "merged");
      await acquirer(executed).tick();
      expect(executed.map((task) => task.taskKey)).toEqual(["local-app"]);
      expect(parseStackedOnMarker(readFileSync(app.taskFile, "utf8"))).toMatchObject({
        taskKey: "local-base",
        prNumber: 7,
      });
    });
  });

  describe("output", () => {
    test("task show and the queue list each dependency's repo and mode", async () => {
      add("Lib", { repo: "lib" });
      add("Base");
      add("App", { after: ["local-lib", "local-base"], mode: "stacked" });

      const details = await collectInjectedTaskDetails(store, dir, "local-app", { runStore: runs });
      expect(details?.dependencyMode).toBe("stacked");
      expect(details?.dependsOn).toEqual([
        {
          key: "local-lib",
          state: "pending",
          reason: "lib:local-lib not started",
          crossRepo: "lib",
          mode: "merged",
        },
        { key: "local-base", state: "pending", reason: "local-base not started", mode: "stacked" },
      ]);

      const body = collectQueuedWork({
        dbPath,
        queueDbPath: dbPath,
        listInjected: (limit) => store.listPending(limit),
        lookupRun: () => null,
        pendingTotal: 0,
        resolveLinks: (keys) => resolveTaskLinks({ runs: raw, queue: raw }, keys),
      });
      const app = body.items.find((item) => item.taskKey === "local-app");
      expect(app?.dependencyMode).toBe("stacked");
      expect(app?.dependencyLinks?.map(({ key, repo, mode }) => ({ key, repo, mode }))).toEqual([
        { key: "local-lib", repo: "lib", mode: "merged" },
        { key: "local-base", repo: "app", mode: "stacked" },
      ]);
    });
  });
});

const BITBUCKET_LIB_CONFIG = parseWorkspaceConfig(`
[defaults]
tracker = "jira"
task_query = "status = 'To Do'"

[[repos]]
name = "app"
remote = "git@github.com:acme/app.git"

[[repos]]
name = "lib"
remote = "git@bitbucket.org:acme/lib.git"
`);

describe("repos whose merges cannot be observed", () => {
  test("only Bitbucket repos are listed, matching what the merge resolver can ask", async () => {
    expect([...mergeUnobservableRepos(BITBUCKET_LIB_CONFIG).keys()]).toEqual(["lib"]);
    const dir = join(tmpdir(), `cross-repo-bb-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    const state = new WorkerState(join(dir, "queue.db"));
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const resolve = createDependencyMergeStateResolver({
        config: BITBUCKET_LIB_CONFIG,
        workspaceDir: dir,
        workerState: state,
      });
      // The resolver cannot answer for the Bitbucket repo, so a dependent
      // would wait forever: that is why enqueue refuses it.
      expect(await resolve({ repo: "lib", pr: { number: 3 } })).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      state.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cross-repo merge-state lookup credentials", () => {
  let workspaceDir: string;
  let dbPath: string;
  let prs: WorkerState;

  beforeEach(() => {
    workspaceDir = join(tmpdir(), `cross-repo-creds-${Date.now()}-${Math.random()}`);
    mkdirSync(join(workspaceDir, "env"), { recursive: true });
    writeFileSync(join(workspaceDir, "env", "app.env"), "GITHUB_TOKEN=app-token\n");
    writeFileSync(join(workspaceDir, "env", "lib.env"), "GITHUB_TOKEN=lib-token\n");
    dbPath = join(workspaceDir, "queue.db");
    prs = new WorkerState(dbPath);
  });

  afterEach(() => {
    prs.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("asks the dependency's repo with its own team's token", async () => {
    const config = parseWorkspaceConfig(`
[defaults]
tracker = "jira"
task_query = "status = 'To Do'"

[[teams]]
name = "app-team"
tracker = "github"
task_query = "is:open"
repo = "app"
env_file = "env/app.env"

[[teams]]
name = "lib-team"
tracker = "github"
task_query = "is:open"
repo = "lib"
env_file = "env/lib.env"

[[repos]]
name = "app"
remote = "git@github.com:acme/app.git"

[[repos]]
name = "lib"
remote = "git@github.com:acme/lib.git"
`);
    prs.recordAgentPr({
      repo: "acme/lib",
      prNumber: 12,
      branch: "feature/local-lib",
      taskKey: "x",
    });
    const requests: Array<{ url: string; auth: string | null }> = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      requests.push({
        url: String(input),
        auth: new Headers(init?.headers).get("Authorization"),
      });
      return new Response(
        JSON.stringify({
          number: 12,
          state: "closed",
          merged: true,
          merged_at: "2026-12-01T00:00:00Z",
          base: { ref: "main", repo: { default_branch: "main" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch);
    // Only the repos' env files may supply credentials.
    const isolated = [
      "GITHUB_TOKEN",
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY_PATH",
      "GITHUB_APP_PRIVATE_KEY_BASE64",
      "GITHUB_APP_INSTALLATION_ID",
    ];
    const saved = Object.fromEntries(isolated.map((name) => [name, process.env[name]]));
    for (const name of isolated) delete process.env[name];
    try {
      const resolve = createDependencyMergeStateResolver({
        config,
        workspaceDir,
        workerState: prs,
      });
      const answer = await resolve({ repo: "lib", pr: { number: 12 } });
      expect(answer?.state).toBe("merged");
    } finally {
      fetchSpy.mockRestore();
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(requests).toEqual([
      { url: expect.stringContaining("/repos/acme/lib/pulls/12"), auth: "Bearer lib-token" },
    ]);
  });
});
