import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { maxTurnsValues, recordedArgv, writeArgvRecorder } from "../../helpers/argv-recorder";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import {
  agentInvocations,
  BASE_BRANCH,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";
import { checkedCommand, command, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";

/** Dedicated fixture credential; it must never surface in hook logs. */
const FIXTURE_TOKEN = "e2e-hook-retries-fixture-token";

/** The hook's recognizable rejection line, printed to stderr. */
const HOOK_REJECTION = "E2E pre-commit hook rejected src/greeting.ts";

type HookFix = "fix" | "fix-commit" | "noop" | "edit" | "push" | "rewind";

/** Marker token for one run; the fake agent plants it in its implementation edit. */
function newHookMarker(): string {
  return `E2EHOOKMARKER${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
}

/**
 * Install a real Git hook for a seeded fixture.
 *
 * The fixtures pin `core.hooksPath=/dev/null` through `GIT_CONFIG_*` so host
 * hooks never run; this repoints that same entry at the scenario's own hooks
 * directory after seeding, so only Git commands of the run go through the hook.
 */
function installHook(
  fixture: { root: string; env: Record<string, string> },
  hook: "pre-commit" | "pre-push",
  body: string[],
): void {
  if (fixture.env.GIT_CONFIG_KEY_2 !== "core.hooksPath") {
    throw new Error("Fixture no longer pins core.hooksPath in GIT_CONFIG_KEY_2");
  }
  const hooksDir = join(fixture.root, "hooks");
  mkdirSync(hooksDir);
  writeFileSync(join(hooksDir, hook), ["#!/bin/sh", ...body, ""].join("\n"), { mode: 0o755 });
  fixture.env.GIT_CONFIG_VALUE_2 = hooksDir;
}

/**
 * Seed a local bare remote and install a real pre-commit hook that rejects any
 * commit whose staged `src/greeting.ts` still carries the scenario's marker.
 *
 * @param run - Fixture workspace whose isolated environment is reused
 * @param hookFix - What the fake agent does on the hook-repair prompt
 * @returns The marker token the implementation edit plants
 */
async function prepareHookedRemote(run: FixtureWorkspace, hookFix: HookFix): Promise<string> {
  const remote = join(run.root, "remote.git");
  await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
  await run.prepare(remote, FIXTURE_TOKEN, {});

  const marker = newHookMarker();
  installHook(run, "pre-commit", [
    `if git show :src/greeting.ts | grep -q '${marker}'; then`,
    `  echo '${HOOK_REJECTION}: remove the hook marker' >&2`,
    "  exit 1",
    "fi",
  ]);
  run.env.E2E_HOOK_MARKER = marker;
  run.env.E2E_HOOK_FIX = hookFix;
  return marker;
}

/** Number of hook-repair turns the fake agent recorded. */
function hookFixInvocations(run: FixtureWorkspace): number {
  return run.agentInvocations().filter((entry) => entry.mode === "hook-fix").length;
}

/** Per-task hook error log written by `logHookErrorToFile`. */
function hookErrorLog(run: FixtureWorkspace): string {
  return join(run.env.DEVINTERN_OUTPUT_DIR, run.taskKey.toLowerCase(), "git-hook-errors.log");
}

/** Combined CLI output for line assertions. */
function output(result: { stdout: string; stderr: string }): string {
  return `${result.stdout}\n${result.stderr}`;
}

/**
 * Assert the run delivered nothing: no feature branch on the remote and a
 * non-succeeded run record.
 *
 * @param run - Fixture workspace that ran the task
 */
async function expectNothingDelivered(run: FixtureWorkspace): Promise<void> {
  expect(await run.git("ls-remote", "origin", "refs/heads/feature/*")).toBe("");
  const statuses = run.runRecords().map((record) => record.status);
  expect(statuses).toHaveLength(1);
  expect(statuses[0]).not.toBe("succeeded");
}

test.skipIf(!existsSync(cliPath))(
  "a failing pre-commit hook is repaired by the agent and the retried commit is pushed",
  async () => {
    const run = new FixtureWorkspace();
    try {
      const marker = await prepareHookedRemote(run, "fix");
      const result = await run.runTask({ extraArgs: ["--hook-retries", "2"] });
      const text = output(result);

      expect(result.exitCode).toBe(0);
      expect(text).toContain("Git hook failed (attempt 1/3)");
      expect(text).not.toContain("Git hook failed (attempt 2/3)");
      // The fix agent left the commit to the production loop, which retried it
      // through the hook rather than bypassing it.
      expect(text).toContain("Retrying commit after Agent fixed the issues");
      expect(text).not.toContain("Max retries");
      expect(hookFixInvocations(run)).toBe(1);
      expect(run.agentInvocations().map((entry) => entry.mode)).toEqual(["implement", "hook-fix"]);

      // One implementation commit, pushed, without the rejected marker.
      const tip = await run.remoteSha(run.head);
      expect(tip).toBe(await run.git("rev-parse", "HEAD"));
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("1");
      expect(await run.git("log", "-1", "--format=%s")).toStartWith(`feat: implement ${run.id}`);
      const delivered = await run.git("show", `${tip}:src/greeting.ts`);
      expect(delivered).toBe('export const greeting = "Hello, world!";');
      expect(delivered).not.toContain(marker);
      expect(await run.git("status", "--porcelain")).toBe("");

      expect(run.runRecords().map((record) => record.status)).toEqual(["succeeded"]);
      const log = readFileSync(hookErrorLog(run), "utf8");
      expect(log).toContain("Hook Type: commit");
      expect(log).toContain("Attempt: 1");
      expect(log).toContain("Status: FIXED");
      expect(log).toContain(HOOK_REJECTION);
      expect(log).not.toContain("Attempt: 2");
      expect(log.includes(FIXTURE_TOKEN)).toBe(false);
      expect(log.includes(encodeURIComponent(FIXTURE_TOKEN))).toBe(false);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "an unrepairable pre-commit hook stops at the --hook-retries cap and delivers nothing",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareHookedRemote(run, "noop");
      const result = await run.runTask({ extraArgs: ["--hook-retries", "1"] });
      const text = output(result);

      expect(result.exitCode).not.toBe(0);
      expect(text).toContain("Git hook failed (attempt 1/2)");
      expect(text).not.toContain("Git hook failed (attempt 2/2)");
      expect(text).toContain("Max retries (1) exceeded for git hook fixes");
      // Exactly one repair turn: the second hook failure hits the cap instead
      // of invoking the agent again.
      expect(hookFixInvocations(run)).toBe(1);
      expect(run.agentInvocations().map((entry) => entry.mode)).toEqual(["implement", "hook-fix"]);

      // The hook was never bypassed: nothing was committed or pushed.
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("0");
      await expectNothingDelivered(run);

      const log = readFileSync(hookErrorLog(run), "utf8");
      expect(log).toContain("Attempt: 1");
      expect(log).not.toContain("Attempt: 2");
      expect(log.includes(FIXTURE_TOKEN)).toBe(false);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "--hook-retries 0 fails the commit immediately without a repair turn",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareHookedRemote(run, "fix");
      const result = await run.runTask({ extraArgs: ["--hook-retries", "0"] });
      const text = output(result);

      expect(result.exitCode).not.toBe(0);
      expect(text).toContain(HOOK_REJECTION);
      expect(text).not.toContain("Git hook failed (attempt");
      expect(text).toContain("Max retries (0) exceeded for git hook fixes");
      expect(hookFixInvocations(run)).toBe(0);
      expect(run.agentInvocations().map((entry) => entry.mode)).toEqual(["implement"]);

      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("0");
      await expectNothingDelivered(run);
      expect(existsSync(hookErrorLog(run))).toBe(false);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "a hook-fix agent that commits itself is delivered without a duplicate commit",
  async () => {
    const run = new FixtureWorkspace();
    try {
      const marker = await prepareHookedRemote(run, "fix-commit");
      const result = await run.runTask({ extraArgs: ["--hook-retries", "2"] });
      const text = output(result);

      expect(result.exitCode).toBe(0);
      expect(text).toContain("Git hook failed (attempt 1/3)");
      expect(text).toContain("Commit already completed during hook fix");
      expect(text).not.toContain("Retrying commit after");
      expect(hookFixInvocations(run)).toBe(1);

      // Only the agent's own (hook-checked) commit: no pipeline duplicate.
      const tip = await run.remoteSha(run.head);
      expect(tip).toBe(await run.git("rev-parse", "HEAD"));
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("1");
      expect(await run.git("log", "-1", "--format=%s")).toBe(
        "fix: resolve pre-commit hook failures",
      );
      expect(await run.git("show", `${tip}:src/greeting.ts`)).not.toContain(marker);
      expect(run.runRecords().map((record) => record.status)).toEqual(["succeeded"]);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "a commit the hook-fix agent pushed is delivered without running the pre-push hook again",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareHookedRemote(run, "push");
      // The implementation must pass the scenario's pre-commit hook.
      delete run.env.E2E_HOOK_MARKER;
      const hookRuns = join(run.root, "pre-push.log");
      // Only the second run passes: the runner's validation fails, the agent's
      // push goes through, and any further run would fail again.
      writeFileSync(
        join(run.root, "hooks", "pre-push"),
        [
          "#!/bin/sh",
          `echo run >> '${hookRuns}'`,
          `[ "$(wc -l < '${hookRuns}')" -eq 2 ] && exit 0`,
          "echo 'E2E flaky pre-push failure' >&2",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const result = await run.runTask({ extraArgs: ["--hook-retries", "2"] });
      const text = output(result);

      expect(result.exitCode, text).toBe(0);
      expect(text).toContain("Pre-push hook failed during initial validation (attempt 1/3)");
      expect(text).toContain("Skipping the pre-push hook re-run");
      expect(text).not.toContain("Retrying local hook validation");
      expect(run.agentInvocations().map((entry) => entry.mode)).toEqual(["implement", "hook-fix"]);
      expect(readFileSync(hookRuns, "utf8").trim().split("\n")).toHaveLength(2);
      expect(await run.remoteSha(run.head)).toBe(await run.git("rev-parse", "HEAD"));
      expect(run.runRecords().map((record) => record.status)).toEqual(["succeeded"]);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

/** Heading that opens the bundled hook-fix prompt. */
const HOOK_FIX_HEADING = "# Git Hook Error - Fix Required";

/**
 * Run a one-shot `--create-pr` task against the loopback GitHub fake with a
 * `pre-push` hook, so "no pull request" is observable. The hook appends each
 * verdict to a log and prints a random rejection line.
 *
 * @param s - Unopened scenario; the caller disposes it
 * @param options.rejectWhen - Shell condition, given the marker and the verdict log, under which the hook rejects
 * @param options.hookFixExit - Exit code of every repair turn (default 0)
 */
async function runWithPrePushHook(
  s: GitHubStandaloneScenario,
  options: {
    rejectWhen: (marker: string, log: string) => string;
    hookFix: HookFix;
    hookRetries: number;
    hookFixExit?: number;
  },
) {
  await s.open(undefined, { servePull: false });
  const marker = newHookMarker();
  const rejection = `E2E pre-push hook rejected the push ${crypto.randomUUID()}`;
  const log = join(s.root, "pre-push.log");
  writeFileSync(log, "");
  installHook(s, "pre-push", [
    `if ${options.rejectWhen(marker, log)}; then`,
    `  echo reject >> '${log}'`,
    `  echo '${rejection}' >&2`,
    "  exit 1",
    "fi",
    `echo pass >> '${log}'`,
  ]);
  const key = "e2e-pre-push-hook";
  const task = join(s.root, `${key}.md`);
  writeFileSync(
    task,
    `---\nkey: ${key}\n---\n# Expand the greeting\n\nChange the greeting to Hello, world!\n`,
  );
  const promptFile = join(s.root, "agent-prompts.txt");
  const args = ["--create-pr", "--skip-clarity-check", "--skip-comments", "--no-update"];
  const result = await s.run([task, ...args, "--hook-retries", String(options.hookRetries)], {
    E2E_AGENT_MODE: "implement",
    E2E_AGENT_PROMPT_FILE: promptFile,
    E2E_HOOK_MARKER: marker,
    E2E_HOOK_FIX: options.hookFix,
    E2E_HOOK_FIX_EXIT: String(options.hookFixExit ?? 0),
  });
  expect(s.github.unexpectedRequests).toEqual([]);
  expect(s.leaksToken(result)).toBe(false);
  expect(s.filesContainingToken()).toEqual([]);
  return {
    result,
    text: s.output(result),
    marker,
    rejection,
    branch: `feature/${key}`,
    verdicts: readFileSync(log, "utf8").trim().split("\n"),
    prompts: readFileSync(promptFile, "utf8"),
    modes: agentInvocations(s.invocationsPath).map((entry) => entry.mode),
    pullsCreated: s.github.writes("POST", `/repos/${s.github.slug}/pulls`).length,
  };
}

test.skipIf(!existsSync(cliPath))(
  "a rejecting pre-push hook is repaired by one agent turn and the repaired commit is pushed",
  async () => {
    const s = new GitHubStandaloneScenario();
    try {
      const run = await runWithPrePushHook(s, {
        rejectWhen: (marker) => `git show HEAD:src/greeting.ts | grep -q '${marker}'`,
        hookFix: "fix",
        hookRetries: 2,
      });

      expect(run.result.exitCode, run.text).toBe(0);
      expect(run.modes).toEqual(["implement", "hook-fix"]);
      // Only the repair turn got the hook's own output.
      const [implementPrompt, ...hookPrompts] = run.prompts.split(HOOK_FIX_HEADING);
      expect(implementPrompt).not.toContain(run.rejection);
      expect(hookPrompts).toHaveLength(1);
      expect(hookPrompts[0]).toContain(run.rejection);

      // Rejected once; every later run, the real push included, passed.
      expect(run.verdicts[0]).toBe("reject");
      expect(run.verdicts.length).toBeGreaterThan(1);
      expect(run.verdicts.slice(1)).not.toContain("reject");

      // One commit on the base, holding the fix and never the marker.
      const pushed = revParse(s.gitBin, s.remote, run.branch);
      expect(commitParents(s.gitBin, s.remote, pushed)).toEqual([
        revParse(s.gitBin, s.remote, BASE_BRANCH),
      ]);
      expect(showFile(s.gitBin, s.remote, run.branch, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";\n',
      );
      expect(run.pullsCreated).toBe(1);
    } finally {
      s.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

for (const { name, hookRetries, hookFix, rejectWhen, turns, message } of [
  {
    name: "that never passes fails at once with --hook-retries 0",
    hookRetries: 0,
    hookFix: "noop",
    rejectWhen: () => "true",
    turns: 0,
    message: "Max retries (0) exceeded for pre-push hook fixes",
  },
  {
    name: "that never passes uses the whole --hook-retries budget",
    hookRetries: 3,
    hookFix: "edit",
    rejectWhen: () => "true",
    turns: 3,
    message: "Max retries (3) exceeded for pre-push hook fixes",
  },
  {
    name: "stops repair after a turn that changes nothing",
    hookRetries: 3,
    hookFix: "noop",
    rejectWhen: () => "true",
    turns: 1,
    message: "The repair turn changed no files or commits",
  },
  {
    // Passing the check after each repair turn makes the run try again, so only
    // the cap ends it: odd runs of the hook reject, even ones pass.
    name: "that keeps failing after each repair stops at the --hook-retries cap",
    hookRetries: 2,
    hookFix: "edit",
    rejectWhen: (_: string, log: string) => `[ $(( $(wc -l < '${log}') % 2 )) -eq 0 ]`,
    turns: 2,
    message: "Max retries (2) exceeded for pre-push hook fixes",
  },
] satisfies Array<{
  name: string;
  hookRetries: number;
  hookFix: HookFix;
  rejectWhen: (marker: string, log: string) => string;
  turns: number;
  message: string;
}>) {
  test.skipIf(!existsSync(cliPath))(
    `a pre-push hook ${name} and delivers nothing`,
    async () => {
      const s = new GitHubStandaloneScenario();
      try {
        const run = await runWithPrePushHook(s, { rejectWhen, hookFix, hookRetries });

        expect(run.result.exitCode, run.text).not.toBe(0);
        expect(run.text).toContain(message);
        expect(run.text).toContain("Cannot proceed without passing pre-push hook validation");
        expect(run.modes).toEqual(["implement", ...Array<string>(turns).fill("hook-fix")]);
        expect(run.verdicts.at(-1)).toBe("reject");

        // The work was committed locally, so the empty remote is the hook's doing.
        expect(showFile(s.gitBin, join(s.seed, ".git"), run.branch, "src/greeting.ts")).toContain(
          run.marker,
        );
        const heads = ["git", "ls-remote", s.remote, "refs/heads/feature/*"];
        expect(await checkedCommand(heads, s.root, s.env)).toBe("");
        expect(run.pullsCreated).toBe(0);
      } finally {
        s.dispose();
      }
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}

/** The hook the failed-turn tests use: it rejects while HEAD carries the marker. */
const rejectMarkerInHead = (marker: string) =>
  `git show HEAD:src/greeting.ts | grep -q '${marker}'`;

/** What the CLI prints when it checks a failed turn's commit instead of discarding the turn. */
const COMMITTED_BEFORE_FAILURE = "committed its work before it failed";

/** Status and pull request of every run the CLI recorded. */
function recordedRuns(s: GitHubStandaloneScenario) {
  const db = new Database(s.env.WEBHOOK_QUEUE_DB, { readonly: true });
  try {
    return db.query("SELECT status, pr_url FROM runs ORDER BY id").all();
  } finally {
    db.close();
  }
}

test.skipIf(!existsSync(cliPath))(
  "a pre-push repair turn that commits its fix and then fails is delivered without another turn",
  async () => {
    const s = new GitHubStandaloneScenario();
    try {
      const run = await runWithPrePushHook(s, {
        rejectWhen: rejectMarkerInHead,
        hookFix: "fix-commit",
        hookFixExit: 1,
        hookRetries: 1,
      });

      expect(run.result.exitCode, run.text).toBe(0);
      expect(run.modes).toEqual(["implement", "hook-fix"]);
      expect(run.text).toContain("exited with code 1 while fixing git hook errors");
      expect(run.text).toContain(COMMITTED_BEFORE_FAILURE);
      expect(run.verdicts[0]).toBe("reject");
      expect(run.verdicts.length).toBeGreaterThan(1);
      expect(run.verdicts.slice(1)).not.toContain("reject");

      expect(showFile(s.gitBin, s.remote, run.branch, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";\n',
      );
      expect(run.pullsCreated).toBe(1);
      expect(recordedRuns(s)).toEqual([{ status: "succeeded", pr_url: s.github.prUrl }]);
    } finally {
      s.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

for (const { name, hookFix, rewound, status } of [
  {
    // The hook would now pass, but only because the implementation is gone.
    name: "resets the branch to before the implementation",
    hookFix: "rewind",
    rewound: true,
    status: "",
  },
  {
    name: "leaves its fix uncommitted",
    hookFix: "fix",
    rewound: false,
    status: "M src/greeting.ts",
  },
] as const) {
  test.skipIf(!existsSync(cliPath))(
    `a pre-push repair turn that ${name} and then fails delivers nothing`,
    async () => {
      const s = new GitHubStandaloneScenario();
      try {
        const run = await runWithPrePushHook(s, {
          rejectWhen: rejectMarkerInHead,
          hookFix,
          hookFixExit: 1,
          hookRetries: 1,
        });

        // The turn did what this case is about, and failed.
        expect(run.modes).toEqual(["implement", "hook-fix"]);
        expect(run.text).toContain("exited with code 1 while fixing git hook errors");
        const git = (...args: string[]) => checkedCommand(["git", ...args], s.seed, s.env);
        expect(await git("status", "--porcelain")).toBe(status);
        const base = revParse(s.gitBin, s.remote, BASE_BRANCH);
        const localTip = revParse(s.gitBin, join(s.seed, ".git"), run.branch);
        expect(localTip === base).toBe(rewound);
        const hook = await command([join(s.root, "hooks", "pre-push")], s.seed, s.env);
        expect(hook.exitCode === 0).toBe(rewound);

        // It was not accepted: the hook never ran again and nothing left the checkout.
        expect(run.result.exitCode, run.text).not.toBe(0);
        expect(run.text).not.toContain(COMMITTED_BEFORE_FAILURE);
        expect(run.text).toContain("Max retries (1) exceeded for pre-push hook fixes");
        expect(run.verdicts).toEqual(["reject"]);
        expect(await git("ls-remote", s.remote, "refs/heads/feature/*")).toBe("");
        expect(run.pullsCreated).toBe(0);
        expect(recordedRuns(s)).toEqual([{ status: "failed", pr_url: null }]);
      } finally {
        s.dispose();
      }
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}

/**
 * Put the argv recorder at the fixture's agent path (`bin/agent.ts`, which
 * `runTask` passes as `--agent-path`) and move the fake agent behind it.
 *
 * @param run - Prepared fixture workspace
 * @returns JSON-lines log of every harness argv
 */
function recordHarnessArgv(run: FixtureWorkspace): string {
  const agent = join(run.root, "bin/agent.ts");
  const delegate = join(run.root, "bin/fake-agent.ts");
  renameSync(agent, delegate);
  const log = join(run.root, "harness-argv.jsonl");
  writeArgvRecorder(agent, delegate, log);
  return log;
}

test.skipIf(!existsSync(cliPath))(
  "--max-turns reaches the harness argv for the implementation and hook-fix invocations",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareHookedRemote(run, "fix");
      const log = recordHarnessArgv(run);
      const result = await run.runTask({ extraArgs: ["--hook-retries", "1", "--max-turns", "7"] });

      expect(result.exitCode, output(result)).toBe(0);
      expect(run.agentInvocations().map((entry) => entry.mode)).toEqual(["implement", "hook-fix"]);
      const invocations = recordedArgv(log);
      expect(invocations).toHaveLength(2);
      // claude-code (the fixture's AGENT_HARNESS) receives exactly one cap of 7
      // on both the implementation turn and the git-hook repair turn.
      for (const argv of invocations) expect(maxTurnsValues(argv)).toEqual(["7"]);
      expect(invocations[1]?.join(" ")).toContain("# Git Hook Error - Fix Required");
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "omitting --max-turns passes the default cap of 500 to every harness invocation",
  async () => {
    const run = new FixtureWorkspace();
    try {
      await prepareHookedRemote(run, "fix");
      const log = recordHarnessArgv(run);
      const result = await run.runTask({ extraArgs: ["--hook-retries", "1"] });

      expect(result.exitCode, output(result)).toBe(0);
      const invocations = recordedArgv(log);
      expect(invocations).toHaveLength(2);
      for (const argv of invocations) expect(maxTurnsValues(argv)).toEqual(["500"]);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);
