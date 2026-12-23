import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
// oxlint-disable-next-line import/no-namespace -- spyOn needs the module namespace to stub the hook spawn
import * as childProcess from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { Utils } from "../src/lib/utils";

const hasPrePushHook = (cwd: string) => Utils.hasPrePushHook(cwd);

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "git-hooks-detect-"));
  childProcess.execFileSync("git", ["init", "-q"], { cwd: repo });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

function writeHook(dir: string, mode: number): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "pre-push");
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, mode);
}

describe("hasPrePushHook", () => {
  test("false without a hook, or with a non-executable one", async () => {
    expect(await hasPrePushHook(repo)).toBe(false);
    writeHook(join(repo, ".git", "hooks"), 0o644);
    expect(await hasPrePushHook(repo)).toBe(false);
  });

  test("true for an executable hook in .git/hooks", async () => {
    writeHook(join(repo, ".git", "hooks"), 0o755);
    expect(await hasPrePushHook(repo)).toBe(true);
  });

  test("follows a relative core.hooksPath", async () => {
    childProcess.execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: repo });
    writeHook(join(repo, ".githooks"), 0o755);
    expect(await hasPrePushHook(repo)).toBe(true);
  });
});

describe("runPrePushHookLocally", () => {
  function setUpPushableRepo(): void {
    writeHook(join(repo, ".git", "hooks"), 0o755);
    childProcess.execFileSync("git", ["remote", "add", "origin", repo], { cwd: repo });
    childProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@test.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "a",
      ],
      { cwd: repo },
    );
  }

  test("passes when the hook exits without reading its stdin", async () => {
    setUpPushableRepo();
    // Whether a real write hits the closed pipe depends on timing, so raise the error directly.
    const spawn = childProcess.spawn;
    const spawned = spyOn(childProcess, "spawn").mockImplementation(((...args: unknown[]) => {
      const child = Reflect.apply(spawn, childProcess, args) as ReturnType<typeof spawn>;
      if (String(args[0]).endsWith("pre-push")) {
        child.once("exit", () => {
          child.stdin?.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        });
      }
      return child;
    }) as typeof spawn);

    try {
      expect(await Utils.runPrePushHookLocally({ cwd: repo })).toMatchObject({ success: true });
    } finally {
      spawned.mockRestore();
    }
  });

  // Whether the hook is gone before stdin is written is a race, so run it often.
  test("passes a real hook that exits without reading stdin, over many runs", async () => {
    setUpPushableRepo();

    for (let i = 0; i < 10; i++) {
      const results = await Promise.all(
        Array.from({ length: 16 }, () => Utils.runPrePushHookLocally({ cwd: repo })),
      );
      expect(results.filter((result) => !result.success)).toEqual([]);
    }
  });
});
