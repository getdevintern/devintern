/**
 * Branch names from code hosts and trackers reach `git fetch` only as fully
 * qualified refspecs, after validation.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { Utils } from "../src/lib/utils";
import { branchNameError, remoteBranchRefspec } from "../src/lib/utils/branch-name";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("branchNameError", () => {
  test.each(["feature/x", "main", "release-1.2", "user/PROJ-12_fix", "a.b/c"])(
    "accepts %p",
    (name) => {
      expect(branchNameError(name)).toBeUndefined();
    },
  );

  test.each([
    "",
    "-x",
    "--upload-pack=touch /tmp/pwned",
    "a..b",
    "has space",
    "tab\tname",
    "a~1",
    "a^",
    "a:b",
    "a?",
    "a*",
    "a[b",
    "a\\b",
    "/lead",
    "trail/",
    "a//b",
    "a/.hidden",
    "x.lock",
    "end.",
    "a@{1}",
    "@",
    "HEAD",
  ])("rejects %p", (name) => {
    expect(branchNameError(name)).toBeString();
  });
});

describe("remoteBranchRefspec", () => {
  test("qualifies the branch on both sides", () => {
    expect(remoteBranchRefspec("feature/x")).toBe(
      "+refs/heads/feature/x:refs/remotes/origin/feature/x",
    );
  });

  test("throws for an option-like name", () => {
    expect(() => remoteBranchRefspec("-x")).toThrow("Invalid branch name");
  });
});

describe("branch fetches build qualified refspecs", () => {
  const original = Utils.executeGitCommand;
  let calls: string[][];

  beforeEach(() => {
    calls = [];
    Utils.executeGitCommand = async (args: string[]) => {
      calls.push(args);
      return { success: true, output: "", error: "" };
    };
  });

  afterEach(() => {
    Utils.executeGitCommand = original;
  });

  test("fetchRemoteBranch fetches feature/x by its full ref", async () => {
    const result = await Utils.fetchRemoteBranch("feature/x");
    expect(result.success).toBe(true);
    expect(calls).toEqual([
      ["fetch", "origin", "+refs/heads/feature/x:refs/remotes/origin/feature/x"],
    ]);
  });

  test.each(["-x", "a..b", "has space"])(
    "fetchRemoteBranch rejects %p before git runs",
    async (name) => {
      const result = await Utils.fetchRemoteBranch(name);
      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid branch name");
      expect(calls).toEqual([]);
    },
  );

  test("continueFeatureBranch rejects an option-like name before git runs", async () => {
    const result = await Utils.continueFeatureBranch("--orphan");
    expect(result.success).toBe(false);
    expect(result.message).toContain("Invalid branch name");
    expect(calls).toEqual([]);
  });

  test("prepareReviewWorktree rejects an invalid name before git runs", async () => {
    const result = await Utils.prepareReviewWorktree("bad..name", { installDependencies: false });
    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid branch name");
    expect(calls).toEqual([]);
  });
});

describe("a tag sharing the branch name", () => {
  let dir: string;
  let remote: string;
  let clone: string;
  let branchSha: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "branch-name-tag-"));
    remote = join(dir, "remote");
    clone = join(dir, "clone");
    git(dir, "init", "-q", "-b", "main", remote);
    git(remote, "config", "user.email", "test@test.com");
    git(remote, "config", "user.name", "Test User");
    writeFileSync(join(remote, "a.txt"), "a\n");
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "base");
    // The tag `release` points at the base commit; the branch `release` moves on.
    git(remote, "tag", "release");
    git(remote, "checkout", "-q", "-b", "release");
    writeFileSync(join(remote, "b.txt"), "b\n");
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "branch work");
    branchSha = git(remote, "rev-parse", "refs/heads/release");
    git(remote, "checkout", "-q", "main");
    git(dir, "clone", "-q", "--no-tags", "--single-branch", "-b", "main", remote, clone);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("fetchRemoteBranch fetches the branch, not the tag", async () => {
    const result = await Utils.fetchRemoteBranch("release", { cwd: clone });
    expect(result.success).toBe(true);
    expect(git(clone, "rev-parse", "refs/remotes/origin/release")).toBe(branchSha);
  });

  test("prepareReviewWorktree checks out the branch tip, not the tag", async () => {
    const previous = process.env.DEVINTERN_REVIEW_WORKTREE_PATH;
    process.env.DEVINTERN_REVIEW_WORKTREE_PATH = join(dir, "review");
    try {
      const result = await Utils.prepareReviewWorktree("release", {
        cwd: clone,
        installDependencies: false,
      });
      expect(result.success).toBe(true);
      expect(git(result.path!, "rev-parse", "HEAD")).toBe(branchSha);
    } finally {
      if (previous === undefined) delete process.env.DEVINTERN_REVIEW_WORKTREE_PATH;
      else process.env.DEVINTERN_REVIEW_WORKTREE_PATH = previous;
    }
  });
});
