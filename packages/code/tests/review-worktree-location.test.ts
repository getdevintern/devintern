/**
 * Review worktree location: the per-user private default directory and the
 * ownership checks before an existing path is reused or removed.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { Utils } from "../src/lib/utils";
import {
  acquireReviewWorktreeLease,
  releaseReviewWorktreeLease,
  reviewWorktreeLeaseDir,
} from "../src/lib/utils/review-worktree-lease";
import {
  UnsafeReviewWorktreePathError,
  ensurePrivateDirectory,
  ensurePrivateReviewWorktreeRoot,
  privateReviewWorktreeRoot,
} from "../src/lib/utils/review-worktree-location";

const realGetuid = process.getuid!.bind(process);

/** Pretend to be another user, so files this test created look foreign. */
function asOtherUser<T>(fn: () => T): T {
  process.getuid = () => realGetuid() + 1;
  try {
    return fn();
  } finally {
    process.getuid = realGetuid;
  }
}

async function asOtherUserAsync<T>(fn: () => Promise<T>): Promise<T> {
  process.getuid = () => realGetuid() + 1;
  try {
    return await fn();
  } finally {
    process.getuid = realGetuid;
  }
}

function makeRepo(dir: string): string {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execSync("git init -q -b main", { cwd: repo });
  execSync("git config user.email t@t.com && git config user.name T", { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# repo\n");
  execSync("git add . && git commit -qm init && git branch feature/x", { cwd: repo });
  return repo;
}

function reviewPath(repo: string, branch: string): string {
  const commonDir = execSync("git rev-parse --git-common-dir", { cwd: repo, encoding: "utf8" });
  return Utils.getReviewWorktreePath(branch, resolve(repo, commonDir.trim()));
}

describe("review worktree location", () => {
  let testDir: string;
  let savedOverride: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "review-location-"));
    savedOverride = process.env.DEVINTERN_REVIEW_WORKTREE_PATH;
  });

  afterEach(() => {
    process.getuid = realGetuid;
    if (savedOverride === undefined) delete process.env.DEVINTERN_REVIEW_WORKTREE_PATH;
    else process.env.DEVINTERN_REVIEW_WORKTREE_PATH = savedOverride;
    rmSync(testDir, { recursive: true, force: true });
  });

  test("default base path lives in a per-user directory under the temp dir", () => {
    delete process.env.DEVINTERN_REVIEW_WORKTREE_PATH;
    const root = join(tmpdir(), `devintern-review-${realGetuid()}`);
    expect(privateReviewWorktreeRoot()).toBe(root);
    expect(Utils.getReviewWorktreePath()).toBe(join(root, "devintern-review-worktree"));
    expect(Utils.getReviewWorktreePath("feature/x")).toBe(
      join(root, "devintern-review-worktree-feature-x"),
    );
    expect(reviewWorktreeLeaseDir()).toBe(join(root, "devintern-review-worktree.leases"));
  });

  test("the private directory is created 0700 and owned by the current user", () => {
    const root = join(testDir, "nested", "devintern-review-x");
    ensurePrivateDirectory(root);
    const stat = statSync(root);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o700);
    expect(stat.uid).toBe(realGetuid());
  });

  test("an existing private directory with a looser mode is tightened to 0700", () => {
    const root = join(testDir, "devintern-review-x");
    mkdirSync(root);
    chmodSync(root, 0o777);
    ensurePrivateDirectory(root);
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  test("a private directory that is a symlink, a file, or another user's is refused", () => {
    const root = join(testDir, "devintern-review-x");
    const elsewhere = join(testDir, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, root);
    expect(() => ensurePrivateDirectory(root)).toThrow(UnsafeReviewWorktreePathError);
    expect(() => ensurePrivateDirectory(root)).toThrow(/symlink/);
    rmSync(root);

    writeFileSync(root, "");
    expect(() => ensurePrivateDirectory(root)).toThrow(/not a directory/);
    rmSync(root);

    mkdirSync(root, { mode: 0o700 });
    asOtherUser(() => expect(() => ensurePrivateDirectory(root)).toThrow(/owned by uid/));
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  test("DEVINTERN_REVIEW_WORKTREE_PATH wins over the default", () => {
    const override = join(testDir, "custom", "review-worktree");
    process.env.DEVINTERN_REVIEW_WORKTREE_PATH = override;
    expect(Utils.getReviewWorktreePath()).toBe(override);
    expect(Utils.getReviewWorktreePath("feature/x")).toBe(`${override}-feature-x`);
    expect(reviewWorktreeLeaseDir()).toBe(`${override}.leases`);
    // The private default directory is not needed (nor checked) then.
    asOtherUser(() => ensurePrivateReviewWorktreeRoot());
  });

  test("taking a lease creates the private directory first", () => {
    const path = join(testDir, "review-worktree-feature-x");
    process.env.DEVINTERN_REVIEW_WORKTREE_PATH = join(testDir, "review-worktree");
    acquireReviewWorktreeLease(path);
    try {
      expect(existsSync(join(testDir, "review-worktree.leases"))).toBe(true);
    } finally {
      releaseReviewWorktreeLease(path);
    }
  });

  describe("existing worktree paths", () => {
    let repo: string;

    beforeEach(() => {
      process.env.DEVINTERN_REVIEW_WORKTREE_PATH = join(testDir, "review-worktree");
      repo = makeRepo(testDir);
    });

    test("a symlink at the worktree path is refused, not reused or removed", async () => {
      const path = reviewPath(repo, "feature/x");
      const target = join(testDir, "victim");
      mkdirSync(target);
      writeFileSync(join(target, "keep.txt"), "precious");
      symlinkSync(target, path);

      const prepared = await Utils.prepareReviewWorktree("feature/x", {
        cwd: repo,
        installDependencies: false,
      });
      expect(prepared.success).toBe(false);
      expect(prepared.error).toContain("symlink");

      const removed = await Utils.removeReviewWorktree(path, { cwd: repo });
      expect(removed.success).toBe(false);
      expect(removed.error).toContain("symlink");
      expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("precious");
    });

    test("a directory owned by another user is refused, not reused or removed", async () => {
      const path = reviewPath(repo, "feature/x");
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "keep.txt"), "theirs");

      const prepared = await asOtherUserAsync(() =>
        Utils.prepareReviewWorktree("feature/x", { cwd: repo, installDependencies: false }),
      );
      expect(prepared.success).toBe(false);
      expect(prepared.error).toContain("owned by uid");

      const removed = await asOtherUserAsync(() => Utils.removeReviewWorktree(path, { cwd: repo }));
      expect(removed.success).toBe(false);
      expect(readFileSync(join(path, "keep.txt"), "utf8")).toBe("theirs");
    });

    test("idle cleanup skips symlinks and other users' directories", async () => {
      const keep = Utils.getReviewWorktreePath("feature/keep");
      const link = Utils.getReviewWorktreePath("feature/link");
      const foreign = Utils.getReviewWorktreePath("feature/foreign");
      const target = join(testDir, "victim");
      mkdirSync(target);
      writeFileSync(join(target, "keep.txt"), "precious");
      symlinkSync(target, link);
      mkdirSync(foreign, { recursive: true });

      // As the "other" user, the real user's directory is foreign.
      await asOtherUserAsync(() =>
        Utils.cleanupStaleReviewWorktrees(keep, { cwd: repo, idleCap: 0 }),
      );
      expect(existsSync(foreign)).toBe(true);
      expect(existsSync(join(link, "keep.txt"))).toBe(true);

      // As its owner, the idle directory goes; the symlink still stays.
      await Utils.cleanupStaleReviewWorktrees(keep, { cwd: repo, idleCap: 0 });
      expect(existsSync(foreign)).toBe(false);
      expect(existsSync(join(target, "keep.txt"))).toBe(true);
    });

    test("a worktree owned by the current user is still reused", async () => {
      const first = await Utils.prepareReviewWorktree("feature/x", {
        cwd: repo,
        installDependencies: false,
      });
      expect(first.success).toBe(true);
      Utils.releaseReviewWorktree(first.path!);
      const second = await Utils.prepareReviewWorktree("feature/x", {
        cwd: repo,
        installDependencies: false,
      });
      expect(second.success).toBe(true);
      expect(second.path).toBe(first.path);
      Utils.releaseReviewWorktree(second.path!);
    });
  });
});
