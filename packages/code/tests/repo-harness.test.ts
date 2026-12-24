import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  getWorkerFailover,
  resetWorkerFailover,
  WorkerFailover,
  runHarnessForRecording,
  startWorkerFailover,
} from "../src/lib/worker/failover";
import { harnessRunBlockedUntil } from "../src/lib/worker/harness-block";
import { runWithFailover } from "../src/lib/worker/failover-run";
import { HARNESS_CHAIN_ENV, resolveAgentModel } from "../src/lib/agent/model";
import { automationRunEnv } from "../src/lib/automation/acquirer";
import { spawnAutomationProcess } from "../src/lib/automation/automation-process";
import {
  HARNESS_UNAVAILABLE_EXIT_CODE,
  PROVIDER_BLOCKED_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
} from "../src/lib/worker/usage-limit-protocol";
import { findRepo, parseWorkspaceConfig } from "../src/lib/workspace/config";
import { buildRepoRunEnv, buildTeamTaskEnv } from "../src/lib/workspace/env";
import {
  automationHarnessBlockedUntil,
  sourceHarnessBlockedUntil,
} from "../src/lib/workspace/repo-harness";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { MAX_INJECTED_DEFERRALS } from "../src/lib/workspace/injected-deferral";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { buildInjectedTaskAcquirer } from "../src/lib/workspace/worker-sources";
import { createWorkspaceTaskAcquirer } from "../src/lib/workspace/fleet-executor";
import { openWorkspaceState } from "../src/lib/workspace/state";

/** A repo's or team's own `AGENT_HARNESS` against a `claude-code` worker. */

const CONFIG = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "is:open"

[[teams]]
name = "codex-team"
tracker = "github"
  [teams.env]
  AGENT_HARNESS = "codex"

[[repos]]
name = "own"
remote = "git@github.com:acme/own.git"
  [repos.env]
  AGENT_HARNESS = "opencode"

[[repos]]
name = "chained"
remote = "git@github.com:acme/chained.git"
  [repos.env]
  AGENT_HARNESS = "opencode,claude-code"

[[repos]]
name = "plain"
remote = "git@github.com:acme/plain.git"

[[repos]]
name = "file"
remote = "git@github.com:acme/file.git"
env_file = "env/file.env"

[[routing.rules]]
repo = "plain"
labels = ["plain"]

[[routing.rules]]
repo = "own"
labels = ["own"]
`);

const HOUR = 3_600_000;
let workspaceDir: string;
let savedHarness: string | undefined;

beforeEach(async () => {
  savedHarness = process.env.AGENT_HARNESS;
  process.env.AGENT_HARNESS = "claude-code";
  workspaceDir = mkdtempSync(join(tmpdir(), "repo-harness-"));
  mkdirSync(join(workspaceDir, "env"));
  writeFileSync(
    join(workspaceDir, ".env"),
    "AGENT_HARNESS=claude-code\nAGENT_MODEL=opus\nAGENT_CLI_PATH=/opt/claude\n",
  );
  writeFileSync(
    join(workspaceDir, "env", "file.env"),
    "AGENT_HARNESS=opencode\nAGENT_MODEL=some/model\n",
  );
  await startWorkerFailover({ checkInstalled: false, sandboxName: "none", log: () => {} });
});

afterEach(() => {
  resetWorkerFailover();
  if (savedHarness === undefined) delete process.env.AGENT_HARNESS;
  else process.env.AGENT_HARNESS = savedHarness;
  rmSync(workspaceDir, { recursive: true, force: true });
});

const repo = (name: string) => findRepo(CONFIG, name)!;
const runEnv = (name: string, agentSelection?: { harness: string }) =>
  buildRepoRunEnv(repo(name), undefined, workspaceDir, { agentSelection });

async function spawned(
  env: Record<string, string | undefined>,
  exits: number[] = [0],
  harnessPin?: string,
) {
  const seen: Record<string, string | undefined>[] = [];
  const result = await runWithFailover(
    async (child) => {
      seen.push(child);
      return exits[seen.length - 1] ?? 0;
    },
    env,
    harnessPin ? { harnessPin } : {},
  );
  return { result, seen, harnesses: seen.map((child) => child.AGENT_HARNESS) };
}

function withModelEnv<T>(env: Record<string, string | undefined>, read: () => T): T {
  const keys = ["AGENT_MODEL", "AGENT_HARNESS", HARNESS_CHAIN_ENV];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  const apply = (entries: ReadonlyArray<readonly [string, string | undefined]>) => {
    for (const [key, value] of entries) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(keys.map((key) => [key, env[key]] as const));
  try {
    return read();
  } finally {
    apply(saved);
  }
}

describe("repo AGENT_HARNESS", () => {
  test("runs the repo's harness without the workspace model or CLI path", async () => {
    const { result, seen } = await spawned(runEnv("own"));
    expect(result).toBe("ok");
    expect(seen[0]!.AGENT_HARNESS).toBe("opencode");
    expect(seen[0]![HARNESS_CHAIN_ENV]).toBe("opencode");
    expect(seen[0]!.AGENT_MODEL).toBeUndefined();
    expect(seen[0]!.AGENT_CLI_PATH).toBeUndefined();
  });

  test("keeps the model set by the same layer", async () => {
    const { seen } = await spawned(runEnv("file"));
    expect(seen[0]!.AGENT_HARNESS).toBe("opencode");
    expect(withModelEnv(seen[0]!, () => resolveAgentModel("opencode"))).toBe("some/model");
  });

  test("a team layer counts too", async () => {
    const team = CONFIG.teams[0]!;
    const env = buildTeamTaskEnv(repo("plain"), team, workspaceDir);
    expect((await spawned(env)).harnesses).toEqual(["codex"]);
  });

  test("fails over within the repo chain", async () => {
    const { result, seen, harnesses } = await spawned(runEnv("chained"), [USAGE_LIMIT_EXIT_CODE]);
    expect(result).toBe("ok");
    expect(harnesses).toEqual(["opencode", "claude-code"]);
    // The claude path belongs to the workspace primary, not to this chain.
    expect(seen[1]!.AGENT_CLI_PATH).toBeUndefined();
    expect(getWorkerFailover()!.limitedUntil("opencode")).not.toBeNull();
    expect(runHarnessForRecording(undefined, runEnv("chained"))).toBe("claude-code");
  });

  test("defers a fully limited repo chain instead of using the worker chain", async () => {
    getWorkerFailover()!.setLimit("opencode", Date.now() + HOUR);
    const { result, seen } = await spawned(runEnv("own"));
    expect(result).toBe("deferred");
    expect(seen).toEqual([]);
    expect(harnessRunBlockedUntil(runEnv("own"))).toBeGreaterThan(Date.now());
    expect(getWorkerFailover()!.activeName).toBe("claude-code");
  });

  test("a start failure cools down the repo harness only", async () => {
    const { result } = await spawned(runEnv("own"), [HARNESS_UNAVAILABLE_EXIT_CODE]);
    expect(result).toBe("deferred");
    expect(getWorkerFailover()!.allExhausted()).toBe(false);
    expect((await spawned(runEnv("own"))).seen).toEqual([]);
  });

  test("runs while the worker chain is exhausted", async () => {
    getWorkerFailover()!.setLimit("claude-code", Date.now() + HOUR);
    expect((await spawned(runEnv("own"))).harnesses).toEqual(["opencode"]);
    expect((await spawned(runEnv("plain"))).seen).toEqual([]);
    expect(sourceHarnessBlockedUntil(CONFIG, workspaceDir)).toBeUndefined();
  });

  test("an explicit pin beats the repo value", async () => {
    const env = runEnv("own", { harness: "codex" });
    expect((await spawned(env, [0], "codex")).harnesses).toEqual(["codex"]);
    expect((await spawned(env)).harnesses).toEqual(["claude-code"]);
  });

  test("a repo without an override follows the worker chain unchanged", async () => {
    const env = runEnv("plain");
    const { seen } = await spawned(env);
    expect(seen[0]!.AGENT_HARNESS).toBe("claude-code");
    expect(seen[0]!.AGENT_MODEL).toBe("opus");
    expect(seen[0]!.AGENT_CLI_PATH).toBe("/opt/claude");
    expect(runHarnessForRecording(undefined, env)).toBe("claude-code");
    expect(runHarnessForRecording(undefined, runEnv("own"))).toBe("opencode");
  });
});

describe("polling a source that mixes harness chains", () => {
  test("holds the blocked repo's task without claiming it, then runs it", async () => {
    const state = openWorkspaceState(workspaceDir);
    const logs = spyOn(console, "log");
    const ran: string[] = [];
    const worktrees: string[] = [];
    let changed = true;
    let searches = 0;
    const acquirer = createWorkspaceTaskAcquirer({
      config: CONFIG,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager: {
        ensureBareClone: async () => workspaceDir,
        fetch: async () => {},
        createTaskWorktree: async (_repo, key) => {
          worktrees.push(key);
          return workspaceDir;
        },
        ensureBaseWorktree: async () => workspaceDir,
        ensurePrJobWorktree: async () => workspaceDir,
        removeTaskWorktree: async () => {},
        sweepStaleWorktrees: async () => [],
      },
      detector: {
        source: "test:mixed",
        changesSince: async () => ({ changed, nextCursor: "1" }),
      },
      searchTasks: async () => {
        searches++;
        return {
          tasks: [
            { key: "PLAIN-1", updated: "u1", labels: ["plain"] },
            { key: "OWN-1", updated: "u1", labels: ["own"] },
          ],
        };
      },
      query: "is:open",
      intervalSeconds: 3600,
      runTask: async (key) => {
        ran.push(key);
        return true;
      },
    });
    const logged = (text: string) =>
      logs.mock.calls.filter((call) => String(call[0]).includes(text)).length;

    try {
      getWorkerFailover()!.setLimit("claude-code", Date.now() + HOUR);
      await acquirer.tick();
      expect(ran).toEqual(["OWN-1"]);
      expect(worktrees).toEqual(["OWN-1"]);
      expect(state.workerState.getCursor("test:mixed")?.cursorValue).toBe("1");

      // Quiet ticks: the held task forces no search; a changed source re-lists it silently.
      changed = false;
      await acquirer.tick();
      expect(searches).toBe(1);
      changed = true;
      await acquirer.tick();
      expect(logged("picking up PLAIN-1")).toBe(0);
      expect(logged("PLAIN-1 deferred")).toBe(0);
      expect(logged("PLAIN-1 waits for its agent harness")).toBe(1);

      changed = false;
      getWorkerFailover()!.clearLimit("claude-code");
      await acquirer.tick();
      expect(ran).toEqual(["OWN-1", "PLAIN-1"]);
    } finally {
      logs.mockRestore();
      state.close();
    }
  });
});

describe("an ad-hoc task whose run the provider's network block deferred", () => {
  let clock: number;
  let store: InjectedTaskStore;
  let state: ReturnType<typeof openWorkspaceState>;

  beforeEach(async () => {
    clock = Date.now();
    resetWorkerFailover();
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code",
      now: () => clock,
      log: () => {},
    });
    state = openWorkspaceState(workspaceDir);
    store = new InjectedTaskStore(workspaceDbPath(workspaceDir));
  });

  afterEach(() => {
    store.close();
    state.close();
  });

  /** The worker's own acquirer wiring, with each child replaced by `exitCode`. */
  function acquirer(repoName: string, exitCode: () => number) {
    store.enqueue({
      taskKey: "local-a",
      repo: repoName,
      title: "a",
      body: "",
      taskFile: join(workspaceDir, "a.md"),
    });
    const harnesses: Array<string | undefined> = [];
    const built = buildInjectedTaskAcquirer(
      {
        config: CONFIG,
        workspaceDir,
        skips: state.skips,
        repoManager: {
          ensureBareClone: async () => workspaceDir,
          fetch: async () => {},
          createTaskWorktree: async () => workspaceDir,
          ensureBaseWorktree: async () => workspaceDir,
          ensurePrJobWorktree: async () => workspaceDir,
          removeTaskWorktree: async () => {},
          sweepStaleWorktrees: async () => [],
        },
        runTask: async (_key, _args, options) => {
          const result = await runWithFailover(async (env) => {
            harnesses.push(env.AGENT_HARNESS);
            return exitCode();
          }, options!.env!);
          return result === "ok" ? true : result === "deferred" ? "deferred" : false;
        },
      },
      store,
    );
    return { acquirer: built, harnesses, row: () => store.getByTaskKey("local-a")! };
  }

  test.each([
    ["the worker's chain", "plain", "claude-code"],
    ["the repo's own chain", "own", "opencode"],
  ])("keeps its deferral budget on %s", async (_name, repoName, harness) => {
    let exitCode: number = PROVIDER_BLOCKED_EXIT_CODE;
    const { acquirer: drain, harnesses, row } = acquirer(repoName, () => exitCode);

    for (let i = 0; i <= MAX_INJECTED_DEFERRALS; i++) {
      await drain.tick();
      expect(row()).toMatchObject({ status: "pending", deferCount: 0 });
      clock += HOUR;
    }
    expect(harnesses).toEqual(Array(MAX_INJECTED_DEFERRALS + 1).fill(harness));

    exitCode = 0;
    await drain.tick();
    expect(row().status).toBe("done");
  });

  test("a block on the worker's chain does not excuse a repo's own chain", async () => {
    getWorkerFailover()!.reportProviderBlocked("claude-code");
    const {
      acquirer: drain,
      harnesses,
      row,
    } = acquirer("own", () => HARNESS_UNAVAILABLE_EXIT_CODE);

    await drain.tick();

    expect(harnesses).toEqual(["opencode"]);
    expect(row()).toMatchObject({ status: "pending", deferCount: 1 });
  });
});

describe("a repo harness limit across a worker restart", () => {
  test("stays limited on a harness outside the worker chain", () => {
    const state = openWorkspaceState(workspaceDir);
    const start = () =>
      new WorkerFailover({
        queue: state.queue,
        raw: "claude-code",
        checkInstalled: false,
        log: () => {},
      });
    const first = start();
    const until = first.recordLimit("opencode", { untilMs: Date.now() + HOUR });
    first.stop();

    const second = start();
    try {
      expect(second.limitedUntil("opencode")).toBe(until);
      expect(second.manager.selectFrom(["opencode"])).toBeUndefined();
      expect(second.allExhausted()).toBe(false);
    } finally {
      second.stop();
      state.close();
    }
  });
});

describe("automation on a repo with its own harness", () => {
  const automation = { id: "nightly", repo: "own", prompt: "x", openPr: false };

  test("spawns the repo harness", async () => {
    const run = spawnAutomationProcess(
      process.execPath,
      ["-e", 'process.exit(process.env.AGENT_HARNESS === "opencode" ? 0 : 1)'],
      { cwd: workspaceDir, env: automationRunEnv(automation as never, runEnv("own")) },
    );
    expect(await run.completion).toBe(true);
  });

  test("is gated on the repo chain", async () => {
    const gate = () => automationHarnessBlockedUntil(CONFIG, workspaceDir, automation as never);
    getWorkerFailover()!.setLimit("claude-code", Date.now() + HOUR);
    expect(gate()).toBeNull();
    getWorkerFailover()!.setLimit("opencode", Date.now() + HOUR);
    expect(gate()).toBeGreaterThan(Date.now());
  });

  test("defers on its own harness when the repo chain is limited mid-run", async () => {
    const run = spawnAutomationProcess(
      process.execPath,
      ["-e", `process.exit(${USAGE_LIMIT_EXIT_CODE})`],
      { cwd: workspaceDir, env: runEnv("own") },
    );
    expect(await run.completion).toBe(false);
    expect(run.deferral?.()?.harness).toBe("opencode");
    expect(getWorkerFailover()!.allExhausted()).toBe(false);
  });
});
