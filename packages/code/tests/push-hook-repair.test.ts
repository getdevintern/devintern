/**
 * Repair of a failing pre-push hook across several agent turns: what is
 * committed through `pre-commit`, what the next turn is told, and when repair
 * stops. Runs the real fixer with real hooks against a bare remote, with a
 * shell script per turn as the agent CLI.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getHarness, UsageLimitError } from "@devintern/agent-harness";
import type { HookFixOutcome } from "../src/lib/agent/git-hook-fixer";
import { repairFingerprint } from "../src/lib/agent/repair-fingerprint";
import { createGitHelpers } from "../src/lib/agent/run-harness-git";
import { beginShutdown, resetShutdownState } from "../src/lib/cli/shutdown-state";
import { runContext } from "../src/lib/cli/context";
import { pushWithHookRetry } from "../src/lib/review/address";
import { Utils } from "../src/lib/utils";
import { pushReviewedChanges, validateLocalPrePushHook } from "../src/lib/webhook/review-git";
import type { ReviewGitContext } from "../src/lib/webhook/review-git";

const gitHookFixer = await import("../src/lib/agent/git-hook-fixer");
const agentProcess = await import("../src/lib/agent/agent-process");
const plan = await import("../src/lib/agent/plan");

const harness = getHarness("claude-code")!;
const branch = "feature/dev-1";
const savedSandbox = process.env.AGENT_SANDBOX;
const savedOptions = runContext.options;

let dir: string;
let remote: string;
let work: string;
let logged: string[];
let restores: Array<{ mockRestore: () => void }> = [];

const git = (cwd: string, command: string) =>
  execSync(`git ${command}`, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const head = () => git(work, "rev-parse HEAD");
const lines = (file: string) =>
  existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trim().split("\n") : [];
const agentRuns = () => lines("agent-runs").length;
/** What the agent was asked in turn `n` (from 1). */
const prompt = (n: number) => readFileSync(join(dir, `prompt-${n}`), "utf8");
const output = () => logged.join("\n");

function writeScript(path: string, body: string[]): void {
  writeFileSync(path, ["#!/bin/sh", ...body, ""].join("\n"), "utf8");
  chmodSync(path, 0o755);
}

/** Install a hook that logs each run and then does `body`. */
function hook(name: "pre-commit" | "pre-push", ...body: string[]): void {
  writeScript(join(work, ".git/hooks", name), [`echo run >> "${dir}/${name}-runs"`, ...body]);
}

/** Reject HEAD until it has `file`, naming the missing file in the output. */
const requires = (file: string) =>
  `git cat-file -e "HEAD:${file}" 2>/dev/null || { echo "push check: ${file} is missing"; exit 1; }`;

/** Script the agent: one shell body per turn, the last one repeating. */
function agent(...turns: string[]): void {
  writeScript(join(dir, "agent"), [
    `echo run >> "${dir}/agent-runs"`,
    `n=$(wc -l < "${dir}/agent-runs" | tr -d ' ')`,
    `printf '%s\\n' "$@" > "${dir}/prompt-$n"`,
    'case "$n" in',
    ...turns.map((body, i) => `${i === turns.length - 1 ? "*" : i + 1}) ${body};;`),
    "esac",
  ]);
}

const context = (retries: number, lease?: ReviewGitContext["lease"]) =>
  ({
    branch,
    worktreePath: work,
    config: { debug: false },
    harness,
    executablePath: join(dir, "agent"),
    maxTurns: 5,
    hookRetries: retries,
    lease,
  }) as ReviewGitContext;
const validate = (retries = 10, lease?: ReviewGitContext["lease"]) =>
  validateLocalPrePushHook("test", context(retries, lease));

beforeEach(() => {
  process.env.AGENT_SANDBOX = "none";
  dir = mkdtempSync(join(tmpdir(), "push-hook-repair-"));
  remote = join(dir, "remote.git");
  work = join(dir, "work");
  git(dir, `init --bare -b main ${remote}`);
  git(dir, `clone ${remote} ${work}`);
  git(work, "config user.email test@test.com");
  git(work, "config user.name Test");
  git(work, "config commit.gpgsign false");
  git(work, `checkout -b ${branch}`);
  writeFileSync(join(work, "code.txt"), "work\n");
  git(work, "add .");
  git(work, "commit -m work");

  logged = [];
  for (const method of ["log", "error"] as const) {
    restores.push(
      spyOn(console, method).mockImplementation((line: unknown) => {
        logged.push(String(line));
      }),
    );
  }
});

afterEach(() => {
  for (const spy of restores.splice(0)) spy.mockRestore();
  resetShutdownState();
  runContext.options = savedOptions;
  if (savedSandbox === undefined) delete process.env.AGENT_SANDBOX;
  else process.env.AGENT_SANDBOX = savedSandbox;
  rmSync(dir, { recursive: true, force: true });
});

describe("an uncommitted repair", () => {
  test("is committed through the pre-commit hook", async () => {
    hook("pre-push", requires("fix.txt"));
    hook("pre-commit", "exit 0");
    agent("echo fixed > fix.txt");

    expect(await validate()).toBe(true);
    expect(lines("pre-commit-runs")).toHaveLength(1);
    expect(agentRuns()).toBe(1);
    expect(git(work, "show --name-only --format=%s HEAD").split("\n").filter(Boolean)).toEqual([
      "work",
      "code.txt",
      "fix.txt",
    ]);
    expect(git(work, "status --porcelain")).toBe("");
  });

  test("rejected by pre-commit uses an attempt, and the next turn gets that hook's output", async () => {
    hook("pre-push", requires("fix.txt"));
    hook("pre-commit", "git show :fix.txt | grep -q bad && { echo 'lint: bad word'; exit 1; }; :");
    agent("echo bad > fix.txt", "echo good > fix.txt");

    expect(await validate(2)).toBe(true);
    expect(agentRuns()).toBe(2);
    expect(prompt(1)).toContain("push check: fix.txt is missing");
    expect(prompt(2)).toContain("lint: bad word");
    expect(prompt(2)).toContain("the pre-commit hook rejected it");
    expect(prompt(2)).not.toContain("push check:");
    // The pre-push hook is not run on a commit the repair is missing from.
    expect(output()).toContain("The pre-commit hook rejected the repair (attempt 2/3)");
    expect(git(work, "show HEAD:fix.txt")).toBe("good");
  });

  test("still rejected by pre-commit when the budget ends fails and is not published", async () => {
    hook("pre-push", requires("fix.txt"));
    hook("pre-commit", "echo 'lint: no'; exit 1");
    agent('echo "try $n" > fix.txt');
    const before = head();

    expect(await pushReviewedChanges(context(2), 1, false)).toBe(false);
    expect(agentRuns()).toBe(2);
    expect(output()).toContain("Max retries (2) exceeded for git hook fixes");
    expect(output()).toContain("the pre-commit hook still rejects the last repair");
    expect(head()).toBe(before);
    expect(git(remote, "for-each-ref")).toBe("");
  });

  test("rewritten by pre-commit without staging is added in a second pass", async () => {
    hook("pre-push", requires("fix.txt"));
    hook("pre-commit", "[ -f fix.txt ] && echo formatted > fix.txt; :");
    agent("echo raw > fix.txt");

    expect(await validate()).toBe(true);
    expect(git(work, "show HEAD:fix.txt")).toBe("formatted");
    expect(git(work, "status --porcelain")).toBe("");
  });
});

describe("a repair committed by a turn that then failed", () => {
  const commit = (file: string) =>
    `echo x > ${file}; git add ${file}; git commit -q --amend --no-edit`;

  test.each([
    ["with turns left", 3],
    ["on the last turn", 1],
  ])("is accepted when the hook passes, %s", async (_name, retries) => {
    hook("pre-push", requires("fix.txt"));
    agent(`${commit("fix.txt")}; exit 1`);

    expect(await validate(retries)).toBe(true);
    expect(agentRuns()).toBe(1);
    // The first validation, the check of the commit, and the repeated validation.
    expect(lines("pre-push-runs")).toHaveLength(3);
    expect(output()).toContain("committed its work before it failed");
  });

  test("is accepted after a timeout", async () => {
    hook("pre-push", requires("fix.txt"));
    agent(commit("fix.txt"));
    const { runAgentProcess } = agentProcess;
    restores.push(
      spyOn(agentProcess, "runAgentProcess").mockImplementation(async (...args) => {
        await runAgentProcess(...args);
        return { kind: "timed_out", timeoutMinutes: 1, stdout: "", stderr: "" };
      }),
    );

    expect(await validate(1)).toBe(true);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain("timed out after 1 minutes");
  });

  test("continues with the new hook output when the hook still fails", async () => {
    hook("pre-push", requires("one.txt"), requires("two.txt"));
    agent(`${commit("one.txt")}; exit 1`, commit("two.txt"));

    expect(await validate(3)).toBe(true);
    expect(agentRuns()).toBe(2);
    expect(prompt(2)).toContain("two.txt is missing");
    expect(prompt(2)).not.toContain("one.txt is missing");
  });

  test("is not checked while other work is uncommitted, and that work is left alone", async () => {
    hook("pre-push", requires("fix.txt"));
    hook("pre-commit", "exit 0");
    agent(`${commit("fix.txt")}; echo more > left.txt; exit 1`);

    expect(await validate(1)).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(lines("pre-push-runs")).toHaveLength(1);
    expect(lines("pre-commit-runs")).toHaveLength(1);
    expect(git(work, "status --porcelain")).toBe("?? left.txt");
  });

  describe("that only reset the branch to the parent commit", () => {
    // The hook rejects the second commit, so it passes once that commit is gone.
    beforeEach(() => {
      git(work, "push -q origin HEAD");
      writeFileSync(join(work, "feature.txt"), "feature\n");
      git(work, "add feature.txt");
      git(work, "commit -m feature");
      hook(
        "pre-push",
        `git cat-file -e HEAD:feature.txt 2>/dev/null || exit 0; ${requires("ok.txt")}`,
      );
    });
    const published = () =>
      git(remote, `ls-tree --name-only ${branch}`).split("\n").filter(Boolean);

    test("is not accepted on the last turn", async () => {
      agent("git reset -q --hard HEAD~1; exit 1");

      expect(await pushReviewedChanges(context(1), 1, false)).toBe(false);
      expect(agentRuns()).toBe(1);
      expect(output()).not.toContain("committed its work before it failed");
      expect(published()).toEqual(["code.txt"]);
    });

    test("is followed by a turn that can restore the commit", async () => {
      agent(
        "git reset -q --hard HEAD~1; exit 1",
        `git reset -q --hard ORIG_HEAD; ${commit("ok.txt")}`,
      );

      expect(await pushReviewedChanges(context(3), 1, false)).toBe(true);
      expect(agentRuns()).toBe(2);
      expect(prompt(2)).toContain("ok.txt is missing");
      expect(published()).toEqual(["code.txt", "feature.txt", "ok.txt"]);
    });
  });

  test("does not count when its push bypassed the hook", async () => {
    hook("pre-push", "echo never; exit 1");
    agent(`${commit("fix.txt")}; git push -q --no-verify origin HEAD; exit 1`);

    expect(await validate(1)).toBe(false);
    expect(agentRuns()).toBe(1);
    // The bypassing push skips the check, so the validation itself runs again.
    expect(lines("pre-push-runs")).toHaveLength(2);
  });

  test("is not published from another branch", async () => {
    hook("pre-push", requires("fix.txt"));
    agent(`git checkout -q -b stray; ${commit("fix.txt")}; exit 1`);

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain("worktree HEAD is on 'stray' but expected 'feature/dev-1'");
  });
});

describe("the retry budget", () => {
  test("repairs two different failures in a row, each turn getting the newest output", async () => {
    hook("pre-push", requires("one.txt"), requires("two.txt"));
    agent("echo 1 > one.txt", "echo 2 > two.txt");

    expect(await validate(3)).toBe(true);
    expect(agentRuns()).toBe(2);
    expect(prompt(1)).toContain("one.txt is missing");
    expect(prompt(2)).toContain("two.txt is missing");
    expect(prompt(2)).not.toContain("one.txt is missing");
    expect(output()).toContain("Pre-push hook passed after 3 attempt(s)");
  });

  test("caps the turns when the hook never passes", async () => {
    hook("pre-push", "echo never; exit 1");
    agent('echo "try $n" > fix.txt');

    expect(await validate(3)).toBe(false);
    expect(agentRuns()).toBe(3);
    // The first validation, then one check per turn.
    expect(lines("pre-push-runs")).toHaveLength(4);
    expect(output()).toContain("Max retries (3) exceeded for pre-push hook fixes");
  });

  test("continues after a turn that failed midway, without committing its work", async () => {
    hook("pre-push", requires("one.txt"), requires("two.txt"));
    hook("pre-commit", "exit 0");
    agent("echo 1 > one.txt; exit 1", "echo 2 > two.txt");

    expect(await validate(3)).toBe(true);
    expect(agentRuns()).toBe(2);
    expect(prompt(2)).toContain("one.txt is missing");
    expect(lines("pre-commit-runs")).toHaveLength(1);
  });

  test("address-review pushes after a second turn", async () => {
    hook("pre-push", requires("one.txt"), requires("two.txt"));
    agent("echo 1 > one.txt", "echo 2 > two.txt");

    await pushWithHookRetry({
      workDir: work,
      verbose: false,
      hookRetries: 2,
      harness,
      executablePath: join(dir, "agent"),
      maxTurns: 5,
      prBranch: branch,
    });
    expect(git(remote, `rev-parse ${branch}`)).toBe(head());
  });

  test("a task run hands each turn the newest failure", async () => {
    const failed = { success: false, message: "hook failed", hookError: "first" };
    const outcomes: HookFixOutcome[] = [
      { stillFailing: { hookError: "second", repairRejectedBy: "pre-commit" } },
      { stillFailing: { hookError: "third" } },
      true,
    ];
    const operation = spyOn(Utils, "runPrePushHookLocally")
      .mockResolvedValueOnce(failed)
      .mockResolvedValue({ success: true, message: "ok" });
    const fixer = spyOn(gitHookFixer, "runAgentHarnessToFixGitHook").mockImplementation(async () =>
      outcomes.shift()!,
    );
    const log = spyOn(plan, "logHookErrorToFile").mockImplementation(() => {});
    restores.push(operation, fixer, log);
    runContext.options = { verbose: false } as typeof savedOptions;
    const { validatePrePushHook } = createGitHelpers({
      harness,
      hookRetries: 3,
    } as unknown as Parameters<typeof createGitHelpers>[0]);

    expect((await validatePrePushHook("test")).success).toBe(true);
    expect(fixer.mock.calls.map((call) => call[4].hookError)).toEqual(["first", "second", "third"]);
    expect(fixer.mock.calls[1]?.[4].repairRejectedBy).toBe("pre-commit");
    expect(log.mock.calls.map((call) => [call[2], call[4]])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    expect(operation).toHaveBeenCalledTimes(2);
  });
});

describe("repair stops early", () => {
  const NOTHING = "The repair turn changed no files or commits";

  test.each([
    ["does nothing", "echo 'Cannot fix this.'"],
    [
      "amends without a change",
      "GIT_COMMITTER_DATE=2001-01-01T00:00:00Z git commit -q --amend --no-edit",
    ],
    ["fails without a change", "exit 1"],
  ])("when a turn %s", async (_name, turn) => {
    hook("pre-push", "echo never; exit 1");
    agent(turn);

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain(NOTHING);
    expect(output()).toContain("Could not fix pre-push hook errors automatically");
  });

  test("when a turn changes nothing on a commit origin already has", async () => {
    git(work, "push -q origin HEAD");
    hook("pre-push", "echo never; exit 1");
    agent("echo 'Nothing to do.'");

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    // The check is skipped, so the hook gets one more run before giving up.
    expect(lines("pre-push-runs")).toHaveLength(2);
    expect(output()).toContain(NOTHING);
  });

  test("when HEAD is left on another branch", async () => {
    hook("pre-push", "echo never; exit 1");
    agent("git checkout -q -b stray; echo x > fix.txt");

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain("worktree HEAD is on 'stray' but expected 'feature/dev-1'");
  });

  test("when publishing would delete published commits", async () => {
    git(work, "commit -q --allow-empty -m published");
    git(work, "push -q origin HEAD");
    const sha = head();
    git(work, "commit -q --allow-empty -m next");
    hook("pre-push", "echo never; exit 1");
    agent("git reset -q --hard HEAD~2; echo x > fix.txt");

    expect(await validate(10, { branch, sha })).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain("would delete commits origin already has");
  });

  test("when HEAD diverged from origin", async () => {
    git(work, "push -q origin HEAD");
    git(work, "commit -q --allow-empty -m next");
    hook("pre-push", "echo never; exit 1");
    agent("git reset -q --soft HEAD~1; echo x > fix.txt; git add .; git commit -q --amend -m new");

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain(`which origin/${branch} already has`);
  });

  test("when origin cannot be read", async () => {
    hook("pre-push", "echo never; exit 1");
    agent("echo x > fix.txt; mv ../remote.git ../gone.git");

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain("Could not read 'feature/dev-1' from origin");
  });

  test("when the host cannot sign commits", async () => {
    hook("pre-push", "echo never; exit 1");
    agent(
      "echo x > fix.txt; git config commit.gpgsign true; git config gpg.program /nonexistent/gpg",
    );

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain("commit signing is enabled but failed");
  });

  test("when the agent is usage-limited", async () => {
    hook("pre-push", "echo never; exit 1");
    agent("echo x > fix.txt; printf 'Claude usage limit reached\\nresets 5pm\\n'; exit 1");

    await expect(validate()).rejects.toBeInstanceOf(UsageLimitError);
    expect(agentRuns()).toBe(1);
  });

  test("when the agent is killed by a signal", async () => {
    hook("pre-push", "echo never; exit 1");
    agent("echo x > fix.txt; kill -TERM $$");

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
  });

  test("when the run is cancelled during a turn", async () => {
    hook("pre-push", "echo never; exit 1");
    agent("echo x > fix.txt");
    const readBranch = Utils.getCurrentBranch;
    restores.push(
      spyOn(Utils, "getCurrentBranch").mockImplementation(async (cwd) => {
        // Verification reads the branch first: the stop arrives while it runs.
        if (agentRuns() > 0) beginShutdown();
        return readBranch(cwd);
      }),
    );

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(1);
    expect(output()).toContain("The run is being stopped");
  });

  test("before the first turn when the run is already cancelled", async () => {
    hook("pre-push", "echo never; exit 1");
    agent("echo x > fix.txt");
    beginShutdown();

    expect(await validate()).toBe(false);
    expect(agentRuns()).toBe(0);
  });
});

describe("repairFingerprint", () => {
  test("sees edits, new files and reworded commits, and leaves the index alone", () => {
    const clean = repairFingerprint(work);
    expect(clean).toBeDefined();

    writeFileSync(join(work, "new.txt"), "new\n");
    const withFile = repairFingerprint(work);
    expect(withFile).not.toBe(clean);
    expect(git(work, "status --porcelain")).toBe("?? new.txt");

    writeFileSync(join(work, "new.txt"), "newer\n");
    expect(repairFingerprint(work)).not.toBe(withFile);

    rmSync(join(work, "new.txt"));
    expect(repairFingerprint(work)).toBe(clean);
    git(work, "commit -q --amend -m reworded");
    expect(repairFingerprint(work)).not.toBe(clean);
  });

  test("sees a same-size edit made in the second the index was written", () => {
    // Timestamps are pinned so the race does not depend on the clock. ctime
    // cannot be pinned, so git is told to ignore it.
    const second = new Date("2020-01-01T00:00:00Z");
    const file = join(work, "code.txt");
    git(work, "config core.trustctime false");
    utimesSync(file, second, second);
    git(work, "update-index --refresh");
    utimesSync(join(work, ".git/index"), second, second);
    const index = readFileSync(join(work, ".git/index"));
    const before = repairFingerprint(work);
    expect(repairFingerprint(work)).toBe(before);

    writeFileSync(file, "WORK\n");
    utimesSync(file, second, second);

    expect(repairFingerprint(work)).not.toBe(before);
    expect(readFileSync(join(work, ".git/index"))).toEqual(index);
  });

  test("is undefined outside a repository", () => {
    expect(repairFingerprint(dir)).toBeUndefined();
  });
});
