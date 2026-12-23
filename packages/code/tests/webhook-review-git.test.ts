/**
 * How the webhook review publish steps (commit leftovers, validate the pre-push
 * hook, push) retry through git hook failures: what each attempt calls, what it
 * prints, and when it gives up.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { UsageLimitError } from "@devintern/agent-harness";
import type { ReviewGitContext } from "../src/lib/webhook/review-git";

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
  isCommitAlreadyComplete: async () => commitAlreadyComplete,
}));

const { Utils } = await import("../src/lib/utils");
const { commitUncommittedReviewChanges, validateLocalPrePushHook, pushReviewedChanges } =
  await import("../src/lib/webhook/review-git");

afterAll(() => {
  mock.module("../src/lib/agent/git-hook-fixer", () => ({ ...realFixer }));
});

interface Step {
  success: boolean;
  hookError?: string;
  message: string;
}

const OK: Step = { success: true, message: "hook passed" };
const HOOK: Step = { success: false, hookError: "lint failed", message: "hook rejected" };
const OTHER: Step = { success: false, message: "network down" };

const harness = { name: "fake", displayName: "Fake" } as ReviewGitContext["harness"];
const lease = { branch: "feature/x", sha: "abc123" };

function context(hookRetries = 2): ReviewGitContext {
  return {
    owner: "o",
    repo: "r",
    prNumber: 7,
    branch: "feature/x",
    baseBranch: "main",
    worktreePath: "/nowhere",
    config: { debug: false } as ReviewGitContext["config"],
    gitAuthor: { name: "bot", email: "bot@example.com" },
    harness,
    executablePath: "/fake/agent",
    maxTurns: 9,
    hookRetries,
    lease,
  };
}

let restores: Array<() => void> = [];
let gitArgs: unknown[][] = [];

/** Answer successive git operations with `steps`, repeating the last one. */
function git(
  method: "commitChanges" | "runPrePushHookLocally" | "pushCurrentBranch",
  ...steps: Step[]
): void {
  const spy = spyOn(Utils, method).mockImplementation((async (...args: unknown[]) => {
    calls.push("git");
    gitArgs.push(args);
    return steps.length > 1 ? steps.shift()! : steps[0]!;
  }) as never);
  restores.push(() => spy.mockRestore());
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

describe("commitUncommittedReviewChanges", () => {
  test("commits on the first attempt", async () => {
    git("commitChanges", OK);
    expect(await commitUncommittedReviewChanges(context())).toBe(true);
    expect(calls).toEqual(["git", "log:✅ Changes committed successfully"]);
    expect(gitArgs[0]).toEqual([
      "PR-7",
      "Address review feedback",
      { verbose: false, author: { name: "bot", email: "bot@example.com" }, cwd: "/nowhere" },
    ]);
  });

  test("retries after the agent fixes the hook", async () => {
    git("commitChanges", HOOK, OK);
    fixes = [true];
    expect(await commitUncommittedReviewChanges(context())).toBe(true);
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Git pre-commit hook failed (attempt 1/3)",
      "fix",
      "log:\n🔄 Retrying commit after Fake fixed the issues...",
      "git",
      "log:✅ Changes committed successfully",
    ]);
    expect(fixerArgs[0]).toEqual([
      "commit",
      harness,
      "/fake/agent",
      9,
      { cwd: "/nowhere", expectedBranch: "feature/x", hookError: "lint failed" },
    ]);
  });

  test("accepts a commit the hook fix already made", async () => {
    git("commitChanges", HOOK);
    fixes = [true];
    commitAlreadyComplete = true;
    expect(await commitUncommittedReviewChanges(context())).toBe(true);
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Git pre-commit hook failed (attempt 1/3)",
      "fix",
      "log:✅ Commit already completed during hook fix",
    ]);
  });

  test("gives up when the agent cannot fix the hook", async () => {
    git("commitChanges", HOOK);
    expect(await commitUncommittedReviewChanges(context())).toBe(false);
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Git pre-commit hook failed (attempt 1/3)",
      "fix",
      "log:\n❌ Could not fix git hook errors automatically",
      "error:❌ Failed to commit changes after retries",
    ]);
  });

  test("gives up when the retry budget is spent", async () => {
    git("commitChanges", HOOK);
    fixes = [true, true];
    expect(await commitUncommittedReviewChanges(context())).toBe(false);
    expect(calls.filter((c) => c === "git")).toHaveLength(3);
    expect(calls.filter((c) => c === "fix")).toHaveLength(2);
    expect(calls.slice(-2)).toEqual([
      "log:\n❌ Max retries (2) exceeded for git hook fixes",
      "error:\n❌ Failed to commit changes: hook rejected",
    ]);
  });

  test("does not run the agent for a failure that is not a hook", async () => {
    git("commitChanges", OTHER);
    expect(await commitUncommittedReviewChanges(context())).toBe(false);
    expect(calls).toEqual(["git", "error:\n❌ Failed to commit changes: network down"]);
  });

  test("makes no attempt when HOOK_RETRIES is not a number", async () => {
    git("commitChanges", OK);
    expect(await commitUncommittedReviewChanges(context(Number.NaN))).toBe(false);
    expect(calls).toEqual(["error:❌ Failed to commit changes after retries"]);
  });

  test("lets a usage limit from the fix run through", async () => {
    git("commitChanges", HOOK);
    fixes = [new UsageLimitError()];
    await expect(commitUncommittedReviewChanges(context())).rejects.toBeInstanceOf(UsageLimitError);
  });
});

describe("validateLocalPrePushHook", () => {
  const validate = (retries?: number) =>
    validateLocalPrePushHook("initial validation", context(retries));

  test("passes on the first attempt", async () => {
    git("runPrePushHookLocally", OK);
    expect(await validate()).toBe(true);
    expect(calls).toEqual(["git", "log:✅ hook passed"]);
    expect(gitArgs[0]).toEqual([{ verbose: false, cwd: "/nowhere" }]);
  });

  test("reports how many attempts a fixed hook took", async () => {
    git("runPrePushHookLocally", HOOK, OK);
    fixes = [true];
    expect(await validate()).toBe(true);
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Pre-push hook failed during initial validation (attempt 1/3)",
      "fix",
      "log:\n🔄 Retrying local hook validation after Fake fixed the issues...",
      "git",
      "log:✅ Pre-push hook passed after 2 attempt(s)",
    ]);
    expect(fixerArgs[0]).toEqual([
      "push",
      harness,
      "/fake/agent",
      9,
      { cwd: "/nowhere", expectedBranch: "feature/x", hookError: "lint failed", lease },
    ]);
  });

  test("gives up when the agent cannot fix the hook", async () => {
    git("runPrePushHookLocally", HOOK);
    expect(await validate()).toBe(false);
    expect(calls).toEqual([
      "git",
      "log:\n⚠️  Pre-push hook failed during initial validation (attempt 1/3)",
      "fix",
      "log:\n❌ Could not fix pre-push hook errors automatically",
    ]);
  });

  test("gives up when the retry budget is spent", async () => {
    git("runPrePushHookLocally", HOOK);
    fixes = [true, true];
    expect(await validate()).toBe(false);
    expect(calls.slice(-2)).toEqual([
      "log:\n❌ Max retries (2) exceeded for pre-push hook fixes",
      "error:\n❌ Pre-push hook validation failed: hook rejected",
    ]);
  });

  test("does not run the agent for a failure that is not a hook", async () => {
    git("runPrePushHookLocally", OTHER);
    expect(await validate()).toBe(false);
    expect(calls).toEqual(["git", "error:\n❌ Pre-push hook validation failed: network down"]);
  });

  test("fails silently when HOOK_RETRIES is not a number", async () => {
    git("runPrePushHookLocally", OK);
    expect(await validate(Number.NaN)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("pushReviewedChanges", () => {
  const push = (retries?: number, autoReviewRan = false) =>
    pushReviewedChanges(context(retries), 2, autoReviewRan);
  const banner = "log:\n📤 Pushing 2 commit(s)...";

  test("pushes with the lease on the first attempt", async () => {
    git("pushCurrentBranch", OK);
    expect(await push()).toBe(true);
    expect(calls).toEqual([banner, "git", "log:✅ Changes pushed successfully"]);
    expect(gitArgs[0]).toEqual([
      { verbose: false, cwd: "/nowhere", expectedBranch: "feature/x", lease },
    ]);
  });

  test("mentions auto-review commits", async () => {
    git("pushCurrentBranch", OK);
    await push(2, true);
    expect(calls[0]).toBe("log:\n📤 Pushing 2+ auto-review commit(s)...");
  });

  test("retries after the agent fixes the hook", async () => {
    git("pushCurrentBranch", HOOK, OK);
    fixes = [true];
    expect(await push()).toBe(true);
    expect(calls).toEqual([
      banner,
      "git",
      "log:\n⚠️  Git pre-push hook failed during actual push (attempt 1/3)",
      "fix",
      "log:\n🔄 Retrying push after Fake fixed and amended the commit...",
      "git",
      "log:✅ Changes pushed successfully",
    ]);
    expect(fixerArgs[0]).toEqual([
      "push",
      harness,
      "/fake/agent",
      9,
      { cwd: "/nowhere", expectedBranch: "feature/x", hookError: "lint failed", lease },
    ]);
  });

  test("gives up when the agent cannot fix the hook", async () => {
    git("pushCurrentBranch", HOOK);
    expect(await push()).toBe(false);
    expect(calls.slice(-3)).toEqual([
      "fix",
      "log:\n❌ Could not fix git pre-push hook errors automatically",
      "error:❌ Failed to push changes after retries",
    ]);
  });

  test("gives up when the retry budget is spent", async () => {
    git("pushCurrentBranch", HOOK);
    fixes = [true, true];
    expect(await push()).toBe(false);
    expect(calls.slice(-2)).toEqual([
      "log:\n❌ Max retries (2) exceeded for git hook fixes",
      "error:\n❌ Failed to push changes: hook rejected",
    ]);
  });

  test("does not run the agent for a failure that is not a hook", async () => {
    git("pushCurrentBranch", OTHER);
    expect(await push()).toBe(false);
    expect(calls).toEqual([banner, "git", "error:\n❌ Failed to push changes: network down"]);
  });

  test("makes no attempt when HOOK_RETRIES is not a number", async () => {
    git("pushCurrentBranch", OK);
    expect(await push(Number.NaN)).toBe(false);
    expect(calls).toEqual([banner, "error:❌ Failed to push changes after retries"]);
  });
});
