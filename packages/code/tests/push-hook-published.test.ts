/**
 * Pre-push validation after a hook-fix agent: a commit the agent itself pushed
 * through the hook is not validated again; anything else is. Runs the real
 * fixer against a bare remote, with a shell script as the agent CLI.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getHarness } from "@devintern/agent-harness";
import { mentionsHookBypass } from "../src/lib/agent/delivery-summary";
import { createGitHelpers } from "../src/lib/agent/run-harness-git";
import { runContext } from "../src/lib/cli/context";
import { Utils } from "../src/lib/utils";
import { validateLocalPrePushHook } from "../src/lib/webhook/review-git";
import type { ReviewGitContext } from "../src/lib/webhook/review-git";

const gitHookFixer = await import("../src/lib/agent/git-hook-fixer");
const plan = await import("../src/lib/agent/plan");

const harness = getHarness("claude-code")!;
const savedSandbox = process.env.AGENT_SANDBOX;
const savedTask = runContext.activeTaskContext;
const savedOptions = runContext.options;
let restores: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
  process.env.AGENT_SANDBOX = "none";
});

afterEach(() => {
  for (const spy of restores.splice(0)) spy.mockRestore();
  runContext.activeTaskContext = savedTask;
  runContext.options = savedOptions;
  if (savedSandbox === undefined) delete process.env.AGENT_SANDBOX;
  else process.env.AGENT_SANDBOX = savedSandbox;
});

describe("validation after a push-fix agent", () => {
  // Not `feature/`: the reviewed branch then has no leased dry run.
  let branch: string;
  let dir: string;
  let remote: string;
  let work: string;

  const git = (cwd: string, command: string) =>
    execSync(`git ${command}`, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const head = () => git(work, "rev-parse HEAD");
  const remoteTip = () => git(remote, `rev-parse ${branch}`);
  const lines = (file: string) =>
    existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trim().split("\n") : [];
  const hookRuns = () => lines("hook-runs").length;
  const agentRuns = () => lines("agent-runs").length;

  function writeScript(path: string, body: string[]): void {
    writeFileSync(path, ["#!/bin/sh", ...body, ""].join("\n"), "utf8");
    chmodSync(path, 0o755);
  }

  /** Pre-push hook that passes only on the given run numbers (1-based). */
  function installHook(...passing: number[]): void {
    writeScript(join(work, ".git/hooks/pre-push"), [
      `echo run >> "${dir}/hook-runs"`,
      `n=$(wc -l < "${dir}/hook-runs" | tr -d ' ')`,
      `case " ${passing.join(" ")} " in *" $n "*) exit 0;; esac`,
      "echo 'flaky test failed'",
      "exit 1",
    ]);
  }

  function agent(...body: string[]): void {
    writeScript(join(dir, "agent"), [`echo run >> "${dir}/agent-runs"`, ...body]);
  }

  function setup(name: string): void {
    branch = name;
    dir = mkdtempSync(join(tmpdir(), "push-hook-published-"));
    remote = join(dir, "remote.git");
    work = join(dir, "work");
    git(dir, `init --bare -b main ${remote}`);
    git(dir, `clone ${remote} ${work}`);
    git(work, "config user.email test@test.com");
    git(work, "config user.name Test");
    git(work, "config commit.gpgsign false");
    git(work, `checkout -b ${branch}`);
    git(work, "commit --allow-empty -m work");
  }

  const validate = (options: { retries?: number; lease?: ReviewGitContext["lease"] } = {}) =>
    validateLocalPrePushHook("test", {
      branch,
      worktreePath: work,
      config: { debug: false },
      harness,
      executablePath: join(dir, "agent"),
      maxTurns: 5,
      hookRetries: options.retries ?? 3,
      lease: options.lease,
    } as ReviewGitContext);

  beforeEach(() => setup("fix/dev-1"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("accepts unchanged HEAD the agent pushed without running the hook again", async () => {
    // Run 1 is the validation, run 2 the agent's push; a third would fail.
    installHook(2);
    agent("git push -q origin HEAD", "echo 'The push succeeded on the first try.'");

    expect(await validate()).toBe(true);
    expect({ agents: agentRuns(), hooks: hookRuns() }).toEqual({ agents: 1, hooks: 2 });
    expect(remoteTip()).toBe(head());
  });

  test("validates a new commit made after the published one", async () => {
    installHook(2, 4);
    agent("git push -q origin HEAD");
    await validate();
    git(work, "commit --allow-empty -m more");

    expect(await validate()).toBe(true);
    // Validated afresh: hook run 3 fails, so the agent is needed once more.
    expect({ agents: agentRuns(), hooks: hookRuns() }).toEqual({ agents: 2, hooks: 4 });
  });

  test("runs the hook again when the agent amends without publishing", async () => {
    // Run 2 is the fixer's own dry-run probe, run 3 the repeated validation.
    installHook(2, 3);
    agent("echo fixed > fix.txt", "git add fix.txt", "git commit -q --amend --no-edit");

    expect(await validate()).toBe(true);
    expect({ agents: agentRuns(), hooks: hookRuns() }).toEqual({ agents: 1, hooks: 3 });
  });

  test("does not accept a commit the runner amended after the agent's push", async () => {
    git(work, "push -q origin HEAD");
    git(work, "commit --allow-empty -m next");
    installHook(2);
    agent("git push -q origin HEAD", "echo leftover > left.txt");

    // The amended commit diverges from the pushed one, so the fix fails verification.
    expect(await validate()).toBe(false);
    expect(head()).not.toBe(remoteTip());
  });

  test("runs the hook again when the commit was on origin before the agent started", async () => {
    git(work, "push -q origin HEAD");
    installHook();
    agent("echo 'Nothing to do.'");

    expect(await validate({ retries: 1 })).toBe(false);
    expect({ agents: agentRuns(), hooks: hookRuns() }).toEqual({ agents: 1, hooks: 2 });
  });

  test("runs the hook again when the agent reports a bypassing push", async () => {
    installHook();
    agent("git push -q --no-verify origin HEAD", "echo 'Pushed with `--no-verify`.'");

    expect(await validate({ retries: 1 })).toBe(false);
    expect({ agents: agentRuns(), hooks: hookRuns() }).toEqual({ agents: 1, hooks: 2 });
  });

  test.each([
    ["--no-verify", ["git push -q --no-verify origin HEAD"]],
    [
      "--no-verify behind an alias",
      ["git config alias.p 'push -q --no-verify'", "git p origin HEAD"],
    ],
    ["another hooks path", ["git -c core.hooksPath=/dev/null push -q origin HEAD"]],
    ["a hook manager switched off", ["HUSKY=0 git push -q origin HEAD"]],
    [
      "--no-verify after a dry run that passed",
      [
        "git push -q --dry-run origin HEAD",
        "git commit -q --amend --allow-empty -m changed",
        "git push -q --no-verify origin HEAD",
      ],
    ],
    [
      "a passing push from another repository",
      [
        "git push -q --no-verify origin HEAD",
        'git clone -q "$(git remote get-url origin)" ../other',
        "cp .git/hooks/pre-push ../other/.git/hooks/",
        "git -C ../other push -q origin HEAD:refs/heads/other",
      ],
    ],
  ])("runs the hook again after an unreported bypass: %s", async (_name, push) => {
    // Only run 2 passes; every scenario either skips the hook or spends run 2
    // on something that says nothing about the published commit.
    installHook(2);
    agent(...push, "echo 'Fixed and pushed.'");
    const { runAgentHarnessToFixGitHook } = gitHookFixer;
    writeFileSync(join(dir, "hook-runs"), "run\n");

    const outcome = await runAgentHarnessToFixGitHook("push", harness, join(dir, "agent"), 5, {
      hookError: "flaky",
      cwd: work,
      expectedBranch: branch,
    });

    expect(remoteTip()).toBe(head());
    // Verified, but not as published: the caller must run the hook again.
    expect(["unchanged", true]).toContain(outcome as string | boolean);
  });

  test("a silent bypass of a failing hook fails validation", async () => {
    installHook();
    agent("git push -q --no-verify origin HEAD", "echo 'Fixed and pushed.'");

    expect(await validate({ retries: 1 })).toBe(false);
    expect({ agents: agentRuns(), hooks: hookRuns() }).toEqual({ agents: 1, hooks: 2 });
  });

  test("accepts a push that passed after one the hook rejected", async () => {
    installHook(3);
    agent("git push -q origin HEAD || git push -q origin HEAD");

    expect(await validate()).toBe(true);
    expect({ agents: agentRuns(), hooks: hookRuns() }).toEqual({ agents: 1, hooks: 3 });
  });

  test("runs the hook again for a confidential task the agent pushed anyway", async () => {
    runContext.activeTaskContext = { confidential: true } as typeof savedTask;
    installHook(2, 3);
    agent("git push -q origin HEAD");

    expect(await validate()).toBe(true);
    expect(hookRuns()).toBe(3);
  });

  test("runs the hook again under a dry-run lease", async () => {
    rmSync(dir, { recursive: true, force: true });
    setup("feature/dev-1");
    git(work, "push -q origin HEAD");
    const sha = head();
    git(work, "commit --allow-empty -m next");
    installHook(2, 3);
    agent("git push -q origin HEAD");

    expect(await validate({ lease: { branch, sha } })).toBe(true);
    expect(hookRuns()).toBe(3);
  });
});

describe("task runner validation", () => {
  test.each([
    { outcome: "published" as const, hooks: 1, success: true },
    { outcome: true, hooks: 2, success: false },
  ])("fixer outcome $outcome leads to $hooks hook run(s)", async ({ outcome, hooks, success }) => {
    const hook = spyOn(Utils, "runPrePushHookLocally").mockResolvedValue({
      success: false,
      message: "hook failed",
      hookError: "flaky",
    });
    const fixer = spyOn(gitHookFixer, "runAgentHarnessToFixGitHook").mockResolvedValue(outcome);
    const logged = spyOn(plan, "logHookErrorToFile").mockImplementation(() => {});
    restores.push(hook, fixer, logged);
    runContext.options = { verbose: false } as typeof savedOptions;
    const { validatePrePushHook } = createGitHelpers({
      harness,
      hookRetries: 1,
    } as unknown as Parameters<typeof createGitHelpers>[0]);

    expect((await validatePrePushHook("test")).success).toBe(success);
    expect(hook).toHaveBeenCalledTimes(hooks);
    expect(fixer).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[4]).toBe(true);
  });
});

test("mentionsHookBypass flags bypasses but not plain denials", () => {
  for (const output of [
    "ok\n$ git push --no-verify origin HEAD",
    "Pushed with HUSKY=0",
    "LEFTHOOK=0 git push",
    "git -c core.hooksPath=/dev/null push",
  ]) {
    expect(mentionsHookBypass(output)).toBe(true);
  }
  expect(mentionsHookBypass("Pushed without `--no-verify`. The hook passed.")).toBe(false);
});
