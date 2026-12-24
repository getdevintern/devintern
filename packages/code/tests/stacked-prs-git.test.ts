import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { createGitStack } from "../src/lib/dependencies/stack-git";
import type { StackGit } from "../src/lib/dependencies/stack-maintainer";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, ...GIT_ENV, HOME: cwd },
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

/** A bare "remote", a working clone to author commits, and restack checkouts. */
class GitFixture {
  readonly root = mkdtempSync(join(tmpdir(), "stacked-prs-git-"));
  readonly remote = join(this.root, "remote.git");
  readonly work = join(this.root, "work");
  private checkouts = 0;

  constructor() {
    mkdirSync(this.remote);
    git(this.remote, "init", "--bare", "--initial-branch=main");
    git(this.root, "clone", this.remote, this.work);
    git(this.work, "checkout", "-b", "main");
    this.commit("README.md", "hello\n", "m0");
    git(this.work, "push", "origin", "main");
  }

  commit(file: string, content: string, message: string): string {
    writeFileSync(join(this.work, file), content);
    git(this.work, "add", file);
    git(this.work, "commit", "-m", message);
    return git(this.work, "rev-parse", "HEAD");
  }

  branch(name: string, from: string): void {
    git(this.work, "checkout", "-B", name, from);
  }

  push(branch: string): void {
    git(this.work, "push", "--force", "origin", `${branch}:${branch}`);
  }

  remoteHead(branch: string): string {
    return git(this.remote, "rev-parse", `refs/heads/${branch}`);
  }

  /** Squash-merge `branch` into main on the remote, the way GitHub does. */
  squashMerge(branch: string): void {
    git(this.work, "fetch", "origin");
    git(this.work, "checkout", "-B", "main", "origin/main");
    git(this.work, "merge", "--squash", `origin/${branch}`);
    git(this.work, "commit", "-m", `squash ${branch}`);
    this.push("main");
  }

  /** Files changed between two remote refs. */
  diffNames(from: string, to: string): string[] {
    const out = git(this.remote, "diff", "--name-only", `${from}...${to}`);
    return out === "" ? [] : out.split("\n");
  }

  commitCount(from: string, to: string): number {
    return Number(git(this.remote, "rev-list", "--count", `${from}..${to}`));
  }

  stack(
    options: {
      env?: NodeJS.ProcessEnv;
      prepare?: (cwd: string) => void;
      cloneArgs?: string[];
    } = {},
  ): StackGit {
    return createGitStack({
      env: options.env ?? GIT_ENV,
      checkout: async () => {
        const cwd = join(this.root, `checkout-${++this.checkouts}`);
        git(this.root, "clone", "--quiet", ...(options.cloneArgs ?? []), this.remote, cwd);
        options.prepare?.(cwd);
        return { cwd, release: async () => rmSync(cwd, { recursive: true, force: true }) };
      },
    });
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

describe("deterministic restack (git)", () => {
  let fx: GitFixture;
  beforeEach(() => {
    fx = new GitFixture();
  });
  afterEach(() => fx.cleanup());

  /** main ← A (a.txt, two commits) ← B (b.txt). */
  function stackAB(): { aHead: string; bHead: string } {
    fx.branch("feature/a", "main");
    fx.commit("a.txt", "a1\n", "a1");
    const aHead = fx.commit("a.txt", "a1\na2\n", "a2");
    fx.push("feature/a");
    fx.branch("feature/b", "feature/a");
    const bHead = fx.commit("b.txt", "b1\n", "b1");
    fx.push("feature/b");
    return { aHead, bHead };
  }

  test("after a squash merge only the stacked commits remain in the diff", async () => {
    const { aHead, bHead } = stackAB();
    fx.squashMerge("feature/a");
    // Before the restack, B against main still carries A's original commits.
    expect(fx.commitCount("main", "feature/b")).toBe(3);

    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "main",
      oldBaseCandidates: [aHead],
    });

    expect(result.kind).toBe("restacked");
    const head = fx.remoteHead("feature/b");
    expect(result).toEqual({ kind: "restacked", headSha: head, baseSha: fx.remoteHead("main") });
    expect(fx.commitCount("main", "feature/b")).toBe(1);
    expect(fx.diffNames("main", "feature/b")).toEqual(["b.txt"]);
  });

  /** No identity anywhere, and git may not guess one from the hostname. */
  function noIdentityEnv(): NodeJS.ProcessEnv {
    const emptyGlobal = join(fx.root, "empty-gitconfig");
    writeFileSync(emptyGlobal, "");
    return {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: emptyGlobal,
      HOME: fx.root,
      GIT_AUTHOR_NAME: "",
      GIT_AUTHOR_EMAIL: "",
      GIT_COMMITTER_NAME: "",
      GIT_COMMITTER_EMAIL: "",
      EMAIL: "",
    };
  }

  test("a host with no git identity restacks as the branch tip's committer", async () => {
    const { aHead, bHead } = stackAB();
    fx.squashMerge("feature/a");
    const env = noIdentityEnv();
    const prepare = (cwd: string): void => {
      git(cwd, "config", "user.useConfigOnly", "true");
      // Precondition: a plain commit in this checkout is refused.
      const probe = Bun.spawnSync(["git", "var", "GIT_COMMITTER_IDENT"], {
        cwd,
        env: { ...process.env, ...env },
        stderr: "pipe",
      });
      expect(probe.exitCode).not.toBe(0);
    };

    const result = await fx.stack({ env, prepare }).restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "main",
      oldBaseCandidates: [aHead],
    });

    expect(result.kind).toBe("restacked");
    expect(git(fx.remote, "log", "-1", "--format=%cn <%ce>", "feature/b")).toBe(
      "Test <test@example.com>",
    );
    expect(fx.diffNames("main", "feature/b")).toEqual(["b.txt"]);
  });

  test("a conflicting restack is aborted and pushes nothing", async () => {
    const { aHead, bHead } = stackAB();
    fx.squashMerge("feature/a");
    // Someone else changes b.txt on main.
    fx.branch("main", "origin/main");
    fx.commit("b.txt", "other\n", "conflicting");
    fx.push("main");

    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "main",
      oldBaseCandidates: [aHead],
    });

    expect(result.kind).toBe("conflict");
    expect(fx.remoteHead("feature/b")).toBe(bHead);
  });

  /**
   * A and B change shared.txt, conflict resolution merges A into B, then A
   * gains an unrelated commit. Returns the base head B was recorded on.
   */
  function stackWithResolvedMerge(): { aHead: string; bHead: string } {
    fx.branch("feature/a", "main");
    const aHead = fx.commit("a.txt", "a1\n", "a1");
    fx.push("feature/a");
    fx.branch("feature/b", "feature/a");
    fx.commit("shared.txt", "from b\n", "b1");
    fx.branch("feature/a", "feature/a");
    git(fx.work, "checkout", "feature/a");
    fx.commit("shared.txt", "from a\n", "a2");
    fx.push("feature/a");
    git(fx.work, "checkout", "feature/b");
    expect(() => git(fx.work, "merge", "feature/a")).toThrow();
    const bHead = fx.commit("shared.txt", "from a and b\n", "resolve");
    fx.push("feature/b");
    git(fx.work, "checkout", "feature/a");
    fx.commit("a.txt", "a1\na3\n", "a3");
    fx.push("feature/a");
    return { aHead, bHead };
  }

  test("a rebase that only conflicts for dropping a resolution merges the base instead", async () => {
    const { aHead, bHead } = stackWithResolvedMerge();

    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [aHead],
    });

    const head = fx.remoteHead("feature/b");
    const baseSha = fx.remoteHead("feature/a");
    expect(result).toEqual({ kind: "restacked", headSha: head, baseSha, merged: true });
    expect(git(fx.remote, "log", "-1", "--format=%P", head)).toBe(`${bHead} ${baseSha}`);
    expect(git(fx.remote, "show", `${head}:shared.txt`)).toBe("from a and b");
    expect(fx.diffNames("feature/a", "feature/b")).toEqual(["shared.txt"]);
  });

  test("the merge fallback pushes with the lease", async () => {
    const { aHead, bHead } = stackWithResolvedMerge();
    let moved = "";
    const stack = fx.stack({
      prepare: () => {
        fx.branch("feature/b", bHead);
        moved = fx.commit("b2.txt", "b2\n", "b2");
        fx.push("feature/b");
      },
    });

    const result = await stack.restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [aHead],
    });

    expect(result.kind).toBe("stale");
    expect(fx.remoteHead("feature/b")).toBe(moved);
  });

  test("a base that also conflicts with a merge is left for conflict resolution", async () => {
    const { aHead, bHead } = stackWithResolvedMerge();
    fx.commit("shared.txt", "a again\n", "a4");
    fx.push("feature/a");

    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [aHead],
    });

    expect(result).toMatchObject({ kind: "conflict" });
    expect(result).not.toHaveProperty("mergesCleanly");
    expect(fx.remoteHead("feature/b")).toBe(bHead);
  });

  test("a clean merge that would revive commits the base dropped is not pushed", async () => {
    const { bHead } = stackWithResolvedMerge();
    // A is rewritten: a3 is amended away from the head B was recorded on.
    const recorded = fx.remoteHead("feature/a");
    await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [],
    });
    const restacked = fx.remoteHead("feature/b");
    git(fx.work, "checkout", "feature/a");
    git(fx.work, "reset", "--hard", "HEAD~1");
    fx.commit("a4.txt", "a4\n", "rewritten");
    fx.push("feature/a");

    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: restacked,
      onto: "feature/a",
      oldBaseCandidates: [recorded],
    });

    expect(result).toMatchObject({ kind: "conflict", mergesCleanly: true });
    expect(fx.remoteHead("feature/b")).toBe(restacked);
  });

  test("after a squash merge, a resolved conflict with main is kept by merging main", async () => {
    const { aHead } = stackAB();
    // B and main change the same file; conflict resolution merges main into B.
    fx.branch("feature/b", "feature/b");
    git(fx.work, "checkout", "feature/b");
    fx.commit("shared.txt", "from b\n", "b2");
    git(fx.work, "checkout", "main");
    fx.commit("shared.txt", "from main\n", "m1");
    fx.push("main");
    git(fx.work, "checkout", "feature/b");
    expect(() => git(fx.work, "merge", "main")).toThrow();
    const bHead = fx.commit("shared.txt", "from main and b\n", "resolve");
    fx.push("feature/b");
    fx.squashMerge("feature/a");

    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "main",
      oldBaseCandidates: [aHead],
      mergedBaseHead: aHead,
    });

    expect(result).toMatchObject({ kind: "restacked", merged: true });
    expect(fx.diffNames("main", "feature/b")).toEqual(["b.txt", "shared.txt"]);
  });

  /** B and main change shared.txt and conflict resolution merges main into B. */
  function resolveMainIntoB(): string {
    git(fx.work, "checkout", "feature/b");
    fx.commit("shared.txt", "from b\n", "b2");
    git(fx.work, "checkout", "main");
    fx.commit("shared.txt", "from main\n", "m1");
    fx.commit("main-only.txt", "m\n", "m2");
    fx.push("main");
    git(fx.work, "checkout", "feature/b");
    expect(() => git(fx.work, "merge", "main")).toThrow();
    const bHead = fx.commit("shared.txt", "from main and b\n", "resolve");
    fx.push("feature/b");
    return bHead;
  }

  function revertOnMain(commit: string): void {
    git(fx.work, "checkout", "main");
    git(fx.work, "revert", "--no-edit", commit);
    fx.push("main");
  }

  function restackOntoMain(
    bHead: string,
    mergedBaseHead: string,
    oldBaseCandidates = [mergedBaseHead],
    stack = fx.stack(),
  ) {
    return stack.restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "main",
      oldBaseCandidates,
      mergedBaseHead,
    });
  }

  test("a squash-merged base main then reverted stays reverted", async () => {
    const { aHead } = stackAB();
    const bHead = resolveMainIntoB();
    fx.squashMerge("feature/a");
    revertOnMain("HEAD");

    const result = await restackOntoMain(bHead, aHead);

    expect(result).toMatchObject({ kind: "restacked", merged: true });
    const head = fx.remoteHead("feature/b");
    expect(git(fx.remote, "log", "-1", "--format=%P", head)).toBe(
      `${bHead} ${fx.remoteHead("main")}`,
    );
    expect(fx.diffNames("main", "feature/b")).toEqual(["b.txt", "shared.txt"]);
  });

  test("a host with no git identity can merge past a squash-then-revert", async () => {
    const { aHead } = stackAB();
    const bHead = resolveMainIntoB();
    fx.squashMerge("feature/a");
    revertOnMain("HEAD");
    const stack = fx.stack({
      env: noIdentityEnv(),
      prepare: (cwd) => git(cwd, "config", "user.useConfigOnly", "true"),
    });

    const result = await restackOntoMain(bHead, aHead, [aHead], stack);

    expect(result).toMatchObject({ kind: "restacked", merged: true });
    expect(git(fx.remote, "log", "-1", "--format=%an %cn", "feature/b")).toBe("Test Test");
  });

  test("after a squash merge, a revert of merged-in main work stays reverted", async () => {
    const { aHead } = stackAB();
    const bHead = resolveMainIntoB();
    fx.squashMerge("feature/a");
    revertOnMain("HEAD~1"); // m2, which B already merged

    const result = await restackOntoMain(bHead, aHead);

    expect(result).toMatchObject({ kind: "restacked", merged: true });
    expect(fx.diffNames("main", "feature/b")).toEqual(["b.txt", "shared.txt"]);
  });

  test("a reverted base file the branch also changed is left for a person", async () => {
    const { aHead } = stackAB();
    git(fx.work, "checkout", "feature/b");
    fx.commit("a.txt", "a1\na2\nfrom b\n", "b edits a");
    const bHead = resolveMainIntoB();
    fx.squashMerge("feature/a");
    revertOnMain("HEAD");

    const result = await restackOntoMain(bHead, aHead);

    expect(result).toMatchObject({ kind: "conflict", mergesCleanly: true });
    expect(fx.remoteHead("feature/b")).toBe(bHead);
  });

  test.each([
    ["kept", false],
    ["deleted and only fetchable by SHA", true],
  ])("a base that moved before its squash merge, branch %s", async (_name, deleted) => {
    fx.branch("feature/a", "main");
    fx.commit("a.txt", "a1\n", "a1");
    const aOld = fx.commit("drop.txt", "drop\n", "a1 extra");
    fx.push("feature/a");
    fx.branch("feature/b", "feature/a");
    fx.commit("b.txt", "b1\n", "b1");
    const bHead = resolveMainIntoB();
    // A gets a review fix, and is squash-merged before B is restacked.
    git(fx.work, "checkout", "feature/a");
    git(fx.work, "rm", "--quiet", "drop.txt");
    const aFinal = fx.commit("fix.txt", "fix\n", "a2");
    fx.push("feature/a");
    fx.squashMerge("feature/a");
    if (deleted) git(fx.work, "push", "origin", "--delete", "feature/a");
    const stack = fx.stack({
      cloneArgs: ["--no-local"],
      prepare: (cwd) => {
        const has = Bun.spawnSync(["git", "cat-file", "-e", aFinal], { cwd, stderr: "pipe" });
        expect(has.exitCode === 0).toBe(!deleted);
      },
    });

    const result = await restackOntoMain(bHead, aFinal, [aFinal, aOld], stack);

    expect(result).toMatchObject({ kind: "restacked", merged: true });
    expect(fx.diffNames("main", "feature/b")).toEqual(["b.txt", "shared.txt"]);
  });

  test("chain A → B → C: B follows A's review fix, then C follows B's new head", async () => {
    const { aHead, bHead } = stackAB();
    fx.branch("feature/c", "feature/b");
    const cHead = fx.commit("c.txt", "c1\n", "c1");
    fx.push("feature/c");
    // A gets a review fix.
    fx.branch("feature/a", "origin/feature/a");
    fx.commit("a.txt", "a1\na2\nfix\n", "review fix");
    fx.push("feature/a");
    const stack = fx.stack();

    const b = await stack.restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [aHead],
    });
    expect(b.kind).toBe("restacked");
    expect(fx.commitCount("feature/a", "feature/b")).toBe(1);

    const c = await stack.restack({
      repo: "backend",
      branch: "feature/c",
      expectedHeadSha: cHead,
      onto: "feature/b",
      oldBaseCandidates: [bHead],
    });
    expect(c.kind).toBe("restacked");
    expect(fx.commitCount("feature/b", "feature/c")).toBe(1);
    expect(fx.diffNames("feature/b", "feature/c")).toEqual(["c.txt"]);
    expect(fx.commitCount("main", "feature/c")).toBe(5);
  });

  test("base amended and force-pushed: the recorded base head strips A's old commits", async () => {
    const { aHead, bHead } = stackAB();
    // A's review fix is folded in by amending, then force-pushed.
    fx.branch("feature/a", "origin/feature/a");
    git(fx.work, "reset", "--hard", "HEAD~1");
    writeFileSync(join(fx.work, "a.txt"), "a1\na2-fixed\n");
    git(fx.work, "commit", "-am", "a2 (amended)");
    fx.push("feature/a");

    // The plain merge-base fallback (no recorded head) replays A's old a2 onto
    // the rewritten A: it conflicts on a.txt.
    const fallback = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [],
    });
    expect(fallback.kind).toBe("conflict");
    expect(fx.remoteHead("feature/b")).toBe(bHead);

    // With the base head recorded when B's run started, only B's commit moves.
    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [aHead],
    });
    expect(result.kind).toBe("restacked");
    expect(fx.commitCount("feature/a", "feature/b")).toBe(1);
    expect(fx.diffNames("feature/a", "feature/b")).toEqual(["b.txt"]);
  });

  test("a push the remote's pre-receive hook declines is push-rejected, not stale", async () => {
    const { aHead, bHead } = stackAB();
    fx.squashMerge("feature/a");
    const hook = join(fx.remote, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'protected branch hook declined' >&2\nexit 1\n");
    chmodSync(hook, 0o755);

    const result = await fx.stack().restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "main",
      oldBaseCandidates: [aHead],
    });

    expect(result.kind).toBe("push-rejected");
    expect(fx.remoteHead("feature/b")).toBe(bHead);
  });

  test("a branch pushed between fetch and push fails the lease as stale", async () => {
    const { aHead, bHead } = stackAB();
    fx.squashMerge("feature/a");
    let moved = "";
    const stack = fx.stack({
      // The checkout has fetched bHead; someone pushes B right after.
      prepare: () => {
        fx.branch("feature/b", bHead);
        moved = fx.commit("b2.txt", "b2\n", "b2");
        fx.push("feature/b");
      },
    });

    const result = await stack.restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "main",
      oldBaseCandidates: [aHead],
    });

    expect(result).toMatchObject({ kind: "stale", detail: expect.stringContaining("stale info") });
    expect(fx.remoteHead("feature/b")).toBe(moved);
  });

  test("a branch already on its base is up to date; a moved branch is stale", async () => {
    const { bHead } = stackAB();
    const stack = fx.stack();
    const upToDate = await stack.restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: bHead,
      onto: "feature/a",
      oldBaseCandidates: [],
    });
    expect(upToDate).toEqual({ kind: "up-to-date", baseSha: fx.remoteHead("feature/a") });

    const stale = await stack.restack({
      repo: "backend",
      branch: "feature/b",
      expectedHeadSha: "0".repeat(40),
      onto: "main",
      oldBaseCandidates: [],
    });
    expect(stale.kind).toBe("stale");
    expect(fx.remoteHead("feature/b")).toBe(bHead);
  });
});
