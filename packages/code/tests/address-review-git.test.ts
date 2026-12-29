/**
 * How `address-review` commits and pushes a review fix through git hook
 * failures: what each attempt calls, what it prints, and how a final failure is
 * classified.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";
import { failureFromError } from "../src/lib/state/run-outcome";

const realFixer = { ...(await import("../src/lib/agent/git-hook-fixer")) };

let calls: string[] = [];
/** Outcome of each successive hook-fix agent run. */
let fixes: Array<boolean | Error> = [];
let fixerArgs: unknown[][] = [];
let commitAlreadyComplete = false;

mock.module("../src/lib/agent/git-hook-fixer", () => ({
  ...realFixer,
  runAgentHarnessToFixGitHook: async (...args: unknown[]) => {
    calls.push("fix");
    fixerArgs.push(args);
    const outcome = fixes.shift() ?? false;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  },
  isCommitAlreadyComplete: async (cwd?: string) => {
    calls.push(`check ${cwd}`);
    return commitAlreadyComplete;
  },
}));

const { Utils } = await import("../src/lib/utils");
const { commitWithHookRetry, pushWithHookRetry } = await import("../src/lib/review/address");

afterAll(() => {
  mock.module("../src/lib/agent/git-hook-fixer", () => ({ ...realFixer }));
});

interface Step {
  success: boolean;
  hookError?: string;
  remoteRejection?: boolean;
  message: string;
}

const OK: Step = { success: true, message: "done" };
const HOOK: Step = { success: false, hookError: "lint failed", message: "hook rejected" };
const OTHER: Step = { success: false, message: "index locked" };

const harness = { name: "fake", displayName: "Fake" } as AgentHarness;
const gitAuthor = { name: "bot", email: "bot@example.com" };
const lease = { branch: "feature/x", sha: "abc123" };

let restores: Array<() => void> = [];
let gitArgs: unknown[][] = [];

/** Answer successive git operations with `steps`, repeating the last one. */
function git(method: "commitChanges" | "pushCurrentBranch", ...steps: Step[]): void {
  const spy = spyOn(Utils, method).mockImplementation((async (...args: unknown[]) => {
    calls.push("git");
    gitArgs.push(args);
    return steps.length > 1 ? steps.shift()! : steps[0]!;
  }) as never);
  restores.push(() => spy.mockRestore());
}

/** The error `operation` rejects with; fails the test when it resolves. */
async function failureOf(operation: Promise<void>): Promise<Error> {
  try {
    await operation;
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected the operation to fail");
}

beforeEach(() => {
  calls = [];
  fixes = [];
  fixerArgs = [];
  gitArgs = [];
  commitAlreadyComplete = false;
  for (const method of ["log", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((line: unknown) => {
      calls.push(`${method}:${String(line)}`);
    });
    restores.push(() => spy.mockRestore());
  }
});

afterEach(() => {
  for (const restore of restores) restore();
  restores = [];
});

describe("commitWithHookRetry", () => {
  const commit = (hookRetries = 2) =>
    commitWithHookRetry({
      workDir: "/nowhere",
      prNumber: 7,
      commitSummary: "Address review feedback from ann",
      verbose: false,
      gitAuthor,
      hookRetries,
      harness,
      executablePath: "/fake/agent",
      maxTurns: 9,
      prBranch: "feature/x",
    });

  test("commits on the first attempt", async () => {
    git("commitChanges", OK);
    await commit();
    expect(calls).toEqual(["git", "log:✅ Changes committed successfully"]);
    expect(gitArgs[0]).toEqual([
      "PR-7",
      "Address review feedback from ann",
      { verbose: false, author: gitAuthor, cwd: "/nowhere" },
    ]);
  });

  test("retries after the agent fixes the hook", async () => {
    git("commitChanges", HOOK, OK);
    fixes = [true];
    await commit();
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Git hook failed (attempt 1/3)",
      "fix",
      "check /nowhere",
      "log:\n🔄 Retrying commit after Fake fixed the issues...",
      "git",
      "log:✅ Changes committed successfully",
    ]);
    expect(fixerArgs[0]).toEqual([
      "commit",
      harness,
      "/fake/agent",
      9,
      { hookError: "lint failed", cwd: "/nowhere", expectedBranch: "feature/x" },
    ]);
  });

  test("accepts a commit the hook fix already made", async () => {
    git("commitChanges", HOOK);
    fixes = [true];
    commitAlreadyComplete = true;
    await commit();
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Git hook failed (attempt 1/3)",
      "fix",
      "check /nowhere",
      "log:✅ Commit already completed during hook fix",
    ]);
  });

  test("gives up when the agent cannot fix the hook", async () => {
    git("commitChanges", HOOK);
    const error = await failureOf(commit());
    expect(error.message).toBe("Failed to commit changes after retries");
    expect(failureFromError(error, "commit")).toMatchObject({ outcomeClass: "agent" });
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Git hook failed (attempt 1/3)",
      "fix",
      "log:\n❌ Could not fix git hook errors automatically",
    ]);
  });

  test("gives up when the retry budget is spent", async () => {
    git("commitChanges", HOOK);
    fixes = [true, true];
    const error = await failureOf(commit());
    expect(error.message).toBe("Commit failed: hook rejected");
    expect(failureFromError(error, "commit")).toMatchObject({ outcomeClass: "agent" });
    expect(calls.filter((call) => call === "git")).toHaveLength(3);
    expect(calls.filter((call) => call === "fix")).toHaveLength(2);
    expect(calls.slice(-2)).toEqual([
      "log:\n❌ Max retries (2) exceeded for git hook fixes",
      "error:\n❌ Failed to commit changes: hook rejected",
    ]);
  });

  test("runs no fix when no retries are allowed", async () => {
    git("commitChanges", HOOK);
    expect((await failureOf(commit(0))).message).toBe("Commit failed: hook rejected");
    expect(calls).toEqual([
      "git",
      "log:\n❌ Max retries (0) exceeded for git hook fixes",
      "error:\n❌ Failed to commit changes: hook rejected",
    ]);
  });

  test("does not run the agent for a failure that is not a hook", async () => {
    git("commitChanges", OTHER);
    const error = await failureOf(commit());
    expect(error.message).toBe("Commit failed: index locked");
    expect(failureFromError(error, "commit")).toMatchObject({ outcomeClass: "agent" });
    expect(calls).toEqual(["git", "error:\n❌ Failed to commit changes: index locked"]);
  });

  test("a hook failure stays the agent's even when its output reads like the environment", async () => {
    const message = "connect ECONNREFUSED 127.0.0.1:5432";
    git("commitChanges", { success: false, hookError: message, message });
    const error = await failureOf(commit(0));
    expect(failureFromError(error, "commit")).toMatchObject({ outcomeClass: "agent" });
  });

  test("makes no attempt when HOOK_RETRIES is not a number", async () => {
    git("commitChanges", OK);
    const error = await failureOf(commit(Number.NaN));
    expect(error.message).toBe("Failed to commit changes after retries");
    expect(calls).toEqual([]);
  });

  test("lets a usage limit from the fix run through", async () => {
    git("commitChanges", HOOK);
    fixes = [new UsageLimitError()];
    expect(await failureOf(commit())).toBeInstanceOf(UsageLimitError);
  });
});

describe("pushWithHookRetry", () => {
  const push = (hookRetries = 2) =>
    pushWithHookRetry({
      workDir: "/nowhere",
      verbose: false,
      hookRetries,
      harness,
      executablePath: "/fake/agent",
      maxTurns: 9,
      prBranch: "feature/x",
      lease,
    });

  test("retries with the lease after the agent fixes the hook", async () => {
    git("pushCurrentBranch", HOOK, OK);
    fixes = [true];
    await push();
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Git pre-push hook failed (attempt 1/3)",
      "fix",
      "log:\n🔄 Retrying push after Fake fixed and amended the commit...",
      "git",
      "log:✅ Changes pushed successfully",
    ]);
    expect(gitArgs[1]).toEqual([
      { verbose: false, cwd: "/nowhere", expectedBranch: "feature/x", lease },
    ]);
    expect(fixerArgs[0]).toEqual([
      "push",
      harness,
      "/fake/agent",
      9,
      { hookError: "lint failed", cwd: "/nowhere", expectedBranch: "feature/x", lease },
    ]);
  });

  test("gives up when the agent cannot fix the hook", async () => {
    git("pushCurrentBranch", HOOK);
    expect((await failureOf(push())).message).toBe("Failed to push changes after retries");
    expect(calls.slice(-2)).toEqual([
      "fix",
      "log:\n❌ Could not fix git pre-push hook errors automatically",
    ]);
  });

  test("blames the environment when the server refused the push", async () => {
    git("pushCurrentBranch", { ...OTHER, message: "protected branch", remoteRejection: true });
    const error = await failureOf(push());
    expect(error.message).toBe("Push failed: protected branch");
    expect(failureFromError(error, "push")).toMatchObject({ outcomeClass: "environment" });
  });
});
