import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkoutHead, headMoveReport } from "./setup/checkout-head";

/** Contract of the runner's check that tests never move the real checkout's HEAD. */
describe("checkout HEAD guard", () => {
  let dir: string;
  let repo: string;
  let traceFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "checkout-head-guard-"));
    repo = join(dir, "repo");
    traceFile = join(dir, "trace.jsonl");
    git(dir, ["init", "--quiet", repo]);
    commit(repo, "first");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function git(cwd: string, args: string[], trace = "0"): void {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: { ...process.env, GIT_TRACE2_EVENT: trace },
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }

  function commit(cwd: string, message: string, trace?: string): void {
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
    const args = ["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty"];
    git(cwd, [...identity, ...args, "-m", message], trace);
  }

  test("a move by a git command of the tests is a failure naming both commits", async () => {
    const before = checkoutHead(repo);
    commit(repo, "second", traceFile);
    const after = checkoutHead(repo);

    const report = await headMoveReport(before, after, traceFile);

    expect(before?.commit).not.toBe(after?.commit);
    expect(report?.causedByTests).toBe(true);
    expect(report?.message).toContain(`from ${before?.commit} to ${after?.commit}`);
    expect(report?.message).toContain("-m second");
  });

  test("a move by another process is only reported", async () => {
    // The tests read this checkout and commit in another repository meanwhile.
    const other = join(dir, "other");
    git(dir, ["init", "--quiet", other], traceFile);
    commit(other, "fixture commit", traceFile);
    git(repo, ["branch", "--show-current"], traceFile);
    const before = checkoutHead(repo);
    commit(repo, "someone else's commit");

    const report = await headMoveReport(before, checkoutHead(repo), traceFile);

    expect(report?.causedByTests).toBe(false);
  });

  test("an unmoved HEAD or no git checkout is not reported", async () => {
    const head = checkoutHead(repo);
    expect(await headMoveReport(head, checkoutHead(repo), traceFile)).toBeUndefined();
    expect(checkoutHead(dir)).toBeUndefined();
    expect(await headMoveReport(undefined, undefined, traceFile)).toBeUndefined();
  });
});
