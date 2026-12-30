import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  WorkspaceConfigReloader,
  appliedConfigRecorder,
  applyWorkspaceConfig,
  fingerprintConfigFile,
  readAppliedConfigRecord,
  serializeWorkspaceConfig,
} from "../src/lib/workspace/config-reload";
import type { ReloadOutcome } from "../src/lib/workspace/config-reload";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../src/lib/workspace/config";
import type { RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import { createFleetTaskExecutor } from "../src/lib/workspace/fleet-executor";
import {
  resolveFleetAutomations,
  validateReloadedWorkspaceConfig,
} from "../src/lib/workspace/worker-reload";
import { toRoutableTask } from "../src/lib/workspace/router";

const V1 = `
[defaults]
tracker = "markdown"
task_query = "status=todo"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"

[[routing.rules]]
repo = "backend"
labels = ["backend"]
`;

const V2 = `
[defaults]
tracker = "markdown"
task_query = "status=todo"
worker_task_args = "--create-pr --fast"
poll_interval = 15

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"

[[routing.rules]]
repo = "frontend"
labels = ["backend"]

[[automations]]
id = "sweep"
enabled = true
interval = "1h"
prompt = "Tidy up."
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  const dir = join(tmpdir(), `reload-${Date.now()}-${Math.random()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

function writeToml(path: string, text: string): void {
  writeFileSync(path, text);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(20);
  }
}

describe("WorkspaceConfigReloader", () => {
  test("applies edited workspace.toml to the shared config instance", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const reloader = new WorkspaceConfigReloader({ configPath: path, current });

    expect(reloader.reload("test").applied).toBe(false);

    writeToml(path, V2);
    const outcome = reloader.reload("test");
    expect(outcome.applied).toBe(true);
    // The same instance every consumer holds was mutated in place.
    expect(current.repos).toHaveLength(2);
    expect(current.defaults.pollIntervalSeconds).toBe(15);
    expect(current.routing).toHaveLength(1);
    expect(current.routing[0]?.repo).toBe("frontend");
    expect(current.automations.map((automation) => automation.id)).toEqual(["sweep"]);
  });

  test("copies scheduled estimations into the shared config", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(V2);
    next.estimations = [
      {
        id: "groom",
        enabled: true,
        query: "status=todo",
        interval: "1h",
        intervalMs: 3_600_000,
      },
    ];

    applyWorkspaceConfig(current, next);

    expect(current.estimations.map((item) => item.id)).toEqual(["groom"]);
  });

  test("copies live [orchestrator] changes into the shared config", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(`${V1}\n[orchestrator]\nmax_auto_retries = 7\n`);
    expect(current.orchestrator.maxAutoRetries).not.toBe(7);
    applyWorkspaceConfig(current, next);
    expect(current.orchestrator.maxAutoRetries).toBe(7);
  });

  test("copies live team query and fixed-repo changes into the shared config", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(V1);
    next.teams = [
      {
        name: "platform",
        tracker: "jira",
        taskQuery: "project = PLAT",
        repo: "backend",
        env: {},
      },
    ];

    applyWorkspaceConfig(current, next);
    expect(current.teams[0]?.taskQuery).toBe("project = PLAT");
    expect(current.teams[0]?.repo).toBe("backend");
  });

  test("swaps the worker section so [worker] auto_update and restart_on_config_change apply live", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(
      `${V1}\n[worker]\nauto_update = false\nrestart_on_config_change = false\n`,
    );
    expect(current.worker.autoUpdate).toBe(true);
    expect(current.worker.restartOnConfigChange).toBe(true);
    expect(next.worker.autoUpdate).toBe(false);
    expect(next.worker.restartOnConfigChange).toBe(false);

    applyWorkspaceConfig(current, next);

    expect(current.worker.autoUpdate).toBe(false);
    expect(current.worker.restartOnConfigChange).toBe(false);
  });

  test("rejects [worker.schedule] edits without mutating the active config", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const reloader = new WorkspaceConfigReloader({
      configPath: path,
      current,
      validate: (next, active) => {
        if (JSON.stringify(next.worker.schedule) !== JSON.stringify(active.worker.schedule)) {
          throw new Error("[worker.schedule] is startup-only; restart the worker to change it.");
        }
      },
      onError: () => undefined,
    });

    writeToml(path, `${V1}\n[worker.schedule]\nactive = ["22:00-06:00"]\n`);
    const outcome = reloader.reload("schedule edit");

    expect(outcome.applied).toBe(false);
    expect(current.worker.schedule).toBeNull();
    expect(current.worker.autoUpdate).toBe(true);
  });

  test("the production validator rejects [worker.schedule] edits while [worker] auto_update applies live", () => {
    // Exercises the exact validate hook the daemon installs (see
    // runWorkspaceWorker), not a hand-written stand-in.
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const reloader = new WorkspaceConfigReloader({
      configPath: path,
      current,
      validate: (next, active) =>
        validateReloadedWorkspaceConfig(next, active, { multiTeam: false, sourceCount: 1 }),
      onError: () => undefined,
    });

    // Startup-only keys are rejected before the shared config moves.
    writeToml(path, `${V1}\n[worker.schedule]\nactive = ["22:00-06:00"]\n`);
    const outcome = reloader.reload("schedule edit");
    expect(outcome.applied).toBe(false);
    expect(current.worker.schedule).toBeNull();
    expect(current.worker.autoUpdate).toBe(true);

    // The rest of [worker] stays live: auto_update applies without a restart.
    writeToml(path, `${V1}\n[worker]\nauto_update = false\n`);
    expect(reloader.reload("auto_update edit").applied).toBe(true);
    expect(current.worker.autoUpdate).toBe(false);
    expect(current.worker.schedule).toBeNull();
  });

  test("rejects runtime-incompatible changes before mutating active config", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V2);
    const current = parseWorkspaceConfig(V1);
    const errors: string[] = [];
    const reloader = new WorkspaceConfigReloader({
      configPath: path,
      current,
      validate: () => {
        throw new Error("tracker is startup-only");
      },
      onError: (message) => errors.push(message),
    });

    expect(reloader.reload("test").applied).toBe(false);
    expect(current.defaults.pollIntervalSeconds).toBe(60);
    expect(errors[0]).toContain("tracker is startup-only");
  });

  test("keeps the last good config when a reload produces invalid TOML", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V2);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const errors: string[] = [];
    const reloader = new WorkspaceConfigReloader({
      configPath: path,
      current,
      onError: (message) => errors.push(message),
    });

    writeToml(path, "[[repos]\nname = broken");
    const outcome = reloader.reload("mid-edit save");

    expect(outcome.applied).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Failed to reload workspace config (mid-edit save)");
    expect(errors[0]).toContain(path);
    // Still serving the previous configuration.
    expect(current.repos).toHaveLength(2);
    expect(current.defaults.pollIntervalSeconds).toBe(15);
  });

  test("keeps the last good config on semantic errors and surfaces them", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V2);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const errors: string[] = [];
    const reloader = new WorkspaceConfigReloader({
      configPath: path,
      current,
      onError: (message) => errors.push(message),
    });

    writeToml(
      path,
      `${V2}\n[[repos]]\nname = "frontend"\nremote = "git@github.com:acme/other.git"\n`,
    );
    const outcome = reloader.reload("bad edit");

    expect(outcome.applied).toBe(false);
    expect(errors.join("\n")).toContain("Duplicate repo name");
    expect(current.repos).toHaveLength(2);
  });

  test("treats rewriting identical content as a no-op", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V2);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const reloader = new WorkspaceConfigReloader({ configPath: path, current });

    writeToml(path, V2);
    const outcome = reloader.reload("identical rewrite");
    expect(outcome.applied).toBe(false);
    expect(outcome.unchanged).toBe(true);
  });

  test("serializations of equal configs match regardless of parse instance", () => {
    const first = parseWorkspaceConfig(V2);
    const second = parseWorkspaceConfig(V2);
    expect(serializeWorkspaceConfig(first)).toBe(serializeWorkspaceConfig(second));
    expect(serializeWorkspaceConfig(first)).not.toBe(
      serializeWorkspaceConfig(parseWorkspaceConfig(V1)),
    );
  });

  test("coalesces rapid successive edits into one reload", async () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    let loads = 0;
    const reloader = new WorkspaceConfigReloader({
      configPath: path,
      current,
      debounceMs: 25,
      load: (p) => {
        loads += 1;
        return parseWorkspaceConfig(readFileSync(p, "utf8"));
      },
    });

    reloader.scheduleReload("edit 1");
    await sleep(5);
    reloader.scheduleReload("edit 2");
    reloader.scheduleReload("edit 3");
    expect(loads).toBe(0);

    await waitFor(() => loads === 1);
    await sleep(50);
    expect(loads).toBe(1);
  });

  test("watches the file and applies edits while running; SIGHUP still works after stopping", async () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const reloader = new WorkspaceConfigReloader({
      configPath: path,
      current,
      debounceMs: 20,
    });

    reloader.start();

    // Automatic file watching: an edit applies within the debounce window.
    writeToml(path, V2);
    await waitFor(() => current.defaults.pollIntervalSeconds === 15);
    expect(current.repos).toHaveLength(2);
    expect(current.automations).toHaveLength(1);

    // Stop() tears down the watcher but the daemon-lifetime SIGHUP fallback
    // keeps working for manual reloads.
    reloader.stop();
    writeToml(path, V1);
    process.kill(process.pid, "SIGHUP");
    await waitFor(() => current.defaults.pollIntervalSeconds === 60);
    expect(current.repos).toHaveLength(2);
    expect(current.automations).toHaveLength(0);
  });
});

describe("validateReloadedWorkspaceConfig", () => {
  // Startup-only keys must be rejected with the active config untouched;
  // these cases exercise the production validator directly (the reloader
  // tests above only cover [worker.schedule] and live-applied auto_update).
  const startupOnlyContext = { multiTeam: false, sourceCount: 1 };

  test("rejects a [defaults] tracker change without mutating the active config", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(V1.replace('tracker = "markdown"', 'tracker = "jira"'));
    expect(() => validateReloadedWorkspaceConfig(next, current, startupOnlyContext)).toThrow(
      "[defaults].tracker is startup-only",
    );
    expect(current.defaults.tracker).toBe("markdown");
  });

  test("rejects team identity changes without mutating the active config", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(V1);
    next.teams = [
      { name: "platform", tracker: "jira", taskQuery: "project = PLAT", repo: "backend", env: {} },
    ];
    expect(() =>
      validateReloadedWorkspaceConfig(next, current, { multiTeam: true, sourceCount: 1 }),
    ).toThrow("Team names, trackers, env_file, and inline env are startup-only");
    expect(current.teams).toHaveLength(0);
  });

  test("rejects [[error_monitors]] additions without mutating the active config", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(
      `${V1}\n[[error_monitors]]\nid = "sentry-prod"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "backend"\n`,
    );
    expect(() => validateReloadedWorkspaceConfig(next, current, startupOnlyContext)).toThrow(
      "[[error_monitors]] is startup-only",
    );
    expect(current.errorMonitors).toHaveLength(0);
  });

  test("rejects [workspace] dashboard edits without mutating the active config", () => {
    const current = parseWorkspaceConfig(V1);
    const next = parseWorkspaceConfig(`${V1}\n[workspace]\ndashboard = false\n`);
    expect(() => validateReloadedWorkspaceConfig(next, current, startupOnlyContext)).toThrow(
      "[workspace].dashboard and dashboard_port are startup-only",
    );
    expect(current.workspace.dashboard).toBe(true);
  });

  test("rejects a task_query no change detector can serve; allows it once one exists", () => {
    const current = parseWorkspaceConfig(V1.replace('task_query = "status=todo"\n', ""));
    const next = parseWorkspaceConfig(V1);
    expect(() =>
      validateReloadedWorkspaceConfig(next, current, { multiTeam: false, sourceCount: 0 }),
    ).toThrow("task_query cannot be enabled live");
    expect(current.defaults.taskQuery).toBeUndefined();

    // With a running detector the same edit is a normal live change.
    expect(() =>
      validateReloadedWorkspaceConfig(next, current, { multiTeam: false, sourceCount: 1 }),
    ).not.toThrow();
  });
});

describe("resolveFleetAutomations", () => {
  test("requires repo targeting once the fleet has multiple repos", () => {
    const withProblem = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[[repos]]
name = "one"
remote = "git@github.com:acme/one.git"

[[repos]]
name = "two"
remote = "git@github.com:acme/two.git"

[[automations]]
id = "loose"
enabled = true
interval = "1h"
prompt = "p"
`);
    const result = resolveFleetAutomations(withProblem);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain('"loose"');
    expect(result.problems[0]).toContain("must set repo");
    expect(result.automations).toHaveLength(0);

    // A single-repo workspace implies its only checkout.
    const single = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[[repos]]
name = "only"
remote = "git@github.com:acme/only.git"

[[automations]]
id = "implicit"
enabled = true
interval = "1h"
prompt = "p"
`);
    const okResult = resolveFleetAutomations(single);
    expect(okResult.problems).toHaveLength(0);
    expect(okResult.automations).toHaveLength(1);
  });
});

describe("createFleetTaskExecutor with live-reloaded config", () => {
  class StubRepoManager implements RepoManagerLike {
    worktrees: string[] = [];
    constructor(private root: string) {}
    async ensureBareClone(): Promise<string> {
      return this.root;
    }
    async fetch(): Promise<void> {}
    async ensureBaseWorktree(repo: RepoConfig): Promise<string> {
      return join(this.root, "worktrees", repo.name, "base");
    }
    async ensurePrJobWorktree(repo: RepoConfig): Promise<string> {
      return join(this.root, "worktrees", repo.name, "pr-jobs");
    }
    async createTaskWorktree(repo: RepoConfig, taskKey: string): Promise<string> {
      const path = join(this.root, "worktrees", repo.name, taskKey.toLowerCase());
      this.worktrees.push(path);
      return path;
    }
    async removeTaskWorktree(_repoName: string, worktreePath: string): Promise<void> {
      rmSync(worktreePath, { recursive: true, force: true });
    }
    async sweepStaleWorktrees(): Promise<string[]> {
      return [];
    }
  }

  test("routes subsequent tasks through updated rules, args, and env", async () => {
    const root = freshDir();
    const config: WorkspaceConfig = parseWorkspaceConfig(
      V2.replace(/\n\[\[automations\]\][\s\S]*$/, "\n"),
    );
    const repoManager = new StubRepoManager(root);
    const runs: Array<{ args: string[]; cwd: string; env: Record<string, string | undefined> }> =
      [];
    const executor = createFleetTaskExecutor({
      config,
      workspaceDir: root,
      skips: { record() {} } as unknown as import("../src/lib/workspace/state").RoutingSkipStore,
      repoManager,
      runTask: async (_taskKey, args, opts) => {
        runs.push({ args, cwd: opts.cwd, env: opts.env });
        return true;
      },
    });

    const routable = toRoutableTask({ key: "PROJ-12", components: [], labels: ["backend"] });

    // V2's rule sends the "backend" label to frontend.
    let ok = await executor("PROJ-12", routable);
    expect(ok).toBe(true);
    expect(runs.at(-1)?.cwd).toContain(join("worktrees", "frontend"));
    expect(runs.at(-1)?.args).toEqual(["--create-pr", "--fast"]);

    // Simulate a live reload flipping routing back to backend.
    const next: WorkspaceConfig = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"
task_query = "status=todo"
worker_task_args = "--create-pr --auto-review"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"

[[routing.rules]]
repo = "backend"
labels = ["backend"]
`);
    applyWorkspaceConfig(config, next);

    ok = await executor("PROJ-12", routable);
    expect(ok).toBe(true);
    expect(runs.at(-1)?.cwd).toContain(join("worktrees", "backend"));
    expect(runs.at(-1)?.args).toEqual(["--create-pr", "--auto-review"]);
    // Per-repo env follows the reloaded repo definitions too.
    expect(Object.keys(runs.at(-1)?.env ?? {})).toContain("GITHUB_REPO");
  });
});

describe("applied-config record", () => {
  function reloaderFor(dir: string, path: string, outcomes: ReloadOutcome[] = []) {
    const current: WorkspaceConfig = parseWorkspaceConfig(readFileSync(path, "utf8"));
    const record = appliedConfigRecorder(dir, path);
    return new WorkspaceConfigReloader({
      configPath: path,
      current,
      validate: (next, active) => {
        if (next.defaults.tracker !== active.defaults.tracker) {
          throw new Error("[defaults].tracker is startup-only; restart the worker to change it.");
        }
      },
      onError: () => undefined,
      onOutcome: (outcome) => {
        outcomes.push(outcome);
        record(outcome);
      },
    });
  }

  test("records the applied file version, including no-op and applied reloads", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const outcomes: ReloadOutcome[] = [];
    const reloader = reloaderFor(dir, path, outcomes);

    reloader.reload("worker started");
    expect(outcomes[0]).toEqual({ applied: false, unchanged: true });
    const first = readAppliedConfigRecord(dir);
    expect(first?.pid).toBe(process.pid);
    expect(first?.contentHash).toBe(fingerprintConfigFile(path)?.contentHash);

    writeToml(path, V2);
    reloader.reload("file change");
    expect(outcomes[1]).toEqual({ applied: true });
    const second = readAppliedConfigRecord(dir);
    expect(second?.contentHash).toBe(fingerprintConfigFile(path)?.contentHash);
    expect(second?.contentHash).not.toBe(first?.contentHash);
    expect(second?.rejection).toBeUndefined();
  });

  test("a rejected reload keeps the applied version and records the reason", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const outcomes: ReloadOutcome[] = [];
    const reloader = reloaderFor(dir, path, outcomes);
    reloader.reload("worker started");
    const applied = readAppliedConfigRecord(dir);

    // A routing edit saved together with a startup-only change is rejected whole.
    writeToml(path, V2.replace('tracker = "markdown"', 'tracker = "jira"'));
    reloader.reload("file change");
    expect(outcomes[1]?.applied).toBe(false);
    expect(outcomes[1]?.error).toContain("[defaults].tracker is startup-only");
    const record = readAppliedConfigRecord(dir);
    expect(record?.contentHash).toBe(applied?.contentHash);
    expect(record?.rejection?.reason).toContain("[defaults].tracker is startup-only");
    expect(record?.rejection?.contentHash).toBe(fingerprintConfigFile(path)?.contentHash);

    // Reverting the startup-only key applies the edit and clears the rejection.
    writeToml(path, V2);
    reloader.reload("file change");
    expect(readAppliedConfigRecord(dir)?.rejection).toBeUndefined();
  });

  test("a parse failure is recorded as a rejection", () => {
    const dir = freshDir();
    const path = join(dir, "workspace.toml");
    writeToml(path, V1);
    const reloader = reloaderFor(dir, path);
    reloader.reload("worker started");
    writeToml(path, `${V1}\n[[repos]\n`);
    const outcome = reloader.reload("file change");
    expect(outcome.applied).toBe(false);
    expect(outcome.error).toBeString();
    expect(readAppliedConfigRecord(dir)?.rejection?.reason).toBe(outcome.error);
  });

  test("a malformed record reads as absent", () => {
    const dir = freshDir();
    writeFileSync(join(dir, ".worker.config-state.json"), "{not json");
    expect(readAppliedConfigRecord(dir)).toBeNull();
    writeFileSync(join(dir, ".worker.config-state.json"), JSON.stringify({ pid: "x" }));
    expect(readAppliedConfigRecord(dir)).toBeNull();
  });
});
