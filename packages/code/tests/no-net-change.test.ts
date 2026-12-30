/** `emptyAgainstTarget` against real repositories: what counts as a net change. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAgainstTarget } from "../src/lib/agent/no-net-change";

const BRANCH = "feature/task-1";
let root: string;
let cwd: string;

function git(...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.email=t@t.co", "-c", "user.name=T", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(file: string, content: string): void {
  writeFileSync(join(cwd, file), content);
  git("add", "-A");
  git("commit", "-qm", `edit ${file}`);
}

function check(
  options: { target?: string; state?: "open" | "closed" | "none"; createPr?: boolean } = {},
): Promise<string | undefined> {
  return emptyAgainstTarget(
    {
      enableGit: true,
      createPr: options.createPr ?? true,
      task: {},
      prTargetBranch: options.target ?? "main",
    },
    { cwd, changeRequestState: async () => options.state },
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "no-net-change-"));
  cwd = root;
  git("init", "-q", "--bare", "remote.git");
  git("init", "-q", "-b", "main", "work");
  cwd = join(root, "work");
  git("remote", "add", "origin", join(root, "remote.git"));
  git("config", "core.fileMode", "true");
  commit("a.txt", "v1\n");
  git("push", "-q", "origin", "main");
  git("checkout", "-qb", BRANCH);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("emptyAgainstTarget", () => {
  test("commits that cancel out are empty, also after the target moved on", async () => {
    commit("a.txt", "v2\n");
    commit("a.txt", "v1\n");
    expect(await check()).toBe("main");
    expect(await check({ target: "origin/main" })).toBe("main");
    expect(await check({ createPr: false })).toBeUndefined();

    git("checkout", "-q", "main");
    commit("b.txt", "other work\n");
    git("push", "-q", "origin", "main");
    git("checkout", "-q", BRANCH);
    expect(await check()).toBe("main");
  });

  test("several commits with a remaining change are not empty", async () => {
    commit("a.txt", "v2\n");
    commit("b.txt", "new\n");
    commit("a.txt", "v1\n");
    expect(await check()).toBeUndefined();
  });

  test("a mode-only change is a change", async () => {
    chmodSync(join(cwd, "a.txt"), 0o755);
    git("commit", "-qam", "make executable");
    expect(await check()).toBeUndefined();
  });

  test("an added empty file is a change", async () => {
    commit("empty.txt", "");
    expect(await check()).toBeUndefined();
  });

  test("a stacked branch is compared with its own base", async () => {
    commit("parent.txt", "parent\n");
    git("push", "-q", "origin", `${BRANCH}:refs/heads/feature/parent`);
    git("fetch", "-q", "origin");
    commit("a.txt", "v2\n");
    commit("a.txt", "v1\n");
    expect(await check({ target: "feature/parent" })).toBe("feature/parent");
    expect(await check()).toBeUndefined();
  });

  test("a target git does not know is published as before", async () => {
    git("branch", "local-only");
    expect(await check({ target: "local-only" })).toBeUndefined();
  });

  test("a pushed branch is held only when it has no open pull request", async () => {
    commit("a.txt", "v2\n");
    git("push", "-q", "origin", BRANCH);
    commit("a.txt", "v1\n");
    expect(await check({ state: "open" })).toBeUndefined();
    expect(await check({ state: undefined })).toBeUndefined();
    expect(await check({ state: "none" })).toBe("main");
    expect(await check({ state: "closed" })).toBe("main");
  });

  test("an unreachable remote is published as before", async () => {
    commit("a.txt", "v2\n");
    commit("a.txt", "v1\n");
    git("remote", "set-url", "origin", join(root, "gone.git"));
    expect(await check()).toBeUndefined();
  });
});
