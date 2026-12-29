/**
 * `devintern worker init` interactive wizard, driven through a Bun
 * pseudo-terminal (`Bun.spawn({ terminal })`, Bun >= 1.3.5; no `expect` or
 * `script` binary needed).
 *
 * Keystrokes are written to the PTY as raw bytes: `\x04` (Ctrl+D) and `\x03`
 * (Ctrl+C) reach the wizard's raw-mode readline exactly as they would from a
 * real keyboard. Closing stdin (or `script` with `</dev/null`) does not, so
 * those approaches cannot test the abort paths.
 *
 * Everything stays offline: a Markdown tracker, a local bare `origin`, and a
 * refusing loopback proxy for HTTP(S) that must see zero requests.
 */
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  STACK_TRACE_PATTERNS,
  WorkerInitFixture,
  installSignedOutAgent,
  stripAnsi,
  useHostedOrigin,
} from "../../helpers/worker-init";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const ptyAvailable = typeof Bun.Terminal === "function" && process.platform !== "win32";
if (!ptyAvailable) {
  console.warn(
    "worker-init-wizard: skipping; Bun pseudo-terminal support is unavailable on this platform.",
  );
}
const ptyTest = test.skipIf(!existsSync(cliPath) || !ptyAvailable);

const CTRL_C = "\x03";
const CTRL_D = "\x04";

/**
 * A prompt (matched at the end of the screen output) and the bytes to send; a
 * function runs first, to change the host while the wizard waits.
 */
type Answer = [prompt: RegExp, keys: string | (() => string)];

const TRACKER_PROMPT = /Enter a number \(1-\d+\) or tracker id( \[\d+\])?: $/;
const QUERY_PROMPT = /Ready-tasks query( \[status=todo\])?: $/;

const TOKEN_PROMPT = /GitHub token for creating pull requests[^\n]*: $/;
/** The sign-in wait: the address and code are on screen, and Enter skips. */
const SIGN_IN_WAIT =
  /Confirmation code: \S+[\s\S]*Press Enter to skip and sign in later with `devintern worker login[^`]*`\.\s+Waiting for authentication callback[^\n]*\n$/;
const AGENT_SIGN_IN_PROMPT =
  /Sign in to Claude Code in another terminal, then press Enter to check again \(s to continue without it\): $/;
const CONTINUE_PROMPT = /Continue setup without the agent CLI\?[^\n]*\[Y\/n\]: $/;

interface AnswerOptions {
  /** Typed at the tasks-directory prompt (default: the fixture's absolute path). */
  tasksDir?: string;
  /** Typed at the hidden GitHub token prompt (default: Enter to skip). */
  token?: string;
  /**
   * Run with `--customize` and walk the CI, conflict, active-hours, and
   * Sentry questions (default: the recommended settings, no question).
   */
  expandedSettings?: boolean;
  /**
   * False when the run skips the license check (`licensing: false`): the check
   * passes, so the wizard does not start a Pilot sign-in.
   */
  licensing?: boolean;
}

/** Every wizard prompt for the Markdown path, answered with defaults or "no". */
function markdownAnswers(fixture: WorkerInitFixture, options: AnswerOptions = {}): Answer[] {
  return [
    [TRACKER_PROMPT, "markdown\r"],
    [
      /Directory containing markdown task files[^\n]*: $/,
      `${options.tasksDir ?? fixture.tasksDir}\r`,
    ],
    [TOKEN_PROMPT, `${options.token ?? ""}\r`],
    [QUERY_PROMPT, "\r"], // Enter: status=todo
    ...(options.expandedSettings
      ? ([
          [/Automatically repair failing CI[^\n]*\[y\/N\]: $/, "n\r"],
          [/Conflict handling[^\n]*\[auto\]: $/, "\r"],
          [/Limit new-task pickup to active hours\? \[y\/N\]: $/, "n\r"],
          [/Watch a Sentry project[^\n]*\[y\/N\]: $/, "n\r"],
        ] as Answer[])
      : []),
    // One sign-in step, with no yes/no before the address: Enter skips it and
    // leaves relay pairing out. It runs only when the license check needs a
    // sign-in; a skipped check passes, so there is nothing to start.
    ...(options.licensing === false ? [] : ([[SIGN_IN_WAIT, "\r"]] as Answer[])),
  ];
}

interface WizardRun {
  exitCode: number;
  output: string;
  /** Terminal bytes before ANSI stripping. */
  rawOutput: string;
  /** Prompts that were answered, in order (by index into the answer list). */
  answered: number[];
}

/**
 * Run `worker init` on a PTY. Answers are matched in order against the tail of
 * the output; a prompt that never appears before the process exits fails the
 * run.
 */
async function runWizard(
  fixture: WorkerInitFixture,
  proxy: RecordingProxy,
  answers: Answer[],
  options: {
    licensing?: boolean;
    args?: string[];
    env?: Record<string, string>;
    /** The setup command (default: `worker init`). */
    command?: string[];
  } = {},
): Promise<WizardRun> {
  let raw = "";
  const decoder = new TextDecoder();
  const command = [...(options.command ?? ["worker", "init"]), ...(options.args ?? [])];
  const child = Bun.spawn([process.execPath, cliPath, ...command], {
    cwd: fixture.repoDir,
    env: {
      ...fixture.env,
      ...proxyEnvironment(proxy.url),
      TERM: "xterm",
      // Licensing on, with no key or session in the temp HOME: the wizard
      // starts the Worker Pilot sign-in, which the cases skip.
      DEVINTERN_SKIP_LICENSE_CHECK: options.licensing === false ? "1" : "0",
      WORKER_RELAY_URL: proxy.url,
      DEVINTERN_API_BASE: proxy.url,
      ...options.env,
    },
    terminal: {
      cols: 200,
      rows: 50,
      data: (_terminal, data) => {
        raw += decoder.decode(data, { stream: true });
      },
    },
  });
  const answered: number[] = [];
  try {
    const deadline = Date.now() + 90_000;
    let consumed = 0;
    for (const [index, [prompt, keys]] of answers.entries()) {
      for (;;) {
        const screen = stripAnsi(raw);
        if (prompt.test(screen.slice(consumed))) {
          consumed = screen.length;
          break;
        }
        if (child.exitCode !== null || Date.now() > deadline) {
          throw new Error(
            `Prompt ${prompt} never appeared (exit ${child.exitCode}).\n${stripAnsi(raw)}`,
          );
        }
        await Bun.sleep(20);
      }
      child.terminal!.write(typeof keys === "function" ? keys() : keys);
      answered.push(index);
    }
    const exitCode = await Promise.race([
      child.exited,
      Bun.sleep(Math.max(deadline - Date.now(), 1)).then(() => {
        throw new Error(`worker init did not exit.\n${stripAnsi(raw)}`);
      }),
    ]);
    // Let the PTY drain the final lines written just before exit.
    await Bun.sleep(100);
    return { exitCode, output: stripAnsi(raw), rawOutput: raw, answered };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.terminal?.close();
  }
}

async function withWizardFixture(
  run: (fixture: WorkerInitFixture, proxy: RecordingProxy) => Promise<void>,
  options: { allowSignInHost?: boolean } = {},
): Promise<void> {
  const fixture = new WorkerInitFixture();
  const proxy = await startRecordingProxy();
  try {
    await fixture.seedRepository();
    await run(fixture, proxy);
    // The sign-in wait polls devintern.com (refused here); nothing else may be reached.
    expect(
      proxy
        .requests()
        .filter((request) => !(options.allowSignInHost && request.host === "devintern.com")),
    ).toEqual([]);
  } finally {
    await proxy.close();
    fixture.release();
  }
}

/** Output after the last answered prompt. */
function tailAfter(output: string, prompt: RegExp): string {
  const match = [...output.matchAll(new RegExp(prompt.source.replace(/\$$/, ""), "g"))].at(-1);
  return match ? output.slice(match.index! + match[0].length) : output;
}

/** Non-empty lines the wizard prints after the sign-in was skipped. */
function closingLines(output: string): string[] {
  const start = output.lastIndexOf("Sign-in skipped");
  expect(start).toBeGreaterThan(-1);
  return output
    .slice(start)
    .split("\n")
    .filter((line) => line.trim() !== "");
}

/** Advice for `--no-relay`; out of place when the person only skipped the sign-in. */
const NO_RELAY_ADVICE = /customer-owned GitHub App|air-gapped|advanced no-relay mode/i;

/**
 * Aborted prompts end with one clean closing line. Before the workspace is
 * written it is a `❌` line naming how the input stopped. Once it is written
 * (`paused`), the closing line is `⏸️  Setup paused`, saying where the answers
 * so far are saved, and the generic `❌ … setup stopped` line is not repeated.
 */
function expectCleanAbort(
  run: WizardRun,
  prompt: RegExp,
  reason: string,
  options: { paused?: boolean } = {},
): void {
  expect(run.exitCode, run.output).not.toBe(0);
  for (const pattern of STACK_TRACE_PATTERNS) expect(run.output).not.toMatch(pattern);
  const tail = tailAfter(run.output, prompt)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  expect(tail).toHaveLength(1);
  if (options.paused) {
    expect(tail[0]).toStartWith("⏸️  Setup paused. Your answers so far are saved in");
    expect(tail[0]).toContain("workspace.toml");
    expect(tail[0]).toContain("run `devintern worker init` to continue");
    expect(run.output).not.toContain("setup stopped");
    return;
  }
  expect(tail[0]).toStartWith("❌");
  expect(tail[0]).toContain(reason);
}

ptyTest(
  "worker init wizard: markdown happy path (license check skipped) reports ready with every readiness check passing",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const answers = markdownAnswers(fixture, { expandedSettings: true, licensing: false });
      const run = await runWizard(fixture, proxy, answers, {
        licensing: false,
        args: ["--customize"],
      });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.answered).toHaveLength(answers.length);
      for (const pattern of STACK_TRACE_PATTERNS) expect(run.output).not.toMatch(pattern);
      expect(run.output).toContain("✅ Query works: 1 task(s) match right now.");
      expect(run.output).toContain("📦 DevIntern opens pull requests on GitHub.");
      expect(run.output).toContain(
        "Token permissions and GitHub App setup: https://devintern.com/docs/code/github-integration",
      );
      expect(run.output).toContain("Sentry auto-fixes skipped");
      expect(run.output).toContain(
        "5️⃣  Sign in with GitHub to start your 14-day Worker Pilot (also connects instant events)",
      );
      expect(run.output).toContain("Relay needs sign-in; skipped.");
      expect(run.output).toContain("📋 Readiness (the same checks as `devintern worker doctor`):");
      expect(run.output).not.toContain("❌");
      expect(run.output).toContain("🎉 Worker setup complete — the worker is ready.");
      expect(run.output).not.toContain("💡");

      const config = fixture.config();
      expect(config.defaults).toMatchObject({ tracker: "markdown", task_query: "status=todo" });
      expect(config.repos).toEqual([
        expect.objectContaining({ name: "acme-app", remote: fixture.remoteDir }),
      ]);
      expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(fixture.envPath, "utf8")).toContain(
        `MARKDOWN_TASKS_DIR=${fixture.tasksDir}`,
      );
      // The PATH has no systemctl, so no service is offered and no unit file is written.
      expect(fixture.workspaceFiles()).toEqual([".env", "workspace.toml"]);
    });
  },
  180_000,
);

const SUGGESTION_PROMPT = /Add it\? Enter 1 to add it, or press Enter for none: $/;

ptyTest(
  "worker init wizard: a repository with a lockfile is offered dependency-security, added only when chosen",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      writeFileSync(join(fixture.repoDir, "bun.lock"), "{}\n");
      const promptFile = join(fixture.workspaceDir, "prompts", "dependency-security.md");
      const first = markdownAnswers(fixture, { licensing: false });
      const enter = await runWizard(fixture, proxy, [...first, [SUGGESTION_PROMPT, "\r"]], {
        licensing: false,
      });
      expect(enter.exitCode, enter.output).toBe(0);
      const block = enter.output.slice(enter.output.indexOf("🎉 Worker setup complete"));
      expect(block).toContain("💡 Automations that fit acme-app (optional):");
      expect(block).toContain(
        "acme-app has a bun.lock and no Dependabot or Renovate configuration.",
      );
      expect(block).toContain("Runs Mondays at 08:00.");
      expect(block).toContain("devintern automations add dependency-security --repo acme-app");
      expect(readFileSync(fixture.configPath, "utf8")).not.toContain("dependency-security");
      expect(existsSync(promptFile)).toBe(false);

      // Enter dismissed nothing: the next run offers it again. The tracker is saved by now.
      const rerun = [first[2]!, first[3]!];
      const add = await runWizard(fixture, proxy, [...rerun, [SUGGESTION_PROMPT, "1\r"]], {
        licensing: false,
      });
      expect(add.exitCode, add.output).toBe(0);
      expect(add.output).toContain("✅ Added dependency-security to");
      const config = readFileSync(fixture.configPath, "utf8");
      expect(config).toContain('# Installed from automation pack "dependency-security"');
      expect(config).toContain('repo = "acme-app"');
      expect(existsSync(promptFile)).toBe(true);

      const after = await runWizard(fixture, proxy, rerun, { licensing: false });
      expect(after.exitCode, after.output).toBe(0);
      expect(after.output).not.toContain("💡");
    });
  },
  240_000,
);

ptyTest(
  "worker init wizard: Ctrl+C at the suggestions still finishes setup",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      writeFileSync(join(fixture.repoDir, "bun.lock"), "{}\n");
      const answers = markdownAnswers(fixture, { licensing: false });
      const run = await runWizard(fixture, proxy, [...answers, [SUGGESTION_PROMPT, CTRL_C]], {
        licensing: false,
      });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toContain("No automation added.");
      expect(run.output).not.toContain("Setup paused");
      for (const pattern of STACK_TRACE_PATTERNS) expect(run.output).not.toMatch(pattern);
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: without an agent CLI the first thing reported is the missing agent",
  async () => {
    const fixture = new WorkerInitFixture({ agent: false });
    const proxy = await startRecordingProxy();
    try {
      await fixture.seedRepository();
      const answers: Answer[] = [
        [CONTINUE_PROMPT, "\r"],
        ...markdownAnswers(fixture, { licensing: false }),
      ];
      const run = await runWizard(fixture, proxy, answers, { licensing: false });
      expect(run.answered).toHaveLength(answers.length);
      for (const pattern of STACK_TRACE_PATTERNS) expect(run.output).not.toMatch(pattern);
      // Before the first question, the first problem named is the agent CLI.
      const beforeTracker = run.output.slice(0, run.output.search(TRACKER_PROMPT));
      const firstProblem = beforeTracker.split("\n").find((line) => line.includes("❌"));
      expect(firstProblem).toContain("❌ Agent CLI:");
      expect(beforeTracker).toMatch(/Install it with: \S+|Instructions: \S+/);
      // The readiness block refers back to it instead of repeating it.
      expect(run.output).toContain(
        "Agent harness — still missing (see the host check at the start)",
      );
      expect(run.output).toContain("Agent harness: install the agent CLI");
      expect(run.exitCode, run.output).toBe(1);
      expect(proxy.requests()).toEqual([]);
    } finally {
      await proxy.close();
      fixture.release();
    }
  },
  180_000,
);

ptyTest(
  "worker init wizard: skipping the sign-in saves the setup and says signing in is the one step left",
  async () => {
    await withWizardFixture(
      async (fixture, proxy) => {
        // The relay follows the sign-in step: skipping it also skips pairing,
        // with no second sign-in.
        const answers = markdownAnswers(fixture);
        const run = await runWizard(fixture, proxy, answers);
        expect(run.answered).toHaveLength(answers.length);
        for (const pattern of STACK_TRACE_PATTERNS) expect(run.output).not.toMatch(pattern);
        // The recommended settings are written without a question.
        expect(run.output).toContain(
          "💾 Wrote the recommended worker settings to workspace.toml (",
        );
        expect(run.output).toContain("`devintern worker init --customize`");
        expect(run.output).not.toContain("Use the recommended worker settings?");
        expect(run.output).not.toContain("Automatically repair failing CI");
        expect(run.output).not.toContain("Watch a Sentry project");
        // The step goes straight to the address: no yes/no before it.
        const signInStep = run.output.slice(
          run.output.indexOf("5️⃣  Sign in with GitHub to start your 14-day Worker Pilot"),
          run.output.indexOf("📋 Readiness"),
        );
        expect(signInStep).not.toMatch(/\[Y\/n\]/i);
        expect(signInStep).toContain("Open this address in a browser to sign in with GitHub:");
        expect(signInStep).toContain("⏭️  Sign-in skipped.");
        // Skipping it is not followed by a second sign-in.
        expect(signInStep.match(/Waiting for authentication callback/g)).toHaveLength(1);
        expect(run.output).not.toContain("Relay needs sign-in");
        expect(run.output).toContain(
          "📋 Readiness (the same checks as `devintern worker doctor`):",
        );
        // No session yet is a step, not a broken setup: its row is folded with the passed ones.
        expect(run.output).toMatch(/\d+ of \d+ checks passed\. Details: `devintern worker doctor/);
        expect(run.output).not.toContain("Automation entitlement");
        expect(run.output).toContain(
          "👉 Worker setup saved. One step left: sign in to begin your 14-day free Worker Pilot, no card required.",
        );
        expect(run.output).not.toContain("not ready yet");
        const closing = closingLines(run.output);
        expect(closing.length, closing.join("\n")).toBeLessThanOrEqual(12);
        expect(closing.join("\n")).toMatch(
          /1\. Sign in: `devintern worker login( --workspace \S+)? github`\n\s+2\. Start the worker: `devintern worker( --workspace \S+)?`/,
        );
        // Text output is for a person: the interactive sign-in, without agent flags.
        expect(run.output).not.toContain("--no-wait");
        expect(run.output).not.toContain("🎉 Worker setup complete");
        // Setup is saved and only signing in is left: exit 2, like non-interactive init.
        expect(run.exitCode, run.output).toBe(2);
        // The setup itself is kept.
        expect(fixture.config().defaults).toMatchObject({
          tracker: "markdown",
          task_query: "status=todo",
        });
      },
      { allowSignInHost: true },
    );
  },
  180_000,
);

for (const [name, key] of [
  ["Ctrl+D", CTRL_D],
  ["Ctrl+C", CTRL_C],
] as const) {
  ptyTest(
    `worker init wizard: ${name} during the sign-in wait pauses setup`,
    async () => {
      await withWizardFixture(
        async (fixture, proxy) => {
          const run = await runWizard(fixture, proxy, [
            ...markdownAnswers(fixture).slice(0, -1),
            [SIGN_IN_WAIT, key],
          ]);
          expect(run.exitCode, run.output).toBe(1);
          for (const pattern of STACK_TRACE_PATTERNS) expect(run.output).not.toMatch(pattern);
          expect(run.output).toContain("⏸️  Setup paused. Your answers so far are saved in");
          expect(run.output).not.toContain("📋 Readiness");
        },
        { allowSignInHost: true },
      );
    },
    120_000,
  );
}

ptyTest(
  "worker init wizard: after a non-interactive init it reuses the tracker instead of asking again",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const init = await fixture.init(["--json"]);
      expect(init.exitCode, init.stderr).toBe(0);

      // Drop the tracker and tasks-directory prompts (already configured); the
      // PR token is still optional and unset, so skip it. The query prompt
      // shows the saved query as its default: keep it.
      const allAnswers = markdownAnswers(fixture, { licensing: false });
      const answers: Answer[] = [
        [TOKEN_PROMPT, "\r"],
        [/Ready-tasks query[^\n]*: $/, "\r"],
        ...allAnswers.slice(allAnswers.findIndex(([prompt]) => prompt === QUERY_PROMPT) + 1),
      ];
      const run = await runWizard(fixture, proxy, answers, { licensing: false });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toContain("Using markdown from");
      expect(run.output).not.toContain("No tracker config yet");
      expect(run.output).not.toMatch(TRACKER_PROMPT);
      for (const pattern of STACK_TRACE_PATTERNS) expect(run.output).not.toMatch(pattern);

      // Re-running the non-interactive init afterwards keeps the same setup.
      const again = await fixture.init(["--yes", "--json"]);
      expect(again.exitCode, again.stderr).toBe(0);
      expect(fixture.config().defaults).toMatchObject({
        tracker: "markdown",
        task_query: "status=todo",
      });
      expect(fixture.config().repos).toHaveLength(1);
      expect(readFileSync(fixture.envPath, "utf8")).toContain(
        `MARKDOWN_TASKS_DIR=${fixture.tasksDir}`,
      );
    });
  },
  180_000,
);

for (const [name, key, reason] of [
  ["Ctrl+D", CTRL_D, "Input closed (Ctrl+D)"],
  ["Ctrl+C", CTRL_C, "Interrupted (Ctrl+C)"],
] as const) {
  ptyTest(
    `worker init wizard: ${name} at the first prompt exits cleanly and writes nothing`,
    async () => {
      await withWizardFixture(async (fixture, proxy) => {
        const run = await runWizard(fixture, proxy, [[TRACKER_PROMPT, key]]);
        expectCleanAbort(run, TRACKER_PROMPT, reason);
        expect(fixture.workspaceFiles()).toEqual([]);
      });
    },
    120_000,
  );

  ptyTest(
    `worker init wizard: ${name} at the mid-flow query prompt exits cleanly, keeps the chosen tracker, and a re-run completes`,
    async () => {
      await withWizardFixture(async (fixture, proxy) => {
        const answers = markdownAnswers(fixture, { licensing: false });
        const queryIndex = answers.findIndex(([prompt]) => prompt === QUERY_PROMPT);
        const aborted = await runWizard(
          fixture,
          proxy,
          [...answers.slice(0, queryIndex), [QUERY_PROMPT, key]],
          { licensing: false },
        );
        expectCleanAbort(aborted, QUERY_PROMPT, reason, { paused: true });

        // The tracker was written when the workspace was created, so the
        // half-initialised workspace is not left on the "jira" default.
        expect(fixture.config().defaults).toMatchObject({ tracker: "markdown" });

        // The re-run recovers instead of refusing the half-initialised
        // workspace. The PR token was skipped earlier, so it asks again first.
        const rerun = await runWizard(
          fixture,
          proxy,
          [[TOKEN_PROMPT, "\r"], [QUERY_PROMPT, "status=todo\r"], ...answers.slice(queryIndex + 1)],
          { licensing: false },
        );
        expect(rerun.exitCode, rerun.output).toBe(0);
        for (const pattern of STACK_TRACE_PATTERNS) expect(rerun.output).not.toMatch(pattern);
        expect(rerun.output).toContain("🎉 Worker setup complete — the worker is ready.");
        expect(fixture.config().defaults).toMatchObject({
          tracker: "markdown",
          task_query: "status=todo",
        });
        expect(fixture.config().repos).toHaveLength(1);
      });
    },
    180_000,
  );
}

ptyTest(
  "worker init wizard: a relative tasks directory is saved as an absolute path that doctor resolves from another cwd",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      // `./tasks` is relative to the checkout the wizard runs in.
      const tasks = join(fixture.repoDir, "tasks");
      mkdirSync(tasks);
      writeFileSync(
        join(tasks, "T-1.md"),
        "---\nstatus: todo\n---\n# Relative task\n\nDo a thing.\n",
      );
      const answers = markdownAnswers(fixture, { tasksDir: "./tasks", licensing: false });
      const run = await runWizard(fixture, proxy, answers, { licensing: false });
      expect(run.exitCode, run.output).toBe(0);
      expect(readFileSync(fixture.envPath, "utf8")).toContain(`MARKDOWN_TASKS_DIR=${tasks}\n`);

      // From an unrelated directory, a relative value would point nowhere.
      const doctor = await fixture.run(["worker", "doctor"], {
        cwd: fixture.root,
        env: { DEVINTERN_SKIP_LICENSE_CHECK: "1" },
      });
      expect(doctor.stdout).toContain("1 task matches");
      expect(doctor.stdout).not.toContain("❌");
      expect(doctor.exitCode, doctor.stdout + doctor.stderr).toBe(0);
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: a missing markdown tasks folder is created, so the query works and setup completes",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const tasks = join(fixture.repoDir, "tasks");
      expect(existsSync(tasks)).toBe(false);
      const answers = markdownAnswers(fixture, { tasksDir: "./tasks", licensing: false });
      const run = await runWizard(fixture, proxy, answers, { licensing: false });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.answered).toHaveLength(answers.length);
      expect(run.output).toContain(`📁 Created ${tasks} for your task files.`);
      expect(run.output).toContain("✅ Query works: 0 task(s) match right now.");
      expect(run.output).not.toContain("Query failed");
      expect(run.output).not.toContain("Edit the query");
      expect(run.output).toContain("🎉 Worker setup complete — the worker is ready.");
      expect(statSync(tasks).isDirectory()).toBe(true);
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: the token prompt does not echo the typed secret and the token is saved to .env",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const token = `ghp_${randomUUID().replaceAll("-", "")}`;
      const answers = markdownAnswers(fixture, { token, licensing: false });
      const run = await runWizard(fixture, proxy, answers, { licensing: false });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.rawOutput).toContain("input hidden");
      expect(run.rawOutput).not.toContain(token);
      // Nor a prefix long enough to be a leaked echo of the typed characters.
      expect(run.rawOutput).not.toContain(token.slice(0, 12));
      expect(readFileSync(fixture.envPath, "utf8")).toContain(`GITHUB_TOKEN=${token}`);
      expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
    });
  },
  180_000,
);

/** Environment and origin for a GitHub Issues run against the fake. */
async function useGitHubOrigin(
  fixture: WorkerInitFixture,
  github: FakeGitHubIssues,
): Promise<Record<string, string>> {
  await checkedCommand(
    ["git", "remote", "set-url", "origin", `https://github.com/${github.slug}.git`],
    fixture.repoDir,
    fixture.env,
  );
  return githubTokenEnvironment(github);
}

function githubTokenEnvironment(github: FakeGitHubIssues): Record<string, string> {
  return {
    GITHUB_TOKEN: github.token,
    BUN_OPTIONS: `--preload ${join(import.meta.dir, "../../helpers/github-api-redirect-preload.cjs")}`,
    E2E_GITHUB_API_URL: github.url,
    NO_PROXY: "127.0.0.1,localhost,::1",
  };
}

const USE_ENV_TOKEN: Answer = [/Use GITHUB_TOKEN from your environment\? \[Y\/n\]: $/, "\r"];
/** The tracker step is done; stop at the next question. */
const STOP_AT_QUERY: Answer = [/Ready-tasks query[^\n]*: $/, CTRL_C];

ptyTest(
  "worker init wizard: an exported GITHUB_TOKEN is offered for the GitHub tracker, saved, and never printed or prompted for",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const github = new FakeGitHubIssues([]);
      try {
        // The fixture's origin is a local path, so the repository is asked.
        const answers: Answer[] = [
          [TRACKER_PROMPT, "github\r"],
          USE_ENV_TOKEN,
          [/Repository \(e\.g\. owner\/repo\): $/, `${github.slug}\r`],
          STOP_AT_QUERY,
        ];
        const run = await runWizard(fixture, proxy, answers, {
          licensing: false,
          env: githubTokenEnvironment(github),
        });
        expect(run.output).not.toContain("GITHUB_TOKEN is required");
        expect(run.output).not.toContain("GitHub personal access token");
        expect(run.output).not.toContain("status label names");
        expect(run.output).toContain("Using GITHUB_TOKEN from your environment");
        expect(run.output).toContain("Connection verified");
        expect(run.rawOutput).not.toContain(github.token);
        expect(readFileSync(fixture.envPath, "utf8")).toContain(`GITHUB_TOKEN=${github.token}`);
        expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
      } finally {
        github.stop();
      }
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: GitHub Issues on a GitHub origin asks neither the repository nor status labels",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const github = new FakeGitHubIssues([]);
      try {
        const env = await useGitHubOrigin(fixture, github);
        // Enter everywhere: GitHub is the default for this origin and token.
        const answers: Answer[] = [[TRACKER_PROMPT, "\r"], USE_ENV_TOKEN, STOP_AT_QUERY];
        const run = await runWizard(fixture, proxy, answers, { licensing: false, env });
        expect(run.output).toContain(`Repository: ${github.slug} (from origin)`);
        expect(run.output).toContain(
          "Status labels are optional: set their names under [trackers] in workspace.toml,",
        );
        expect(run.output).toContain(
          "list them all in GITHUB_STATUS_LABELS in the env file so old ones are removed.",
        );
        expect(run.output).not.toContain("Repository [");
        expect(run.output).not.toContain("status label names");
        expect(run.output).toContain("Connection verified");
        const saved = readFileSync(fixture.envPath, "utf8");
        expect(saved).toContain(`GITHUB_REPO=${github.slug}\n`);
        expect(saved).not.toContain("GITHUB_STATUS_LABELS");
      } finally {
        github.stop();
      }
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: the repository is asked when issues are disabled on origin",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const github = new FakeGitHubIssues([]);
      github.issuesEnabled = false;
      try {
        const env = await useGitHubOrigin(fixture, github);
        const answers: Answer[] = [
          [TRACKER_PROMPT, "\r"],
          USE_ENV_TOKEN,
          [/Repository \[e2e-org\/fixture\]: $/, "\r"],
          STOP_AT_QUERY,
        ];
        const run = await runWizard(fixture, proxy, answers, { licensing: false, env });
        expect(run.output).toContain(`Issues are disabled on ${github.slug} (origin).`);
        expect(run.output).not.toContain("(from origin)");
      } finally {
        github.stop();
      }
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: --customize still asks the repository and the status labels",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const github = new FakeGitHubIssues([]);
      try {
        const env = await useGitHubOrigin(fixture, github);
        const answers: Answer[] = [
          [TRACKER_PROMPT, "\r"],
          USE_ENV_TOKEN,
          [/Repository \[e2e-org\/fixture\]: $/, "\r"],
          [/Comma-separated status label names[^\n]*: $/, "To Do,In Review\r"],
          STOP_AT_QUERY,
        ];
        await runWizard(fixture, proxy, answers, {
          licensing: false,
          args: ["--customize"],
          env,
        });
        const saved = readFileSync(fixture.envPath, "utf8");
        expect(saved).toContain(`GITHUB_REPO=${github.slug}\n`);
        expect(saved).toContain("GITHUB_STATUS_LABELS=To Do,In Review\n");
      } finally {
        github.stop();
      }
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: a signed-out agent is shown as a problem and re-checked on Enter",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      const agent = installSignedOutAgent(fixture);
      const answers: Answer[] = [
        [AGENT_SIGN_IN_PROMPT, "\r"],
        [
          AGENT_SIGN_IN_PROMPT,
          () => {
            agent.signIn();
            return "\r";
          },
        ],
        ...markdownAnswers(fixture, { licensing: false }),
      ];
      const run = await runWizard(fixture, proxy, answers, { licensing: false });
      expect(run.answered).toHaveLength(answers.length);
      expect(run.output).toContain("❌ Agent CLI: claude-code: installed but not signed in");
      expect(run.output).toContain("run `claude`, then `/login`");
      expect(run.output).toContain("✅ Agent CLI: claude-code");
      expect(run.output).toContain("🎉 Worker setup complete — the worker is ready.");
      expect(run.exitCode, run.output).toBe(0);
    });
  },
  180_000,
);

ptyTest(
  "worker init wizard: skipping the agent sign-in leaves it as the step left (exit 2)",
  async () => {
    await withWizardFixture(async (fixture, proxy) => {
      installSignedOutAgent(fixture);
      const answers: Answer[] = [
        [AGENT_SIGN_IN_PROMPT, "s\r"],
        ...markdownAnswers(fixture, { licensing: false }),
      ];
      const run = await runWizard(fixture, proxy, answers, { licensing: false });
      expect(run.answered).toHaveLength(answers.length);
      expect(run.output).not.toContain("Agent harness —");
      expect(run.output).toContain("Left for you before the worker can start:");
      expect(run.output).toMatch(/1\. Sign in to Claude Code as the user the worker runs as/);
      expect(run.output).not.toContain("🎉 Worker setup complete");
      expect(run.exitCode, run.output).toBe(2);
    });
  },
  180_000,
);

for (const scenario of ["default", "busy dashboard port", "--no-relay"] as const) {
  ptyTest(
    `worker init wizard: GitHub Issues with a token ends with a short list after the skipped sign-in (${scenario})`,
    async () => {
      await withWizardFixture(
        async (fixture, proxy) => {
          const github = new FakeGitHubIssues(["devintern"]);
          const blocker =
            scenario === "busy dashboard port"
              ? Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") })
              : null;
          try {
            github.publish(github.createIssue("Ready one", "Body.", ["devintern"]));
            await useHostedOrigin(fixture, `https://github.com/${github.slug}.git`);
            const run = await runWizard(
              fixture,
              proxy,
              [
                [TRACKER_PROMPT, "\r"],
                USE_ENV_TOKEN,
                [/Ready-tasks query[^\n]*: $/, "\r"],
                [SIGN_IN_WAIT, "\r"],
              ],
              {
                env: {
                  ...githubTokenEnvironment(github),
                  ...(blocker ? { DASHBOARD_PORT: String(blocker.port) } : {}),
                },
                args: scenario === "--no-relay" ? ["--no-relay"] : [],
              },
            );
            expect(run.exitCode, run.output).toBe(2);
            const skipCommand = run.output.match(
              /Press Enter to skip and sign in later with `([^`]+)`/,
            )?.[1];
            expect(skipCommand, run.output).toBeDefined();
            expect(skipCommand?.endsWith(" --no-relay")).toBe(scenario === "--no-relay");
            const lines = closingLines(run.output);
            const closing = lines.join("\n");
            expect(closing).toContain("👉 Worker setup saved. One step left: sign in to begin");
            expect(closing.match(/devintern worker login/g)).toHaveLength(1);
            expect(closing).toMatch(/1\. Sign in: `[^`]+`\n\s+2\. Start the worker: `[^`]+`/);
            expect(closing).not.toMatch(/^\s+3\. /m);
            if (scenario === "--no-relay") {
              expect(closing).toMatch(NO_RELAY_ADVICE);
              return;
            }
            expect(closing).not.toMatch(NO_RELAY_ADVICE);
            if (blocker) {
              expect(closing).toMatch(new RegExp(`Dashboard port — .*${blocker.port}`));
              expect(closing).toContain("💡 Stop the process holding the port");
            } else {
              expect(closing).not.toContain("💡");
              expect(lines.length, closing).toBeLessThanOrEqual(12);
            }
          } finally {
            blocker?.stop(true);
            github.stop();
          }
        },
        { allowSignInHost: true },
      );
    },
    180_000,
  );
}

ptyTest(
  "devintern init continues a GitHub Issues setup stopped at the sign-in wait, then says no worker is running",
  async () => {
    await withWizardFixture(
      async (fixture, proxy) => {
        const github = new FakeGitHubIssues(["devintern"]);
        try {
          // Git reaches the local bare remote; the API calls reach the fake.
          await useHostedOrigin(fixture, `https://github.com/${github.slug}.git`);
          const env = githubTokenEnvironment(github);
          const stopped = await runWizard(
            fixture,
            proxy,
            [
              [TRACKER_PROMPT, "\r"],
              USE_ENV_TOKEN,
              [/Ready-tasks query[^\n]*: $/, "\r"],
              [SIGN_IN_WAIT, CTRL_C],
            ],
            { env },
          );
          expect(stopped.exitCode, stopped.output).toBe(1);

          const resumed = await runWizard(
            fixture,
            proxy,
            [
              [/Ready-tasks query[^\n]*: $/, "\r"],
              [SIGN_IN_WAIT, "\r"],
            ],
            { env, command: ["init"] },
          );
          // Setup is saved and only signing in is left.
          expect(resumed.exitCode, resumed.output).toBe(2);
          for (const pattern of STACK_TRACE_PATTERNS) expect(resumed.output).not.toMatch(pattern);
          expect(resumed.output).toMatch(
            /▶️ {2}Continuing the worker setup for "\S+"\. Left: sign in to start your 14-day Worker Pilot\./,
          );
          expect(resumed.output).not.toContain("How do you want to run tickets?");
          expect(resumed.output).toContain("Worker setup saved");
          expect(fixture.config().defaults).toMatchObject({
            tracker: "github",
            task_query: "is:open label:devintern",
          });

          // With every answer saved, the same command asks nothing. No worker was
          // started, so it says that instead of claiming the setup is done.
          const finished = await runWizard(fixture, proxy, [], {
            env,
            licensing: false,
            command: ["init"],
          });
          expect(finished.exitCode, finished.output).toBe(0);
          expect(finished.output).toMatch(
            /The worker settings for "\S+" are saved, but no worker is running/,
          );
          expect(finished.output).toContain("devintern worker service install");
          expect(finished.output).not.toContain("This checkout is set up for the worker");
          expect(finished.output).toContain("Check it:         devintern worker doctor");
          expect(finished.output).not.toContain("Continuing the worker setup");
          expect(finished.output).not.toMatch(/\]: /);
        } finally {
          github.stop();
        }
      },
      { allowSignInHost: true },
    );
  },
  180_000,
);
