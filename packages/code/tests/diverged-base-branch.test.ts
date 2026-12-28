/**
 * A base branch whose local copy diverged from the remote in conflicting ways
 * must not leave a half-finished merge or rebase behind, whatever the host's
 * `pull.rebase` and `pull.ff` say.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { Utils } from "../src/lib/utils";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(cwd: string, file: string, content: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", content.trim());
  return git(cwd, "rev-parse", "HEAD");
}

function identify(cwd: string): void {
  git(cwd, "config", "user.email", "test@test.com");
  git(cwd, "config", "user.name", "Test User");
}

function expectNoLeftovers(cwd: string): void {
  expect(git(cwd, "diff", "--name-only", "--diff-filter=U")).toBe("");
  for (const state of ["MERGE_HEAD", "rebase-merge", "rebase-apply"]) {
    expect(existsSync(resolve(cwd, git(cwd, "rev-parse", "--git-path", state)))).toBe(false);
  }
}

describe("diverged base branch", () => {
  let root: string;
  let upstream: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "diverged-base-"));
    upstream = join(root, "upstream");
    git(root, "init", "-q", "-b", "main", upstream);
    identify(upstream);
    commit(upstream, "file.txt", "initial\n");
    git(upstream, "checkout", "-q", "-b", "feature/base");
    commit(upstream, "base.txt", "base work\n");
    git(upstream, "checkout", "-q", "main");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A commit on the remote's base branch; returns the new tip. */
  function advanceRemote(content = "remote change\n"): string {
    git(upstream, "checkout", "-q", "feature/base");
    const head = commit(upstream, "file.txt", content);
    git(upstream, "checkout", "-q", "main");
    return head;
  }

  /** An ordinary checkout with a local copy of the base branch, left on main. */
  function clone(): string {
    const checkout = join(root, "checkout");
    git(root, "clone", "-q", upstream, checkout);
    identify(checkout);
    git(checkout, "checkout", "-q", "feature/base");
    git(checkout, "checkout", "-q", "main");
    return checkout;
  }

  /** An unpushed commit on the local base that conflicts with `advanceRemote`. */
  function commitLocally(checkout: string): string {
    git(checkout, "checkout", "-q", "feature/base");
    const head = commit(checkout, "file.txt", "local change\n");
    git(checkout, "checkout", "-q", "main");
    return head;
  }

  describe("in a worker worktree", () => {
    let bare: string;
    let worktree: string;
    let localHead: string;

    beforeEach(() => {
      bare = join(root, "repo.git");
      worktree = join(root, "task-wt");
      git(root, "clone", "-q", "--bare", upstream, bare);
      identify(bare);
      git(bare, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      // Detached maintenance after a fetch could prune a worktree while it is added.
      git(bare, "config", "maintenance.auto", "false");
      git(bare, "config", "gc.auto", "0");
      git(bare, "config", "pull.rebase", "true");
      git(bare, "fetch", "-q", "origin");

      // The unpushed merge a deferred conflict resolution leaves behind.
      const resolution = join(root, "resolution-wt");
      git(bare, "worktree", "add", "-q", resolution, "feature/base");
      localHead = commit(resolution, "file.txt", "local change\n");
      git(bare, "worktree", "remove", resolution);
      git(bare, "worktree", "add", "-q", "--detach", worktree, "origin/main");
    });

    test("branches from the remote tip and leaves the local base alone", async () => {
      const remoteHead = advanceRemote();

      const result = await Utils.createFeatureBranch("W-1", "feature/base", {
        cwd: worktree,
        startFromRemote: true,
      });

      expect(result.success).toBe(true);
      expect(await Utils.getCurrentBranch(worktree)).toBe("feature/w-1");
      expect(git(worktree, "rev-parse", "HEAD")).toBe(remoteHead);
      expect(git(bare, "rev-parse", "feature/base")).toBe(localHead);
      expectNoLeftovers(worktree);
    });

    test("the pull before the task does not move the local base either", async () => {
      const remoteHead = advanceRemote();

      const result = await Utils.pullLatestChanges("feature/base", {
        cwd: worktree,
        startFromRemote: true,
      });

      expect(result.success).toBe(true);
      expect(git(worktree, "rev-parse", "HEAD")).toBe(remoteHead);
      expect(git(bare, "rev-parse", "feature/base")).toBe(localHead);
      expectNoLeftovers(worktree);
    });

    /** Start a task branch with `origin` unreachable; returns its first commit. */
    async function startOffline(key: string): Promise<string> {
      git(bare, "remote", "set-url", "origin", join(root, "gone"));

      const result = await Utils.createFeatureBranch(key, "feature/base", {
        cwd: worktree,
        startFromRemote: true,
      });

      expect(result.success).toBe(true);
      expectNoLeftovers(worktree);
      return git(worktree, "rev-parse", "HEAD");
    }

    test("uses the last fetched remote base when the remote is unreachable", async () => {
      const remoteHead = advanceRemote();
      git(bare, "fetch", "-q", "origin");

      expect(await startOffline("W-2")).toBe(remoteHead);
      expect(git(bare, "rev-parse", "feature/base")).toBe(localHead);
    });

    test("falls back to the local base when there is no remote-tracking ref", async () => {
      git(bare, "update-ref", "-d", "refs/remotes/origin/feature/base");

      expect(await startOffline("W-3")).toBe(localHead);
    });
  });

  describe("in an ordinary checkout", () => {
    for (const [key, value] of [
      ["pull.rebase", "true"],
      ["pull.rebase", "false"],
      ["pull.ff", "only"],
    ] as const) {
      test(`branches from the local base with ${key}=${value}`, async () => {
        const checkout = clone();
        const localHead = commitLocally(checkout);
        advanceRemote();
        git(checkout, "config", key, value);

        const result = await Utils.createFeatureBranch("O-1", "feature/base", { cwd: checkout });

        expect(result.success).toBe(true);
        expect(await Utils.getCurrentBranch(checkout)).toBe("feature/o-1");
        expect(git(checkout, "rev-parse", "HEAD")).toBe(localHead);
        expectNoLeftovers(checkout);
      });

      test(`the pull before the task leaves a clean tree with ${key}=${value}`, async () => {
        const checkout = clone();
        const localHead = commitLocally(checkout);
        advanceRemote();
        git(checkout, "config", key, value);

        const result = await Utils.pullLatestChanges("feature/base", { cwd: checkout });

        expect(result.success).toBe(false);
        expect(result.message).toContain("CONFLICT");
        expect(git(checkout, "rev-parse", "HEAD")).toBe(localHead);
        expectNoLeftovers(checkout);
      });
    }

    test("still updates a local base that is only behind", async () => {
      const checkout = clone();
      const remoteHead = advanceRemote();

      const result = await Utils.createFeatureBranch("O-2", "feature/base", { cwd: checkout });

      expect(result.success).toBe(true);
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteHead);
      expect(git(checkout, "rev-parse", "feature/base")).toBe(remoteHead);
    });

    test("falls back to the local base when the remote is unreachable", async () => {
      const checkout = clone();
      const localHead = commitLocally(checkout);
      git(checkout, "remote", "set-url", "origin", join(root, "gone"));

      const result = await Utils.createFeatureBranch("O-3", "feature/base", { cwd: checkout });

      expect(result.success).toBe(true);
      expect(git(checkout, "rev-parse", "HEAD")).toBe(localHead);
    });

    test("does not abort a merge that was already in progress", async () => {
      const checkout = clone();
      commitLocally(checkout);
      advanceRemote();
      git(checkout, "checkout", "-q", "feature/base");
      git(checkout, "fetch", "-q", "origin");
      expect(() => git(checkout, "merge", "origin/feature/base")).toThrow();

      const result = await Utils.pullWithoutLeftovers("feature/base", { cwd: checkout });

      expect(result.success).toBe(false);
      expect(git(checkout, "rev-parse", "--verify", "MERGE_HEAD")).not.toBe("");
    });
  });
});
