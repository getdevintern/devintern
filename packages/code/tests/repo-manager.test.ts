import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "os";

import { LockManager } from "../src/lib/lock-manager";
import { checkoutLockFileName, checkoutLocksDir } from "../src/lib/task/ticket-lock";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import type { RepoConfig, TeamConfig } from "../src/lib/workspace/config";
import { warnOnPushAuthIssues } from "../src/lib/workspace/worker-startup";
import { buildRepoRunEnv, buildTeamTaskEnv } from "../src/lib/workspace/env";
import { RepoManager, taskWorktreePrefix } from "../src/lib/workspace/repo-manager";
import { Utils } from "../src/lib/utils";
import {
  DEFERRED_KEEP_PREFIX,
  markWorktreeKept,
  worktreeKeepReason,
} from "../src/lib/utils/worktree-keep";

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, encoding: "utf8" }).trim();
}

describe("RepoManager", () => {
  let rootDir: string;
  let originDir: string;
  let workspaceDir: string;
  let manager: RepoManager;
  let repo: RepoConfig;

  beforeEach(() => {
    rootDir = join(tmpdir(), `repo-mgr-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    originDir = join(rootDir, "origin");
    workspaceDir = join(rootDir, "workspace");
    mkdirSync(originDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    git(originDir, "init -b main");
    git(originDir, 'config user.name "Fixture User"');
    git(originDir, 'config user.email "fixture@example.com"');
    writeFileSync(join(originDir, "README.md"), "# Fixture\n");
    git(originDir, "add .");
    git(originDir, 'commit -m "Initial commit"');

    manager = new RepoManager(workspaceDir);
    repo = {
      name: "backend",
      remote: `file://${originDir}`,
      defaultBranch: "main",
      env: {},
    };
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("ensureBareClone creates a fetch-ready bare clone", async () => {
    const clonePath = await manager.ensureBareClone(repo);

    expect(clonePath).toBe(join(workspaceDir, "repos", "backend.git"));
    expect(git(clonePath, "rev-parse --is-bare-repository")).toBe("true");
    // The fetch refspec must exist, or `git fetch` never updates origin/*.
    expect(git(clonePath, "config remote.origin.fetch")).toBe(
      "+refs/heads/*:refs/remotes/origin/*",
    );
    expect(git(clonePath, "rev-parse origin/main")).toBe(git(originDir, "rev-parse main"));

    // Idempotent.
    expect(await manager.ensureBareClone(repo)).toBe(clonePath);
  });

  test("fetch updates refs/remotes/origin/* after new upstream commits", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    writeFileSync(join(originDir, "new.txt"), "new content\n");
    git(originDir, "add .");
    git(originDir, 'commit -m "Second commit"');

    await manager.fetch(repo.name);

    expect(git(clonePath, "rev-parse origin/main")).toBe(git(originDir, "rev-parse main"));
  });

  test("maintenance after a fetch leaves a half-created worktree registration alone", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    // A clone made before the setting existed gets it on its next use.
    git(clonePath, "config --unset maintenance.worktree-prune.auto");
    await manager.ensureBareClone(repo);
    // Run the maintenance inside the fetch instead of detached from it.
    git(clonePath, "config maintenance.autoDetach false");
    // What `git worktree add` has on disk before it writes its files.
    const unfinished = join(clonePath, "worktrees", "unfinished");
    mkdirSync(unfinished, { recursive: true });

    await manager.fetch(repo.name);

    expect(existsSync(unfinished)).toBe(true);
  });

  test("ensureBareClone applies a changed remote URL to an existing clone", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    const nextOrigin = join(rootDir, "next-origin");
    mkdirSync(nextOrigin);
    git(nextOrigin, "init -b main");

    await manager.ensureBareClone({ ...repo, remote: `file://${nextOrigin}` });

    expect(git(clonePath, "remote get-url origin")).toBe(`file://${nextOrigin}`);
  });

  test("task worktrees are detached at origin/<branch> and see the origin remote", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-42");

    expect(worktree).toContain(join(workspaceDir, "worktrees", "backend"));
    expect(existsSync(join(worktree, "README.md"))).toBe(true);
    expect(git(worktree, "rev-parse HEAD")).toBe(git(originDir, "rev-parse main"));
    // detectRepository contract: the worktree resolves the origin remote URL.
    expect(git(worktree, "remote get-url origin")).toBe(`file://${originDir}`);

    // Two runs for the same task never collide.
    const second = await manager.createTaskWorktree(repo, "BACK-42");
    expect(second).not.toBe(worktree);

    await manager.removeTaskWorktree(repo.name, worktree);
    await manager.removeTaskWorktree(repo.name, second);
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(second)).toBe(false);
  });

  test("concurrent duplicate task runs get distinct worktrees", async () => {
    await manager.ensureBareClone(repo);

    const [first, second] = await Promise.all([
      manager.createTaskWorktree(repo, "BACK-42"),
      manager.createTaskWorktree(repo, "BACK-42"),
    ]);

    expect(first).not.toBe(second);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
    await Promise.all([
      manager.removeTaskWorktree(repo.name, first),
      manager.removeTaskWorktree(repo.name, second),
    ]);
  });

  test("a path-shaped task key gets a short worktree name that prune and reuse still match", async () => {
    const deep = `/home/user/${"deep-dir/".repeat(33)}error-fixes`;
    const keyA = `${deep}/sentry-a.md`;
    const keyB = `${deep}/sentry-b.md`;
    expect(keyA.length).toBeGreaterThan(290);

    await manager.ensureBareClone(repo);
    const a1 = await manager.createTaskWorktree(repo, keyA);
    const a2 = await manager.createTaskWorktree(repo, keyA);
    const b = await manager.createTaskWorktree(repo, keyB);
    expect(basename(a1).length).toBeLessThanOrEqual(200);
    expect(basename(a1).length + "-kept-".length + 50).toBeLessThan(255);
    expect(existsSync(a1)).toBe(true);
    expect(taskWorktreePrefix(keyA)).not.toBe(taskWorktreePrefix(keyB));
    expect(taskWorktreePrefix(keyA)).toBe(taskWorktreePrefix(keyA));
    expect(taskWorktreePrefix("BACK-42")).toBe("back-42");

    // Reuse of a recorded path for the same key.
    await manager.removeTaskWorktree(repo.name, a2);
    const reused = await manager.createTaskWorktree(repo, keyA, { reusePath: a2 });
    expect(reused).toBe(a2);

    const removed = await manager.pruneTaskWorktrees(repo.name, keyA, { keep: 1 });
    expect(removed).toHaveLength(1);
    expect(existsSync(removed[0]!)).toBe(false);
    expect(existsSync(b)).toBe(true);
  });

  test("pruneTaskWorktrees keeps the newest debug worktrees of one task only", async () => {
    await manager.ensureBareClone(repo);
    const created: string[] = [];
    for (let i = 0; i < 4; i++) {
      created.push(await manager.createTaskWorktree(repo, "BACK-7"));
      await Bun.sleep(2);
    }
    // Different task whose key shares a prefix, a run still owning a worktree,
    // and a worktree holding unsaved work are never pruned.
    const other = await manager.createTaskWorktree(repo, "BACK-70");
    const longer = await manager.createTaskWorktree(repo, "back-7-x");
    expect(await markWorktreeKept(created[0]!, "push failed")).toBe(true);
    const inUse = new Set([created[1]!]);

    const removed = await manager.pruneTaskWorktrees(repo.name, "BACK-7", { keep: 1, inUse });

    expect(removed).toEqual([created[2]!]);
    expect(existsSync(created[0]!)).toBe(true);
    expect(existsSync(created[1]!)).toBe(true);
    expect(existsSync(created[2]!)).toBe(false);
    expect(existsSync(created[3]!)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(longer)).toBe(true);
  });

  test("pruneTaskWorktrees keeps a worktree a live run holds the checkout lock on", async () => {
    await manager.ensureBareClone(repo);
    const created: string[] = [];
    for (let i = 0; i < 3; i++) {
      created.push(await manager.createTaskWorktree(repo, "LOCK-7"));
      await Bun.sleep(2);
    }
    const lock = new LockManager(checkoutLocksDir(workspaceDir), checkoutLockFileName(created[0]!));
    expect(lock.acquire().success).toBe(true);
    try {
      const removed = await manager.pruneTaskWorktrees(repo.name, "LOCK-7", { keep: 1 });

      expect(removed).toEqual([created[1]!]);
      expect(existsSync(created[0]!)).toBe(true);
      expect(existsSync(created[1]!)).toBe(false);
      expect(existsSync(created[2]!)).toBe(true);
    } finally {
      lock.release();
    }
  });

  test("sweepStaleWorktrees keeps a deferred worktree a live run is using", async () => {
    await manager.ensureBareClone(repo);
    await manager.ensureBaseWorktree(repo);
    const kept = await manager.createTaskWorktree(repo, "BUSY-1");
    git(kept, "checkout -q -b feature/work");
    expect(
      await markWorktreeKept(kept, `${DEFERRED_KEEP_PREFIX}hook rejected the WIP commit`),
    ).toBe(true);
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(kept, oldTime, oldTime);
    const lock = new LockManager(checkoutLocksDir(workspaceDir), checkoutLockFileName(kept));
    expect(lock.acquire().success).toBe(true);
    try {
      expect(await manager.sweepStaleWorktrees(repo.name, 7)).toEqual([]);
      expect(existsSync(kept)).toBe(true);
      expect(await worktreeKeepReason(kept)).toStartWith(DEFERRED_KEEP_PREFIX);
    } finally {
      lock.release();
    }
  });

  test("task worktrees automatically isolate hooks from the bare clone", async () => {
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-50");

    const worktreeGitDir = git(worktree, "rev-parse --absolute-git-dir");
    expect(git(worktree, "config core.hooksPath")).toBe(join(worktreeGitDir, "hooks"));
    expect(existsSync(join(worktreeGitDir, "hooks"))).toBe(true);
    expect(git(worktree, "config --show-origin --get core.hooksPath")).toContain("config.worktree");

    await manager.removeTaskWorktree(repo.name, worktree);
  });
  test("per-worktree config keeps worktrees from a bare clone non-bare", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-43");

    await Utils.isolateWorktreeHooks(worktree);

    expect(git(clonePath, "rev-parse --is-bare-repository")).toBe("true");
    expect(git(worktree, "rev-parse --is-bare-repository")).toBe("false");
    expect(git(worktree, "rev-parse --is-inside-work-tree")).toBe("true");
    expect(git(worktree, "config --show-origin --get core.hooksPath")).toContain("config.worktree");
  });

  test("ensureBareClone repairs an existing unsafe worktree-config layout", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "BACK-44");
    const sharedConfig = join(clonePath, "config");

    git(clonePath, `config --file ${sharedConfig} core.bare true`);
    git(clonePath, `config --file ${sharedConfig} extensions.worktreeConfig true`);
    expect(git(worktree, "rev-parse --is-bare-repository")).toBe("true");

    await manager.ensureBareClone(repo);

    expect(git(clonePath, "rev-parse --is-bare-repository")).toBe("true");
    expect(git(worktree, "rev-parse --is-bare-repository")).toBe("false");
    expect(git(worktree, "rev-parse --is-inside-work-tree")).toBe("true");
  });

  test("ensureBareClone and task worktrees skip shared-config writes once configured", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    // Another writer (a concurrent task's `git push -u`, or a sandbox's
    // deny-write placeholder) holds the shared config lock. Git fails any
    // write immediately, so a steady-state task start must not write.
    const lockPath = join(clonePath, "config.lock");
    writeFileSync(lockPath, "");
    try {
      await manager.ensureBareClone(repo);
      const worktree = await manager.createTaskWorktree(repo, "BACK-60");
      expect(git(worktree, "config --show-origin --get core.hooksPath")).toContain(
        "config.worktree",
      );
    } finally {
      rmSync(lockPath, { force: true });
    }
  });

  test("a needed shared-config write retries until a transient lock clears", async () => {
    const clonePath = await manager.ensureBareClone(repo);
    git(clonePath, "config --unset extensions.worktreeConfig");
    const lockPath = join(clonePath, "config.lock");
    writeFileSync(lockPath, "");
    // Release the lock only after a write has actually lost the race, so the
    // test needs a retry rather than depending on git's timing.
    const original = Utils.executeGitCommand;
    let lockFailures = 0;
    const spy = spyOn(Utils, "executeGitCommand").mockImplementation(async (args, options) => {
      const result = await original(args, options);
      if (!result.success && /could not lock config file/.test(result.error ?? "")) {
        lockFailures++;
        rmSync(lockPath, { force: true });
      }
      return result;
    });
    try {
      await manager.ensureBareClone(repo);
    } finally {
      spy.mockRestore();
      rmSync(lockPath, { force: true });
    }
    expect(lockFailures).toBe(1);
    expect(git(clonePath, "config --get extensions.worktreeConfig")).toBe("true");
  });

  test("clone and fetch carry the repo's own code-host credentials", async () => {
    const perRepo: RepoConfig = { ...repo, env: { GITHUB_TOKEN: "per-repo-token" } };
    const seen: Array<{ args: string[]; token?: string }> = [];
    const original = Utils.executeGitCommand;
    const spy = spyOn(Utils, "executeGitCommand").mockImplementation(async (args, options) => {
      seen.push({ args, token: options?.env?.GITHUB_TOKEN });
      return original(args, options);
    });
    try {
      await manager.ensureBareClone(perRepo);
      await manager.fetch(perRepo.name);
    } finally {
      spy.mockRestore();
    }
    const network = seen.filter(({ args }) => args[0] === "clone" || args[0] === "fetch");
    expect(network.map(({ args }) => args[0])).toEqual(["clone", "fetch", "fetch"]);
    for (const call of network) expect(call.token).toBe("per-repo-token");
  });

  test.each([
    ["a task the team polled", "task"],
    ["a repo run borrowing the team", "repo-run"],
  ])("clone and fetch for %s carry a token only its team env_file has", async (_name, kind) => {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, "platform.env"), "GITHUB_TOKEN=team-token\n");
    const team: TeamConfig = {
      name: "platform",
      tracker: "jira",
      taskQuery: "project = PLAT",
      envFile: "platform.env",
      env: {},
      repo: repo.name,
    } as TeamConfig;
    const options = { processEnv: {} };
    const runEnv =
      kind === "task"
        ? buildTeamTaskEnv(repo, team, workspaceDir, options)
        : buildRepoRunEnv(repo, team, workspaceDir, options);
    const seen: Array<{ args: string[]; token?: string }> = [];
    const original = Utils.executeGitCommand;
    const spy = spyOn(Utils, "executeGitCommand").mockImplementation(async (args, options) => {
      seen.push({ args, token: options?.env?.GITHUB_TOKEN });
      return original(args, options);
    });
    try {
      await manager.ensureBareClone(repo, { runEnv });
      await manager.fetch(repo.name, { runEnv });
      const network = seen.filter(({ args }) => args[0] === "clone" || args[0] === "fetch");
      expect(network.map(({ args, token }) => [args[0], token])).toEqual([
        ["clone", "team-token"],
        ["fetch", "team-token"],
        ["fetch", "team-token"],
      ]);
      // The team's token belongs to that run only.
      seen.length = 0;
      await manager.fetch(repo.name);
      expect(seen.map(({ token }) => token)).toEqual([undefined]);
    } finally {
      spy.mockRestore();
    }
  });

  test("the startup push probe clones and probes with a routing team's token", async () => {
    writeFileSync(join(workspaceDir, "platform.env"), "GITHUB_TOKEN=team-token\n");
    const configPath = join(workspaceDir, "workspace.toml");
    writeFileSync(
      configPath,
      `[defaults]
tracker = "jira"

[[teams]]
name = "platform"
tracker = "jira"
task_query = "project = PLAT"
env_file = "platform.env"
repo = "private"

[[repos]]
name = "private"
remote = "https://github.com/acme/private.git"
`,
    );
    const cloneTokens: Array<string | undefined> = [];
    const pushTokens: Array<string | undefined> = [];
    const spy = spyOn(Utils, "executeGitCommand").mockImplementation(async (args, options) => {
      if (args[0] === "push") pushTokens.push(options?.env?.GITHUB_TOKEN);
      return { success: true, output: "" };
    });
    try {
      await warnOnPushAuthIssues(loadWorkspaceConfig(configPath), workspaceDir, {
        ensureBareClone: async (
          _repo: RepoConfig,
          options?: { runEnv?: Record<string, string | undefined> },
        ) => {
          cloneTokens.push(options?.runEnv?.GITHUB_TOKEN);
          return workspaceDir;
        },
      } as unknown as Parameters<typeof warnOnPushAuthIssues>[2]);
    } finally {
      spy.mockRestore();
    }
    expect(cloneTokens).toEqual(["team-token"]);
    expect(pushTokens).toEqual(["team-token"]);
  });

  test("resolveDefaultBranch falls back to origin/HEAD when unset in config", async () => {
    await manager.ensureBareClone(repo);
    const noBranchConfigured: RepoConfig = { ...repo, defaultBranch: undefined };
    expect(await manager.resolveDefaultBranch(noBranchConfigured)).toBe("main");
  });

  test("ensureBaseWorktree creates one persistent checkout and reuses it", async () => {
    await manager.ensureBareClone(repo);
    const base = await manager.ensureBaseWorktree(repo);
    expect(base).toBe(join(workspaceDir, "worktrees", "backend", "base"));
    expect(existsSync(join(base, "README.md"))).toBe(true);
    expect(await manager.ensureBaseWorktree(repo)).toBe(base);
  });

  test("ensureBaseWorktree resets a reused checkout to the fetched default branch", async () => {
    await manager.ensureBareClone(repo);
    const base = await manager.ensureBaseWorktree(repo);

    // Simulate an automation that left the shared checkout on its own branch.
    // The bare clone has no identity of its own (CI has no global one), so the
    // fixture commit passes it explicitly.
    git(base, "checkout -b feature/stale");
    writeFileSync(join(base, "stale.txt"), "stale work\n");
    git(base, "add .");
    git(
      base,
      '-c user.name="Fixture User" -c user.email="fixture@example.com" commit -m "stale feature work"',
    );
    const staleHead = git(base, "rev-parse HEAD");

    // Upstream moves on while the checkout is stale.
    writeFileSync(join(originDir, "next.txt"), "next\n");
    git(originDir, "add .");
    git(originDir, 'commit -m "Next upstream commit"');
    await manager.fetch(repo.name);

    expect(await manager.ensureBaseWorktree(repo)).toBe(base);
    // Detached at the fetched default branch, not on the previous feature
    // branch and not on the pre-fetch commit.
    expect(git(base, "rev-parse --abbrev-ref HEAD")).toBe("HEAD");
    expect(git(base, "rev-parse HEAD")).toBe(git(originDir, "rev-parse main"));
    expect(existsSync(join(base, "README.md"))).toBe(true);
    expect(existsSync(join(base, "next.txt"))).toBe(true);
    // Tracked files from the stale feature branch are gone.
    expect(existsSync(join(base, "stale.txt"))).toBe(false);
    // The branch the previous run created is left intact for its own PR.
    expect(git(base, "rev-parse feature/stale")).toBe(staleHead);
  });

  test("sweepStaleWorktrees removes old task worktrees but never the base", async () => {
    await manager.ensureBareClone(repo);
    const base = await manager.ensureBaseWorktree(repo);
    const stale = await manager.createTaskWorktree(repo, "OLD-1");
    const fresh = await manager.createTaskWorktree(repo, "NEW-1");

    // Age the stale worktree past the TTL.
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(stale, oldTime, oldTime);
    utimesSync(base, oldTime, oldTime);

    const removed = await manager.sweepStaleWorktrees(repo.name, 7);

    expect(removed).toEqual([stale]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(base)).toBe(true);
  });

  test("sweepStaleWorktrees never removes base-alt checkouts but sweeps base-kept ones", async () => {
    await manager.ensureBareClone(repo);
    const dir = manager.repoWorktreesDir(repo.name);
    const add = (name: string): string => {
      const path = join(dir, name);
      execSync(`git worktree add --detach "${path}" origin/main`, {
        cwd: manager.bareClonePath(repo.name),
      });
      return path;
    };
    const persistent = ["base-alt", "base-alt-2", "base-alt-13"].map(add);
    const setAside = add("base-kept-1-abc");
    writeFileSync(join(persistent[0]!, "wip.txt"), "running automation\n");
    const oldTime = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    for (const path of [...persistent, setAside]) utimesSync(path, oldTime, oldTime);

    expect(await manager.sweepStaleWorktrees(repo.name, 7)).toEqual([setAside]);
    for (const path of persistent) expect(existsSync(path)).toBe(true);
    expect(existsSync(join(persistent[0]!, "wip.txt"))).toBe(true);
  });

  test("sweepStaleWorktrees keeps a worktree marked as holding unsaved work", async () => {
    await manager.ensureBareClone(repo);
    await manager.ensureBaseWorktree(repo);
    const kept = await manager.createTaskWorktree(repo, "KEEP-1");
    expect(await markWorktreeKept(kept, "push of 'feature/x' failed")).toBe(true);
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(kept, oldTime, oldTime);

    expect(await manager.sweepStaleWorktrees(repo.name, 7)).toEqual([]);
    expect(existsSync(kept)).toBe(true);
  });

  test("a committed legacy settings.json never changes workspace.toml", async () => {
    const configPath = join(workspaceDir, "workspace.toml");
    const config = '[defaults]\ntracker = "jira"\n';
    writeFileSync(configPath, config);
    mkdirSync(join(originDir, ".devintern-code"));
    writeFileSync(
      join(originDir, ".devintern-code", "settings.json"),
      JSON.stringify({ jira: { projects: { DEV: { prStatus: "In Review" } } } }),
    );
    git(originDir, "add -f .");
    git(originDir, 'commit -m "Legacy settings"');

    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "LEGACY-1");

    expect(existsSync(join(worktree, ".devintern-code", "settings.json"))).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(config);
  });

  test("ensurePrJobWorktree tracks the default branch and never moves the base checkout", async () => {
    await manager.ensureBareClone(repo);
    const base = await manager.ensureBaseWorktree(repo);
    const settingsDir = ".devintern-code";

    // An automation holds the base checkout on its own branch, with its own
    // (committed and uncommitted) project settings.
    git(base, "checkout -b automation/work");
    mkdirSync(join(base, settingsDir), { recursive: true });
    writeFileSync(join(base, settingsDir, "settings.json"), '{"from":"automation"}\n');
    git(base, "add .");
    git(
      base,
      '-c user.name="Fixture User" -c user.email="fixture@example.com" commit -m "automation settings"',
    );
    writeFileSync(join(base, settingsDir, "settings.json"), '{"from":"half-edited"}\n');
    const baseHead = git(base, "rev-parse HEAD");

    const prJobs = await manager.ensurePrJobWorktree(repo);
    expect(prJobs).toBe(join(workspaceDir, "worktrees", "backend", "pr-jobs"));
    expect(prJobs).not.toBe(base);
    expect(git(prJobs, "rev-parse HEAD")).toBe(git(originDir, "rev-parse main"));
    expect(existsSync(join(prJobs, settingsDir, "settings.json"))).toBe(false);

    // Upstream moves on; the next PR job sees the new default-branch commit.
    writeFileSync(join(originDir, "next.txt"), "next\n");
    git(originDir, "add .");
    git(originDir, 'commit -m "Next upstream commit"');
    await manager.fetch(repo.name);
    expect(await manager.ensurePrJobWorktree(repo)).toBe(prJobs);
    expect(git(prJobs, "rev-parse HEAD")).toBe(git(originDir, "rev-parse main"));
    expect(existsSync(join(prJobs, "next.txt"))).toBe(true);

    // The automation's checkout is untouched.
    expect(git(base, "rev-parse --abbrev-ref HEAD")).toBe("automation/work");
    expect(git(base, "rev-parse HEAD")).toBe(baseHead);

    // Never swept as a stale task worktree.
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(prJobs, oldTime, oldTime);
    expect(await manager.sweepStaleWorktrees(repo.name, 7)).toEqual([]);
    expect(existsSync(prJobs)).toBe(true);
  });
});
