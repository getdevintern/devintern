/**
 * A sandbox's leftover `config.lock` in a worker clone: removed only when it
 * is certainly abandoned, and automatic worktree pruning stays off for
 * DevIntern's own git commands while it is there.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { commitChanges } from "../src/lib/review/auto-review-git";
import { Utils } from "../src/lib/utils";
import {
  isMountedAnywhere,
  removeAbandonedConfigLock,
} from "../src/lib/utils/config-lock-placeholder";
import { describeConfigLockPlaceholder } from "../src/lib/utils/git-exec";
import { sharedCloneGitEnv } from "../src/lib/utils/shared-clone-git-env";
import type { RepoConfig } from "../src/lib/workspace/config";
import { RepoManager } from "../src/lib/workspace/repo-manager";

const PRUNE_KEY = "maintenance.worktree-prune.auto";
const BEFORE_BOOT = new Date("2001-01-01T00:00:00Z");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

describe("leftover config.lock in a shared clone", () => {
  let root: string;
  let origin: string;
  let workspace: string;
  let manager: RepoManager;
  let repo: RepoConfig;
  let clone: string;
  let lock: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "config-lock-placeholder-"));
    origin = join(root, "origin");
    workspace = join(root, "workspace");
    mkdirSync(workspace);
    git(root, "init", "-q", "-b", "main", origin);
    git(origin, "config", "user.name", "Test");
    git(origin, "config", "user.email", "test@example.com");
    git(origin, "commit", "-q", "--allow-empty", "-m", "init");
    manager = new RepoManager(workspace);
    repo = { name: "backend", remote: `file://${origin}`, defaultBranch: "main", env: {} };
    clone = await manager.ensureBareClone(repo);
    lock = join(clone, "config.lock");
    // A clone made before the setting existed.
    git(clone, "config", "--unset", PRUNE_KEY);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeLock(options: { content?: string; mode?: number; mtime?: Date } = {}): void {
    writeFileSync(lock, options.content ?? "");
    chmodSync(lock, options.mode ?? 0o444);
    if (options.mtime) utimesSync(lock, options.mtime, options.mtime);
  }

  function pruneSetting(): string {
    try {
      return git(clone, "config", "--local", "--get", PRUNE_KEY);
    } catch {
      return "";
    }
  }

  test("an abandoned placeholder is removed, then the clone's config is written", async () => {
    writeLock({ mtime: BEFORE_BOOT });
    const next = join(root, "next-origin");
    git(root, "init", "-q", "-b", "main", next);
    const log = spyOn(console, "log").mockImplementation(() => {});
    let lines: string[];
    try {
      await manager.ensureBareClone({ ...repo, remote: `file://${next}` });
      lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(lock));
    } finally {
      log.mockRestore();
    }

    expect(existsSync(lock)).toBe(false);
    expect(lines).toHaveLength(1);
    expect(pruneSetting()).toBe("0");
    expect(git(clone, "remote", "get-url", "origin")).toBe(`file://${next}`);
  });

  test.each([
    ["a recent placeholder", {}],
    ["an old writable lock", { mode: 0o644, mtime: BEFORE_BOOT }],
    ["an old lock with content", { content: "[core]\n", mtime: BEFORE_BOOT }],
  ])("%s is left alone", (_, options) => {
    writeLock(options);
    expect(removeAbandonedConfigLock(clone)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });

  test("a symlink at config.lock is left alone", () => {
    const target = join(root, "target");
    writeFileSync(target, "");
    chmodSync(target, 0o444);
    utimesSync(target, BEFORE_BOOT, BEFORE_BOOT);
    symlinkSync(target, lock);
    expect(removeAbandonedConfigLock(clone)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });

  test("a remaining placeholder is explained once, without retrying the write", async () => {
    writeLock();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const run = spyOn(Utils, "executeGitCommand");
    let warnings: string[];
    let writes: number;
    try {
      await manager.ensureBareClone(repo);
      // The next sandboxed command made its own placeholder.
      rmSync(lock);
      writeLock({ mtime: new Date(Date.now() - 1000) });
      await manager.ensureBareClone(repo);
      warnings = warn.mock.calls.map((call) => String(call[0]));
      writes = run.mock.calls.filter(([args]) => args.at(-2) === PRUNE_KEY).length;
    } finally {
      run.mockRestore();
      warn.mockRestore();
    }

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${lock} is an empty read-only file`);
    expect(warnings[0]).toContain("can leave it behind");
    expect(writes).toBe(0);
    expect(existsSync(lock)).toBe(true);
  });

  test("the placeholder is recognized when git names the config relative to the clone", () => {
    writeLock();
    const failure = { error: "error: could not lock config file config: File exists" };
    expect(describeConfigLockPlaceholder(failure, clone)).toContain(lock);
  });

  test("a fetch does not prune worktrees while the lock is held", async () => {
    // Run the maintenance inside the fetch instead of detached from it.
    git(clone, "config", "maintenance.autoDetach", "false");
    const unfinished = join(clone, "worktrees", "unfinished");
    mkdirSync(unfinished, { recursive: true });
    writeLock();

    // A manager that has not prepared the clone, as after a worker restart.
    await new RepoManager(workspace).fetch(repo.name);
    expect(existsSync(unfinished)).toBe(true);

    // Without the setting the same fetch does prune it.
    git(clone, "fetch", "--prune", "origin");
    expect(existsSync(unfinished)).toBe(false);
  });

  test("the setting reaches detached maintenance and commits in worktrees", async () => {
    const worktree = await manager.createTaskWorktree(repo, "BACK-1");
    git(worktree, "config", "--worktree", "user.name", "Test");
    git(worktree, "config", "--worktree", "user.email", "test@example.com");
    const unfinished = join(clone, "worktrees", "unfinished");
    mkdirSync(unfinished, { recursive: true });
    const trace = join(root, "trace");
    const saved = { ...process.env };
    process.env.DEVINTERN_WORKSPACE_DIR = workspace;
    process.env.GIT_TRACE = trace;
    try {
      // Synchronous commit path, then the shared one; both detach maintenance.
      writeFileSync(join(worktree, "a.txt"), "a\n");
      commitChanges("a", worktree);
      const commit = await Utils.executeGitCommand(["commit", "--allow-empty", "-m", "b"], {
        cwd: worktree,
      });
      expect(commit.success).toBe(true);
    } finally {
      for (const key of ["DEVINTERN_WORKSPACE_DIR", "GIT_TRACE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
    await Bun.sleep(500);
    expect(await Bun.file(trace).text()).toContain("maintenance run --auto");
    expect(existsSync(unfinished)).toBe(true);
  });

  test("only maintenance-starting commands in a shared clone get the setting", async () => {
    const worktree = await manager.createTaskWorktree(repo, "BACK-2");
    const env = {
      DEVINTERN_WORKSPACE_DIR: workspace,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.abbrev",
      GIT_CONFIG_VALUE_0: "12",
    };
    const expected = {
      ...env,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_1: PRUNE_KEY,
      GIT_CONFIG_VALUE_1: "0",
    };
    expect(sharedCloneGitEnv(["fetch"], env, clone)).toEqual(expected);
    expect(sharedCloneGitEnv(["-c", "a.b=c", "commit"], env, worktree)).toEqual(expected);
    expect(sharedCloneGitEnv(["status"], env, worktree)).toBe(env);
    // A user's own checkout.
    expect(sharedCloneGitEnv(["fetch"], env, origin)).toBe(env);
  });

  test("a placeholder mounted in any process's namespace counts as in use", () => {
    const proc = join(root, "proc");
    const table = (pid: string, mountPoint: string) => {
      mkdirSync(join(proc, pid), { recursive: true });
      writeFileSync(
        join(proc, pid, "mountinfo"),
        `36 35 0:30 /x ${mountPoint} ro,relatime - btrfs /dev/sda rw\n`,
      );
    };
    const path = "/home/u/my repos/a b.git/config.lock";
    table("1", "/");
    mkdirSync(join(proc, "2")); // Exited while listing.
    expect(isMountedAnywhere(path, proc)).toBe(false);
    table("3", "/newroot/my\\040repos/a\\040b.git/config.lock");
    expect(isMountedAnywhere(path, proc)).toBe(true);
    // Unknown is treated as in use.
    expect(isMountedAnywhere(path, join(root, "missing"))).toBe(true);
  });
});
