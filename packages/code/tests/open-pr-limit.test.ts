/** `max_open_prs`: what counts, what is held, and when it starts again. */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { ChangeDetector } from "../src/lib/acquirers/change-detector";
import type { AutomationAcquirerOptions } from "../src/lib/automation/acquirer-options";
import { AutomationStateStore } from "../src/lib/automation/state";
import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { DashboardData } from "../src/lib/observability/dashboard-api";
import {
  openPrHoldLines,
  openPrLimitChecks,
  openPrLimitLines,
  readOpenPrLimitStatus,
} from "../src/lib/observability/open-pr-limit-status";
import { handleQueuedWork } from "../src/lib/observability/queued-work";
import type { QueuedWorkResponse } from "../src/lib/observability/queued-work";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { readOpenPrHolds } from "../src/lib/state/open-pr-holds";
import type { AgentPr } from "../src/lib/state/worker-state";
import { resetWorkerFailover } from "../src/lib/worker/failover";
import { OpenPrLimiter, setOpenPrLimiter } from "../src/lib/worker/open-pr-limit";
import type { OpenPrLimiterOptions } from "../src/lib/worker/open-pr-limit";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../src/lib/workspace/config";
import { repoMaxOpenPrs } from "../src/lib/workspace/config-open-pr-limit";
import { applyWorkspaceConfig } from "../src/lib/workspace/config-reload";
import {
  createFleetTaskExecutor,
  createWorkspaceTaskAcquirer,
} from "../src/lib/workspace/fleet-executor";
import type { FleetTask, RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import {
  buildFleetEventAcquirers,
  createFleetGitHubClientResolver,
} from "../src/lib/workspace/fleet-event-acquirers";
import { createOpenPrRules, resolveOpenPrScope } from "../src/lib/workspace/open-pr-target";
import type { OpenPrRule } from "../src/lib/workspace/open-pr-target";
import { openWorkspaceState } from "../src/lib/workspace/state";
import type { WorkspaceState } from "../src/lib/workspace/state";
import { findTaskClaim } from "../src/lib/workspace/task-claims";
import { createWorkerRuntime } from "../src/lib/workspace/worker-runtime";
import { buildScheduledAcquirers } from "../src/lib/workspace/worker-scheduled-acquirers";
import {
  buildErrorMonitorAcquirers,
  buildInjectedTaskAcquirer,
} from "../src/lib/workspace/worker-sources";

const TWO_REPOS = (defaults = "", backend = "", frontend = "") => `
[defaults]
tracker = "markdown"
task_query = "status=todo"
worker_task_args = "--create-pr"
${defaults}

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
env = { GITHUB_TOKEN = "test-token" }
${backend}

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"
env = { GITHUB_TOKEN = "test-token" }
${frontend}

[[routing.rules]]
repo = "backend"
labels = ["backend"]

[[routing.rules]]
repo = "frontend"
labels = ["frontend"]
`;

let workspaceDir: string;
let state: WorkspaceState;
let log: Mock<typeof console.log>;
let warn: Mock<typeof console.warn>;

beforeEach(() => {
  resetWorkerFailover();
  workspaceDir = mkdtempSync(join(tmpdir(), "open-pr-limit-"));
  state = openWorkspaceState(workspaceDir);
  log = spyOn(console, "log").mockImplementation(() => {});
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  setOpenPrLimiter(null);
  log.mockRestore();
  warn.mockRestore();
  state.close();
  rmSync(workspaceDir, { recursive: true, force: true });
});

const lines = (spy: Mock<typeof console.log>, text: string): string[] =>
  spy.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(text));

const openPr = (prNumber: number, taskKey: string, repo = "acme/backend") =>
  state.workerState.recordAgentPr({ repo, prNumber, taskKey });

/** Register the limiter a worker on `config` would use. */
function useLimiter(config: WorkspaceConfig): OpenPrLimiter {
  const limiter = new OpenPrLimiter({
    ruleFor: createOpenPrRules(config, workspaceDir),
    workerState: state.workerState,
  });
  setOpenPrLimiter(limiter);
  return limiter;
}

describe("max_open_prs in workspace.toml", () => {
  const limitOf = (config: WorkspaceConfig, name: string) =>
    repoMaxOpenPrs(
      config,
      config.repos.find((repo) => repo.name === name)!,
    );

  test("a repository replaces the default and 0 means no limit in both places", () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 2", "max_open_prs = 5"));
    expect(limitOf(config, "backend")).toBe(5);
    expect(limitOf(config, "frontend")).toBe(2);

    const disabled = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 2", "max_open_prs = 0"));
    expect(limitOf(disabled, "backend")).toBeUndefined();
    expect(limitOf(disabled, "frontend")).toBe(2);

    const zeroDefault = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 0", "", "max_open_prs = 1"));
    expect(limitOf(zeroDefault, "backend")).toBeUndefined();
    expect(limitOf(zeroDefault, "frontend")).toBe(1);
  });

  test("unset adds nothing to the parsed config", () => {
    const config = parseWorkspaceConfig(TWO_REPOS());
    expect("maxOpenPrs" in config.defaults).toBe(false);
    expect("maxOpenPrs" in config.repos[0]!).toBe(false);
  });

  for (const value of ["-1", "1.5", '"2"', "true"]) {
    test(`rejects ${value}, naming the key`, () => {
      expect(() => parseWorkspaceConfig(TWO_REPOS(`max_open_prs = ${value}`))).toThrow(
        /\[defaults\]\.max_open_prs/,
      );
      expect(() => parseWorkspaceConfig(TWO_REPOS("", `max_open_prs = ${value}`))).toThrow(
        /max_open_prs/,
      );
    });
  }
});

describe("where the limit applies", () => {
  const scope = (remote: string, env: Record<string, string>) =>
    resolveOpenPrScope({ env: {}, remote }, env, { customApp: false });

  test("only where the worker can see pull requests close", () => {
    expect(scope("git@github.com:acme/api.git", { GITHUB_TOKEN: "x" })).toEqual({
      target: { provider: "github", instanceUrl: "https://github.com", projectPath: "acme/api" },
    });
    expect(scope("git@github.com:acme/api.git", {})).toHaveProperty("ignored");
    expect(
      scope("https://gitlab.com/acme/api.git", {
        DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
        GITLAB_CODE_HOST_TOKEN: "x",
      }),
    ).toMatchObject({ target: { provider: "gitlab", projectPath: "acme/api" } });
    expect(scope("https://gitlab.com/acme/api.git", {})).toHaveProperty("ignored");
    expect(scope("https://bitbucket.org/acme/api.git", { BITBUCKET_TOKEN: "x" })).toEqual({
      ignored: "the worker cannot see Bitbucket pull requests close",
    });
  });

  const BITBUCKET = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "x"
max_open_prs = 1

[[repos]]
name = "legacy"
remote = "git@bitbucket.org:acme/legacy.git"
`);

  test("a Bitbucket repository is never held, and the doctor says so", () => {
    state.workerState.recordAgentChangeRequest(
      {
        provider: "bitbucket",
        instanceUrl: "https://bitbucket.org",
        projectPath: "acme/legacy",
        number: 1,
        webUrl: "https://bitbucket.org/acme/legacy/pull-requests/1",
      },
      { taskKey: "L-1" },
    );
    expect(useLimiter(BITBUCKET).holdReason("legacy")).toBeNull();

    const [check] = openPrLimitChecks(BITBUCKET, workspaceDir);
    expect(check).toMatchObject({ id: "open-pr-limit", status: "warn" });
    expect(check?.items?.join()).toContain("legacy: the worker cannot see Bitbucket");
  });

  describe("with a custom GitHub App", () => {
    const APP = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_BASE64: "a2V5" };
    const KEYS = [
      ...Object.keys(APP),
      "GITHUB_APP_PRIVATE_KEY_PATH",
      "GITHUB_TOKEN",
      "DEVINTERN_GITHUB_AUTH_MODE",
      "WORKER_RELAY_URL",
    ];
    const APP_TOML = 'GITHUB_APP_ID = "1", GITHUB_APP_PRIVATE_KEY_BASE64 = "a2V5"';
    let saved: Array<[string, string | undefined]>;

    beforeEach(() => {
      saved = KEYS.map((key) => [key, process.env[key]]);
      for (const key of KEYS) delete process.env[key];
    });
    afterEach(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    const configWith = (backendEnv: string, frontendEnv = "") =>
      parseWorkspaceConfig(
        TWO_REPOS("max_open_prs = 1")
          .replace('{ GITHUB_TOKEN = "test-token" }', `{ ${backendEnv} }`)
          .replace('{ GITHUB_TOKEN = "test-token" }', `{ ${frontendEnv} }`),
      );

    /** Whether the worker polls PRs, holds backend, and what the doctor lists. */
    async function outcome(config: WorkspaceConfig) {
      openPr(1, "T-1");
      const acquirers = await buildFleetEventAcquirers({
        config,
        workspaceDir,
        state,
        repoManager: {} as RepoManagerLike,
        intervalSeconds: 60,
      });
      const limiter = new OpenPrLimiter({
        ruleFor: createOpenPrRules(config, workspaceDir),
        workerState: state.workerState,
      });
      return {
        polled: acquirers.some((acquirer) => acquirer.name === "poll:reviews"),
        held: limiter.holdReason("backend") !== null,
        ignored: (openPrLimitChecks(config, workspaceDir)[0]?.items ?? []).map(
          (item) => item.split(":")[0],
        ),
      };
    }

    test("credentials only in a repository's env do not enforce the limit", async () => {
      expect(await outcome(configWith(APP_TOML))).toEqual({
        polled: false,
        held: false,
        ignored: ["backend", "frontend"],
      });
    });

    test("nor when another repository's token starts the poller", async () => {
      const config = configWith(APP_TOML, 'GITHUB_TOKEN = "test-token"');
      expect(await outcome(config)).toEqual({ polled: true, held: false, ignored: ["backend"] });
      // Why: the poller's client for backend has nothing to authenticate with.
      const clientFor = createFleetGitHubClientResolver(
        config,
        workspaceDir,
        false,
        GitHubReviewsClient,
      );
      await expect(clientFor("acme/backend").getToken("acme", "backend")).rejects.toThrow(
        "No GitHub authentication configured",
      );
    });

    test("credentials in the worker's environment enforce it", async () => {
      Object.assign(process.env, APP);
      expect(await outcome(configWith(""))).toEqual({ polled: true, held: true, ignored: [] });
    });

    test("the doctor reads them from the workspace .env", () => {
      writeFileSync(
        join(workspaceDir, ".env"),
        Object.entries(APP)
          .map(([key, value]) => `${key}=${value}\n`)
          .join(""),
      );
      expect(openPrLimitChecks(configWith(""), workspaceDir)).toEqual([]);
    });
  });

  test("the doctor check is absent when every limit is enforced or none is set", () => {
    for (const toml of [TWO_REPOS(), TWO_REPOS("max_open_prs = 1")]) {
      expect(openPrLimitChecks(parseWorkspaceConfig(toml), workspaceDir)).toEqual([]);
    }
  });
});

describe("OpenPrLimiter", () => {
  const task = (taskKey: string) => ({ kind: "task", taskKey }) as const;
  let now: number;
  let limit: number;

  const ruleOf = (repo: string): OpenPrRule | null =>
    limit === 0
      ? null
      : {
          limit,
          target: {
            provider: "github",
            instanceUrl: "https://github.com",
            projectPath: `acme/${repo}`,
          },
        };

  const limiterWith = (overrides: Partial<OpenPrLimiterOptions> = {}) =>
    new OpenPrLimiter({
      ruleFor: ruleOf,
      workerState: state.workerState,
      now: () => now,
      ...overrides,
    });

  beforeEach(() => {
    now = Date.now();
    limit = 2;
  });

  test("counts open PRs of the repository only, whatever the slug's case", () => {
    const limiter = limiterWith();
    openPr(1, "T-1", "Acme/Backend");
    openPr(2, "T-2", "acme/frontend");
    expect(limiter.holdReason("backend")).toBeNull();
    openPr(3, "T-3");
    expect(limiter.holdReason("backend")).toBe(
      "2 of 2 DevIntern pull requests are open (max_open_prs)",
    );
    expect(limiter.holdReason("frontend")).toBeNull();
    state.workerState.markAgentPrClosed("acme/backend", 3);
    expect(limiter.holdReason("backend")).toBeNull();
  });

  test("a started run counts until it settles, and frees its room when it fails", () => {
    limit = 1;
    const limiter = limiterWith();
    const release = limiter.reserve("backend", task("T-1"));
    expect(limiter.holdReason("backend", task("T-2"))).toBe(
      "0 of 1 DevIntern pull requests are open and 1 started run may open another (max_open_prs)",
    );
    release();
    release();
    expect(limiter.holdReason("backend", task("T-2"))).toBeNull();
  });

  test("a run and the PR it registered count once", () => {
    const limiter = limiterWith();
    const release = limiter.reserve("backend", task("T-1"));
    openPr(1, "t-1");
    expect(limiter.holdReason("backend", task("T-2"))).toBeNull();
    // Two runs, one PR: the second run still counts.
    limiter.reserve("backend", task("T-2"));
    expect(limiter.holdReason("backend", task("T-3"))).not.toBeNull();
    release();
    expect(limiter.holdReason("backend", task("T-3"))).not.toBeNull();
  });

  test("an automation's PR settles its own reservation, an older one does not", () => {
    openPr(1, "2026-01-01t00-00-00-000z");
    now = Date.now() + 1000;
    const limiter = limiterWith();
    limiter.reserve("backend", { kind: "automation" });
    expect(limiter.holdReason("backend")).not.toBeNull();

    limit = 3;
    now = Date.now() - 1000;
    const fresh = limiterWith();
    fresh.reserve("backend", { kind: "automation" });
    openPr(2, "2026-01-02t00-00-00-000z");
    expect(fresh.holdReason("backend")).toBeNull();
  });

  test("a ticket whose own PR is open is not held", () => {
    openPr(1, "T-1");
    openPr(2, "T-2");
    const limiter = limiterWith();
    expect(limiter.holdReason("backend", task("T-1"))).toBeNull();
    expect(limiter.holdReason("backend", task("T-3"))).not.toBeNull();
  });

  test("logs once when holding starts and once when it stops", () => {
    openPr(1, "T-1");
    openPr(2, "T-2");
    const limiter = limiterWith();
    limiter.holdReason("backend", task("T-3"));
    limiter.holdReason("backend", task("T-4"));
    expect(lines(log, "max_open_prs")).toEqual([
      "⏸️  [worker] backend: 2 of 2 DevIntern pull requests are open (max_open_prs); " +
        "new tickets wait until one is merged or closed",
    ]);
    log.mockClear();
    limiter.refresh();
    expect(lines(log, "max_open_prs")).toEqual([]);

    state.workerState.markAgentPrClosed("acme/backend", 1);
    limiter.refresh();
    limiter.refresh();
    expect(lines(log, "max_open_prs")).toEqual([
      "▶️  [worker] backend: below max_open_prs again; picking up new tickets",
    ]);
  });

  test("removing the limit releases what it held", () => {
    limit = 1;
    openPr(1, "T-1");
    const limiter = limiterWith();
    limiter.holdReason("backend");
    limit = 0;
    limiter.refresh();
    expect(lines(log, "below max_open_prs again")).toHaveLength(1);
    expect(readOpenPrHolds(state.dbPath).repos).toEqual({});
  });

  test("an unreadable registry holds nothing and warns once", () => {
    const limiter = limiterWith({
      workerState: {
        listOpenAgentChangeRequests: (): AgentPr[] => {
          throw new Error("database is locked");
        },
        getMeta: () => null,
        setMeta: () => {},
      },
    });
    limiter.reserve("backend", task("T-1"));
    limiter.reserve("backend", task("T-2"));
    expect(limiter.holdReason("backend", task("T-3"))).toBeNull();
    expect(limiter.holdReason("backend", task("T-3"))).toBeNull();
    expect(lines(warn, "max_open_prs holds nothing: database is locked")).toHaveLength(1);
  });

  test("a repository whose rule cannot be read is not held, and warns once", () => {
    limit = 1;
    openPr(1, "T-1");
    openPr(2, "T-2", "acme/frontend");
    let unreadable = false;
    const limiter = limiterWith({
      ruleFor: (repo) => {
        if (unreadable && repo === "backend") throw new Error("EACCES: permission denied");
        return ruleOf(repo);
      },
    });
    expect(limiter.holdReason("backend")).not.toBeNull();
    limiter.holdTicket({ taskKey: "T-3", source: "poll:jira", repo: "backend" }, "x");
    expect(limiter.holdReason("frontend")).not.toBeNull();

    unreadable = true;
    // The other repository is still counted, which must not repeat the warning.
    expect(() => limiter.refresh()).not.toThrow();
    expect(() => limiter.refresh()).not.toThrow();
    expect(limiter.holdReason("backend")).toBeNull();
    expect(limiter.holdReason("frontend")).not.toBeNull();
    expect(lines(warn, "max_open_prs holds nothing: EACCES")).toHaveLength(1);

    unreadable = false;
    expect(limiter.holdReason("backend")).not.toBeNull();
  });

  test("records nothing in the database until something is held", () => {
    const limiter = limiterWith();
    limiter.start();
    limiter.reserve("backend", task("T-1"))();
    limiter.retainTickets(undefined, new Set());
    limiter.stop();
    expect(state.workerState.getMeta("open-pr-limit:holds")).toBeNull();
  });

  test("a new worker drops what an earlier one recorded as held", () => {
    limit = 1;
    openPr(1, "T-1");
    const earlier = limiterWith();
    earlier.holdTicket({ taskKey: "T-2", source: "poll:jira", repo: "backend" }, "x");
    expect(readOpenPrHolds(state.dbPath).tickets).toHaveLength(1);
    const next = limiterWith();
    next.start();
    next.stop();
    expect(readOpenPrHolds(state.dbPath).tickets).toEqual([]);
  });
});

class FakeRepoManager implements RepoManagerLike {
  async ensureBareClone(repo: RepoConfig): Promise<string> {
    return join(workspaceDir, "repos", `${repo.name}.git`);
  }
  async fetch(): Promise<void> {}
  async ensureBaseWorktree(repo: RepoConfig): Promise<string> {
    return this.dir(repo.name, "base");
  }
  async ensurePrJobWorktree(repo: RepoConfig): Promise<string> {
    return this.dir(repo.name, "pr-jobs");
  }
  async createTaskWorktree(repo: RepoConfig, taskKey: string): Promise<string> {
    return this.dir(repo.name, taskKey.replaceAll("/", "-").toLowerCase());
  }
  async removeTaskWorktree(_repoName: string, path: string): Promise<void> {
    rmSync(path, { recursive: true, force: true });
  }
  async sweepStaleWorktrees(): Promise<string[]> {
    return [];
  }
  private dir(repo: string, name: string): string {
    const path = join(workspaceDir, "worktrees", repo, name);
    mkdirSync(path, { recursive: true });
    return path;
  }
}

const alwaysChanged: ChangeDetector = {
  source: "markdown",
  async changesSince(cursor) {
    return { changed: true, nextCursor: String(Number(cursor ?? 0) + 1) };
  },
};

describe("tracker tickets", () => {
  let tasks: FleetTask[];
  let ran: string[];
  let runTask: (taskKey: string) => Promise<boolean>;

  beforeEach(() => {
    tasks = [];
    ran = [];
    runTask = async () => true;
  });

  const poller = (config: WorkspaceConfig) =>
    createWorkspaceTaskAcquirer({
      config,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager: new FakeRepoManager(),
      supervisor: createTaskSupervisor({ maxConcurrency: 4, maxConcurrencyPerRepo: 2 }),
      detector: alwaysChanged,
      searchTasks: async () => ({ tasks }),
      query: "status=todo",
      intervalSeconds: 3600,
      runTask: async (taskKey) => {
        ran.push(taskKey);
        return runTask(taskKey);
      },
    });

  const ticket = (key: string, repo = "backend", updated = "u1"): FleetTask => ({
    key,
    updated,
    labels: [repo],
  });

  /** Poll until `done`; a waiting ticket sits out some ticks. */
  async function tickUntil(acquirer: { tick(): Promise<void> }, done: () => boolean) {
    for (let attempt = 0; attempt < 5 && !done(); attempt++) await acquirer.tick();
  }

  const queued = (): QueuedWorkResponse => {
    const data = new DashboardData({
      dbPath: state.dbPath,
      queueDbPath: state.dbPath,
      workingDir: workspaceDir,
      workspaceDir,
      logDirs: [],
      configuredSources: () => [],
    });
    return handleQueuedWork(data).body as QueuedWorkResponse;
  };

  test("without a limit, open PRs hold nothing", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS());
    useLimiter(config);
    openPr(1, "OLD-1");
    openPr(2, "OLD-2");
    tasks = [ticket("T-1")];
    await poller(config).tick();
    expect(ran).toEqual(["T-1"]);
    expect(lines(log, "max_open_prs")).toEqual([]);
    expect(queued().items).toEqual([]);
  });

  test("a held ticket waits with its reason, leaves no trace, and starts after the PR closes", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    const limiter = useLimiter(config);
    openPr(1, "OLD-1");
    tasks = [ticket("T-1"), ticket("T-2", "frontend")];
    const acquirer = poller(config);
    await acquirer.tick();

    // The other repository is not affected.
    expect(ran).toEqual(["T-2"]);
    expect(state.skips.list()).toEqual([]);
    const body = queued();
    expect(body.total).toBe(1);
    expect(body.items).toMatchObject([
      {
        kind: "tracker",
        taskKey: "T-1",
        repo: "backend",
        waitingOn: "open-pr-limit",
        blockReason: "Waiting for review: 1 of 1 DevIntern pull requests are open (max_open_prs)",
      },
    ]);
    expect(openPrHoldLines(body.items).at(-1)).toBe(
      "  T-1   backend   Waiting for review: 1 of 1 DevIntern pull requests are open (max_open_prs)",
    );

    state.workerState.markAgentPrClosed("acme/backend", 1);
    limiter.refresh();
    expect(queued().items[0]?.blockReason).toStartWith("Below max_open_prs again");
    await tickUntil(acquirer, () => ran.includes("T-1"));
    expect(ran).toEqual(["T-2", "T-1"]);
    expect(queued().items).toEqual([]);
  });

  test("two ready tickets in one poll do not overshoot a limit of one", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    useLimiter(config);
    const { promise: gate, resolve: finish } = Promise.withResolvers<void>();
    runTask = async (taskKey) => {
      await gate;
      openPr(1, taskKey);
      return true;
    };
    tasks = [ticket("T-1"), ticket("T-2")];
    const acquirer = poller(config);
    const tick = acquirer.tick();
    await Bun.sleep(50);
    expect(ran).toHaveLength(1);
    finish();
    await tick;
    await acquirer.tick();
    expect(ran).toHaveLength(1);
  });

  test("a failed run gives its room back", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    const limiter = useLimiter(config);
    runTask = async () => false;
    tasks = [ticket("T-1")];
    await poller(config).tick();
    expect(ran).toEqual(["T-1"]);
    expect(limiter.holdReason("backend", { kind: "task", taskKey: "T-2" })).toBeNull();
  });

  /** Run T-1 to success with `duringRun` called while it works. */
  const execute = (config: WorkspaceConfig, duringRun: () => void) =>
    createFleetTaskExecutor({
      config,
      workspaceDir,
      skips: state.skips,
      repoManager: new FakeRepoManager(),
      runTask: async () => {
        duringRun();
        return true;
      },
    })("T-1", { key: "T-1", labels: ["backend"], components: [] });

  test("an environment file that becomes unreadable does not fail the finished run", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    const limiter = useLimiter(config);
    openPr(1, "OLD-1");
    expect(limiter.holdReason("backend")).not.toBeNull();
    // A directory cannot be read as a file, not even by root.
    const result = await execute(config, () => mkdirSync(join(workspaceDir, ".env")));
    expect(result).toBe(true);
    expect(lines(warn, "max_open_prs holds nothing: EISDIR")).toHaveLength(1);
    expect(findTaskClaim(workspaceDir, undefined, "T-1")).toBeUndefined();
  });

  test("a run releases its ticket even when the limit's accounting throws", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    const limiter = useLimiter(config);
    const refresh = spyOn(limiter, "refresh").mockImplementation(() => {
      throw new Error("accounting failed");
    });
    await expect(execute(config, () => {})).rejects.toThrow("accounting failed");
    expect(findTaskClaim(workspaceDir, undefined, "T-1")).toBeUndefined();
    refresh.mockRestore();
    expect(await execute(config, () => {})).toBe(true);
  });

  test("a ticket with its own open PR runs again after an edit at the limit", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    useLimiter(config);
    openPr(1, "T-1");
    tasks = [ticket("T-1", "backend", "edited")];
    await poller(config).tick();
    expect(ran).toEqual(["T-1"]);
  });

  test("raising the limit on a reload starts the held ticket", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("", "max_open_prs = 1"));
    const limiter = useLimiter(config);
    openPr(1, "OLD-1");
    tasks = [ticket("T-1")];
    const acquirer = poller(config);
    await acquirer.tick();
    expect(ran).toEqual([]);

    applyWorkspaceConfig(config, parseWorkspaceConfig(TWO_REPOS("", "max_open_prs = 2")));
    limiter.refresh();
    expect(lines(log, "below max_open_prs again")).toHaveLength(1);
    await tickUntil(acquirer, () => ran.length > 0);
    expect(ran).toEqual(["T-1"]);
  });

  test("a ticket that leaves the query leaves the queue", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    useLimiter(config);
    openPr(1, "OLD-1");
    tasks = [ticket("T-1")];
    const acquirer = poller(config);
    await acquirer.tick();
    expect(queued().items).toHaveLength(1);
    tasks = [];
    await acquirer.tick();
    expect(queued().items).toEqual([]);
  });

  test("runs without --create-pr are neither held nor counted", async () => {
    const config = parseWorkspaceConfig(
      TWO_REPOS("max_open_prs = 1").replace('"--create-pr"', '"--no-git"'),
    );
    const limiter = useLimiter(config);
    openPr(1, "OLD-1");
    tasks = [ticket("T-1")];
    await poller(config).tick();
    expect(ran).toEqual(["T-1"]);
    expect(lines(log, "max_open_prs")).toEqual([]);
    limiter.stop();
  });

  test("a task added by a person starts at the limit and counts while it runs", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 2"));
    const limiter = useLimiter(config);
    openPr(1, "OLD-1");
    openPr(2, "OLD-2");
    const store = new InjectedTaskStore(state.dbPath);
    store.enqueue({
      taskKey: "local-add",
      repo: "backend",
      title: "Added by hand",
      body: "Do it.",
      taskFile: join(workspaceDir, "local-add.md"),
      actor: "local:add",
    });
    const whileRunning: Array<string | null> = [];
    const acquirer = buildInjectedTaskAcquirer(
      {
        config,
        workspaceDir,
        skips: state.skips,
        repoManager: new FakeRepoManager(),
        runTask: async (taskKey) => {
          ran.push(taskKey);
          state.workerState.markAgentPrClosed("acme/backend", 1);
          whileRunning.push(limiter.holdReason("backend"));
          return true;
        },
      },
      store,
    );
    await acquirer.tick();
    store.close();
    expect(ran).toHaveLength(1);
    expect(whileRunning[0]).toContain("1 of 2 DevIntern pull requests are open and 1 started run");
  });

  test("worker status shows usage per limited repository", () => {
    openPr(1, "OLD-1");
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      TWO_REPOS("max_open_prs = 1", "", "max_open_prs = 5"),
    );
    const status = readOpenPrLimitStatus(workspaceDir, state.dbPath);
    expect(status).toEqual([
      { repo: "backend", limit: 1, open: 1, holding: true },
      { repo: "frontend", limit: 5, open: 0, holding: false },
    ]);
    expect(openPrLimitLines(status)).toEqual([
      "Open pull requests: backend 1/1 (holding new work), frontend 0/5",
    ]);
    expect(openPrLimitLines([])).toEqual([]);
  });
});

describe("Sentry fixes", () => {
  const SENTRY = `
[[error_monitors]]
id = "prod-errors"
provider = "sentry"
organization = "acme"
project = "api"
repo = "backend"
env = { SENTRY_AUTH_TOKEN = "test-token" }
`;

  test("the monitor sits out its polls at the limit and reads Sentry again after", async () => {
    let reads = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        reads++;
        return Response.json([]);
      },
    });
    try {
      const config = parseWorkspaceConfig(
        TWO_REPOS("max_open_prs = 1") + SENTRY + `base_url = "http://127.0.0.1:${server.port}"\n`,
      );
      useLimiter(config);
      openPr(1, "OLD-1");
      const runtime = createWorkerRuntime(config);
      const { acquirers } = await buildErrorMonitorAcquirers({
        runtime,
        config,
        workspaceDir,
        state,
        repoManager: new FakeRepoManager(),
        supervisor: createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 }),
      });
      const monitor = acquirers[0] as unknown as { tick(): Promise<unknown> };
      await monitor.tick();
      expect(reads).toBe(0);
      state.workerState.markAgentPrClosed("acme/backend", 1);
      await monitor.tick();
      expect(reads).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  test("a second fix found in the same poll is deferred, without a queue row", async () => {
    const config = parseWorkspaceConfig(TWO_REPOS("max_open_prs = 1"));
    const limiter = useLimiter(config);
    const release = limiter.reserve("backend", { kind: "task", taskKey: "/fixes/one.md" });
    let runs = 0;
    const execute = createFleetTaskExecutor(
      {
        config,
        workspaceDir,
        skips: state.skips,
        repoManager: new FakeRepoManager(),
        runTask: async () => {
          runs++;
          return true;
        },
      },
      { repo: "backend", runOrigin: "error_monitor", source: "s", holdAtOpenPrLimit: true },
    );
    const routable = { key: "2", labels: [], components: [] };
    expect(await execute("/fixes/two.md", routable)).toBe("deferred");
    expect(readOpenPrHolds(state.dbPath).tickets).toEqual([]);
    release();
    expect(await execute("/fixes/two.md", routable)).toBe(true);
    expect(runs).toBe(1);
  });
});

describe("automations", () => {
  const automation = (id: string, openPrFlag: boolean) => `
[[automations]]
id = "${id}"
enabled = true
cron = "0 9 * * *"
prompt = "Do the chore."
repo = "backend"
open_pr = ${openPrFlag}
`;

  test("open_pr = true stays due and runs once after a PR closes; open_pr = false runs", async () => {
    const config = parseWorkspaceConfig(
      TWO_REPOS("max_open_prs = 1") + automation("with-pr", true) + automation("no-pr", false),
    );
    useLimiter(config);
    openPr(1, "OLD-1");
    const { automations, estimations } = buildScheduledAcquirers({
      runtime: createWorkerRuntime(config),
      config,
      workspaceDir,
      dbPath: state.dbPath,
      repoManager: new FakeRepoManager(),
      supervisor: createTaskSupervisor({ maxConcurrency: 4, maxConcurrencyPerRepo: 4 }),
    });
    const spawned: string[] = [];
    let now = Date.now();
    const options = (automations as unknown as { options: AutomationAcquirerOptions }).options;
    const spawn: NonNullable<AutomationAcquirerOptions["spawnRun"]> = (item) => {
      spawned.push(item.id);
      return { completion: Promise.resolve(true), terminate: () => {} };
    };
    options.now = () => now;
    options.spawnRun = spawn;
    options.spawnManualRun = spawn;
    options.setTimer = () => 0 as unknown as ReturnType<typeof setTimeout>;
    options.clearTimer = () => {};

    await automations.start();
    const schedules = new AutomationStateStore(state.dbPath);
    try {
      expect(spawned).toEqual([]);
      const due = schedules.get("with-pr")!.nextDueAt;
      now = due + 1;
      await automations.tick();
      expect(spawned).toEqual(["no-pr"]);
      expect(schedules.get("with-pr")!.nextDueAt).toBe(due);

      // Several occurrences pass while it is held.
      now += 3 * 24 * 60 * 60 * 1000;
      await automations.tick();
      expect(spawned.filter((id) => id === "with-pr")).toEqual([]);

      // A person's "Run now" is not held.
      expect(await automations.triggerManual("with-pr")).toMatchObject({ ok: true });
      await Bun.sleep(20);
      expect(spawned.filter((id) => id === "with-pr")).toHaveLength(1);

      state.workerState.markAgentPrClosed("acme/backend", 1);
      await automations.tick();
      await automations.tick();
      await Bun.sleep(20);
      expect(spawned.filter((id) => id === "with-pr")).toHaveLength(2);
      expect(schedules.get("with-pr")!.nextDueAt).toBeGreaterThan(now);
    } finally {
      schedules.close();
      await automations.stop();
      await estimations.stop();
    }
  });
});
