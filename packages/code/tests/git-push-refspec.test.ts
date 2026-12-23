import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pushChanges } from "../src/lib/review/auto-review-git";
import { Utils } from "../src/lib/utils";

const BRANCH = "feature/dev-1";
const REFSPEC = `refs/heads/${BRANCH}:refs/heads/${BRANCH}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

describe("pushes name both sides of the refspec", () => {
  let testDir: string;
  let repoDir: string;
  let remoteDir: string;

  /** Every ref on the bare remote, by full name. */
  function remoteRefs(): Record<string, string> {
    return Object.fromEntries(
      git(remoteDir, "for-each-ref", "--format=%(refname) %(objectname)")
        .split("\n")
        .map((line) => line.split(" ") as [string, string]),
    );
  }

  function commit(name: string): string {
    writeFileSync(join(repoDir, name), `${name}\n`);
    git(repoDir, "add", name);
    git(repoDir, "commit", "-q", "-m", name);
    return git(repoDir, "rev-parse", "HEAD");
  }

  function amend(): string {
    writeFileSync(join(repoDir, "amended.txt"), "amended\n");
    git(repoDir, "add", "amended.txt");
    git(repoDir, "commit", "-q", "--amend", "--no-edit");
    return git(repoDir, "rev-parse", "HEAD");
  }

  /** Publish the branch without recording it as this test's push under test. */
  function publish(): string {
    const sha = commit("published.txt");
    git(repoDir, "push", "-q", "-u", "origin", REFSPEC);
    return sha;
  }

  /** Run `push` and return the arguments of each `git push` it started, as git saw them. */
  async function pushArgs(push: () => unknown): Promise<string[]> {
    const trace = join(testDir, "trace.log");
    const previous = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    try {
      await push();
    } finally {
      if (previous === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previous;
    }
    return [...readFileSync(trace, "utf8").matchAll(/built-in: git push (.*)$/gm)].map(
      (match) => match[1],
    );
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "push-refspec-"));
    repoDir = join(testDir, "repo");
    remoteDir = join(testDir, "remote.git");
    git(testDir, "init", "-q", "--bare", remoteDir);
    git(testDir, "init", "-q", "-b", "main", repoDir);
    git(repoDir, "config", "user.email", "test@test.com");
    git(repoDir, "config", "user.name", "Test User");
    git(repoDir, "config", "commit.gpgsign", "false");
    git(repoDir, "remote", "add", "origin", remoteDir);
    commit("README.md");
    git(repoDir, "push", "-q", "origin", "main");
    git(repoDir, "checkout", "-q", "-b", BRANCH);
    // A same-named tag, and a configured upstream that points elsewhere, are
    // what a short branch name would leave git to interpret.
    git(repoDir, "tag", BRANCH, "main");
    git(repoDir, "config", "push.default", "upstream");
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  test("a first push creates only the branch and records upstream", async () => {
    const before = remoteRefs();
    const sha = commit("first.txt");

    const args = await pushArgs(async () => {
      expect((await Utils.pushCurrentBranch({ cwd: repoDir })).success).toBe(true);
    });

    expect(args).toEqual([`-u origin ${REFSPEC}`]);
    expect(remoteRefs()).toEqual({ ...before, [`refs/heads/${BRANCH}`]: sha });
    expect(git(repoDir, "config", `branch.${BRANCH}.remote`)).toBe("origin");
    expect(git(repoDir, "config", `branch.${BRANCH}.merge`)).toBe(`refs/heads/${BRANCH}`);
  });

  test("a normal push updates only the branch, whatever its upstream says", async () => {
    publish();
    git(repoDir, "config", `branch.${BRANCH}.merge`, "refs/heads/main");
    const before = remoteRefs();
    const sha = commit("more.txt");

    const args = await pushArgs(async () => {
      expect((await Utils.pushCurrentBranch({ cwd: repoDir })).success).toBe(true);
    });

    expect(args).toEqual([`origin ${REFSPEC}`]);
    expect(remoteRefs()).toEqual({ ...before, [`refs/heads/${BRANCH}`]: sha });
  });

  test("a lease rewrite updates only the branch", async () => {
    const published = publish();
    const before = remoteRefs();
    const sha = amend();

    const args = await pushArgs(async () => {
      const lease = { branch: BRANCH, sha: published };
      expect((await Utils.pushCurrentBranch({ cwd: repoDir, lease })).success).toBe(true);
    });

    expect(args).toEqual([
      `--force-with-lease=refs/heads/${BRANCH}:${published} origin HEAD:refs/heads/${BRANCH}`,
    ]);
    expect(remoteRefs()).toEqual({ ...before, [`refs/heads/${BRANCH}`]: sha });
  });

  test.each([
    { forceWithLease: false, flags: "" },
    { forceWithLease: true, flags: `--force-with-lease=refs/heads/${BRANCH} ` },
  ])(
    "auto-review push (lease: $forceWithLease) updates only the branch",
    async ({ forceWithLease, flags }) => {
      publish();
      git(repoDir, "config", `branch.${BRANCH}.merge`, "refs/heads/main");
      const before = remoteRefs();
      const sha = forceWithLease ? amend() : commit("review-fix.txt");

      const args = await pushArgs(() => pushChanges(BRANCH, repoDir, forceWithLease));

      expect(args).toEqual([`${flags}origin ${REFSPEC}`]);
      expect(remoteRefs()).toEqual({ ...before, [`refs/heads/${BRANCH}`]: sha });
    },
  );
});
