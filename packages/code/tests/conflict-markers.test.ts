import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { attemptMerge } from "../src/lib/review/conflict-merge";
import type { MergeAttempt } from "../src/lib/review/conflict-merge";

const DOC_BLOCK = "<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> origin/main\n";

describe("conflict markers left in a merge", () => {
  let repo: string;
  let agentRuns: number;
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;

  function git(...args: string[]): string {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  }
  const read = (path: string) => readFileSync(join(repo, path), "utf8");
  const write = (path: string, content: string | Buffer) =>
    writeFileSync(join(repo, path), content);

  /** Commit the change on the current branch, deletions included. */
  function commit(change: () => void): void {
    change();
    git("add", "-A");
    git("commit", "-qm", "change");
  }

  /** `base` on both branches, then one conflicting commit on each; leaves `feature` checked out. */
  function diverge(base: () => void, ours: () => void, theirs: () => void): void {
    commit(base);
    git("checkout", "-qb", "feature");
    commit(ours);
    git("checkout", "-q", "main");
    commit(theirs);
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "feature");
  }

  function divergeText(base: string, ours: string, theirs: string): void {
    diverge(
      () => write("a.md", base),
      () => write("a.md", ours),
      () => write("a.md", theirs),
    );
  }

  async function merge(resolve: () => void): Promise<MergeAttempt> {
    return await attemptMerge({
      workDir: repo,
      baseRef: "main",
      branch: "feature",
      verbose: false,
      installFatal: false,
      agentRunner: async () => {
        agentRuns++;
        resolve();
        git("add", "-A");
        return { success: true, output: "done" };
      },
    });
  }

  /** The merge was refused for markers and `feature` is back at `head`, clean. */
  function expectRejected(result: MergeAttempt, head: string, path = "a.md"): void {
    expect(result).toEqual({
      kind: "aborted",
      message: `agent left conflict markers in ${path}; merge aborted`,
    });
    expect(git("rev-parse", "feature")).toBe(head);
    expect(git("status", "--porcelain")).toBe("");
    expect(existsSync(join(repo, ".git/MERGE_HEAD"))).toBe(false);
  }

  beforeEach(() => {
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    agentRuns = 0;
    repo = mkdtempSync(join(tmpdir(), "devintern-conflict-markers-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@test.com");
    git("config", "user.name", "Test");
  });

  afterEach(() => {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    rmSync(repo, { recursive: true, force: true });
  });

  test("rejects staged markers", async () => {
    divergeText("base\n", "ours\n", "theirs\n");
    const head = git("rev-parse", "HEAD");
    expectRejected(await merge(() => {}), head);
  });

  test("rejects committed markers and returns the branch to its pre-merge commit", async () => {
    divergeText("base\n", "ours\n", "theirs\n");
    const head = git("rev-parse", "HEAD");
    const result = await merge(() => {
      git("add", "-A");
      git("commit", "--no-edit");
      expect(git("rev-parse", "HEAD")).not.toBe(head);
    });
    expectRejected(result, head);
  });

  for (const line of ["<<<<<<< HEAD", ">>>>>>> origin/main", "||||||| 1234567", "<<<<<<< HEAD\r"]) {
    test(`rejects a single leftover ${JSON.stringify(line)} line`, async () => {
      divergeText("base\n", "ours\n", "theirs\n");
      const head = git("rev-parse", "HEAD");
      expectRejected(await merge(() => write("a.md", `merged\n${line}\nrest\n`)), head);
    });
  }

  test("accepts a proper resolution, including a new Markdown underline", async () => {
    divergeText("base\n", "ours\n", "theirs\n");
    const result = await merge(() => write("a.md", "Title\n=======\nours and theirs\n"));
    expect(result).toEqual({ kind: "ok", outcome: "resolved" });
    expect(git("show", "HEAD:a.md")).toContain("ours and theirs");
    expect(git("rev-list", "--parents", "-1", "HEAD").split(" ")).toHaveLength(3);
  });

  test("a file that already documented markers only blocks when the merge adds more", async () => {
    divergeText(`${DOC_BLOCK}base\n`, `${DOC_BLOCK}ours\n`, `${DOC_BLOCK}theirs\n`);
    const head = git("rev-parse", "HEAD");
    expectRejected(await merge(() => {}), head);

    const resolved = await merge(() => write("a.md", `${DOC_BLOCK}both\n`));
    expect(resolved).toEqual({ kind: "ok", outcome: "resolved" });
  });

  test("keeps marker examples that each side added", async () => {
    divergeText("base\n", `ours\n${DOC_BLOCK}`, `theirs\n${DOC_BLOCK}`);
    const result = await merge(() => write("a.md", `ours\n${DOC_BLOCK}theirs\n${DOC_BLOCK}`));
    expect(result).toEqual({ kind: "ok", outcome: "resolved" });
  });

  test("accepts a conflicted file the resolution deletes", async () => {
    diverge(
      () => write("a.md", "base\n"),
      () => write("a.md", "ours\n"),
      () => {
        git("rm", "-q", "a.md");
        write("other.md", "x\n");
      },
    );
    const result = await merge(() => git("rm", "-q", "a.md"));
    expect(result).toEqual({ kind: "ok", outcome: "resolved" });
    expect(existsSync(join(repo, "a.md"))).toBe(false);
  });

  test("finds markers in a file the resolution moved", async () => {
    divergeText("base\n", "ours\n", "theirs\n");
    const head = git("rev-parse", "HEAD");
    const result = await merge(() => {
      git("add", "-A");
      git("mv", "a.md", "moved to.md");
    });
    expectRejected(result, head, "moved to.md");
  });

  const renamed = (to: string, text: string) => () => {
    git("mv", "a.md", to);
    write(to, text);
  };
  const LONG = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");

  test("reads the other side's version of a renamed file under its old name", async () => {
    diverge(
      () => write("a.md", `${LONG}base\n`),
      renamed("ünïcode name.md", `${LONG}ours\n`),
      () => write("a.md", `${LONG}theirs\n${DOC_BLOCK}`),
    );
    const result = await merge(() => write("ünïcode name.md", `${LONG}ours\ntheirs\n${DOC_BLOCK}`));
    expect(result).toEqual({ kind: "ok", outcome: "resolved" });
  });

  test("rejects markers in a file both sides renamed differently", async () => {
    diverge(
      () => write("a.md", `${LONG}base\n`),
      renamed("b.md", `${LONG}ours\n`),
      renamed("c.md", `${LONG}theirs\n`),
    );
    const head = git("rev-parse", "HEAD");
    const result = await merge(() => {
      expect(read("b.md")).toContain("<<<<<<<");
      git("add", "-A");
      git("rm", "-qf", "c.md");
    });
    expectRejected(result, head, "b.md");
  });

  test("ignores marker-like bytes in a binary file", async () => {
    const binary = (text: string) => () => write("a.bin", Buffer.from(`\0\n${text}\n`));
    diverge(binary("base"), binary("ours"), binary("theirs"));
    const result = await merge(binary("<<<<<<< HEAD"));
    expect(result).toEqual({ kind: "ok", outcome: "resolved" });
  });

  describe("with git rerere", () => {
    const STRAY = "ours\ntheirs\n>>>>>>> origin/main\n";

    beforeEach(() => {
      git("config", "rerere.enabled", "true");
      git("config", "rerere.autoUpdate", "true");
      divergeText("base\n", "ours\n", "theirs\n");
    });

    test("a rejected resolution is not replayed on the next attempt", async () => {
      const head = git("rev-parse", "HEAD");
      const result = await merge(() => {
        write("a.md", STRAY);
        git("add", "-A");
        git("commit", "--no-edit");
      });
      expectRejected(result, head);
      expect(await merge(() => write("a.md", "both\n"))).toEqual({
        kind: "ok",
        outcome: "resolved",
      });
      expect(agentRuns).toBe(2);
    });

    test("rejects a recorded resolution that kept a marker, then asks the agent", async () => {
      const head = git("rev-parse", "HEAD");
      // Recorded before this check existed, or by a person.
      spawnSync("git", ["merge", "origin/main"], { cwd: repo });
      write("a.md", STRAY);
      git("add", "-A");
      git("commit", "--no-edit");
      git("reset", "-q", "--hard", head);

      const replayed = await merge(() => {});
      expect(replayed).toEqual({
        kind: "aborted",
        message: "replayed resolution left conflict markers in a.md; merge aborted",
      });
      expect(agentRuns).toBe(0);
      expect(git("rev-parse", "feature")).toBe(head);

      const retried = await merge(() => write("a.md", "both\n"));
      expect(retried).toEqual({ kind: "ok", outcome: "resolved" });
      expect(agentRuns).toBe(1);
    });

    for (const committed of [false, true]) {
      test(`rejects markers added while fixing a replayed merge (committed: ${committed})`, async () => {
        const head = git("rev-parse", "HEAD");
        expect(await merge(() => write("a.md", "both\n"))).toMatchObject({ kind: "ok" });
        git("reset", "-q", "--hard", head);
        writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

        const result = await merge(() => {
          write("a.md", STRAY);
          git("add", "-A");
          if (committed) git("commit", "--no-edit", "--no-verify");
        });
        expectRejected(result, head);
        expect(agentRuns).toBe(2);
      });
    }
  });
});
