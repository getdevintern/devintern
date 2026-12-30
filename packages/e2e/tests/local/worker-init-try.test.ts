/**
 * "Try it on this repo first" through `devintern worker init`: the agent
 * proposes tasks (read-only), the chosen one runs in the foreground as an
 * interactive run, and the worker (with its one sign-in) is offered after.
 *
 * Offline: the fake agent is the `claude` CLI, `origin` is a local bare
 * repository, and a refusing proxy proves no HTTP(S) request was made.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startCapabilitiesRelay } from "../../helpers/capabilities-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { agentModes, installFakeAgent } from "../../helpers/try-mode";
import { checkedCommand, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import {
  STACK_TRACE_PATTERNS,
  WorkerInitFixture,
  parseReport,
  stripAnsi,
  useHostedOrigin,
} from "../../helpers/worker-init";

const ptyAvailable = typeof Bun.Terminal === "function" && process.platform !== "win32";
const ptyTest = test.skipIf(!existsSync(cliPath) || !ptyAvailable);

/** Pins the CLI's `/proc/self/cgroup` view (helpers/fake-cgroup-preload.cjs). */
const FAKE_CGROUP_PRELOAD = join(import.meta.dir, "../../helpers/fake-cgroup-preload.cjs");

type Answer = [prompt: RegExp, keys: string];

const TRACKER_PROMPT = /Enter a number \(1-\d+\) or tracker id \[1\]: $/;
const FIRST_PROMPT = /Run which one first\? \[1-3, Enter = 1\]: $/;
const WORKER_PROMPT = /Let the worker do the other 2 in the background\? \[Y\/n\]: $/;
const SINGLE_WORKER_PROMPT =
  /Set up the background worker so it keeps picking up tasks\? \[Y\/n\]: $/;
const TOKEN_PROMPT = /GitHub token for creating pull requests[^\n]*: $/;
const GITLAB_TOKEN_PROMPT = /GitLab token for creating merge requests[^\n]*: $/;
const QUERY_PROMPT = /Ready-tasks query( \[status=todo\])?: $/;
/** The sign-in wait: the address and code are on screen, and Enter skips. */
const SIGN_IN_WAIT =
  /Confirmation code: \S+[\s\S]*Press Enter to skip and sign in later with `devintern worker login[^`]*`\.\s+Waiting for authentication callback[^\n]*\n$/;

/** Run `worker init` (or another setup command) on a PTY, answering prompts in order. */
async function runWizard(
  fixture: WorkerInitFixture,
  proxy: RecordingProxy,
  answers: Answer[],
  relayUrl: string = proxy.url,
  command: string[] = ["worker", "init"],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; output: string }> {
  let raw = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn(
    [process.execPath, "--preload", FAKE_CGROUP_PRELOAD, cliPath, ...command],
    {
      cwd: fixture.repoDir,
      env: {
        ...fixture.env,
        ...proxyEnvironment(proxy.url),
        TERM: "xterm",
        // A desktop terminal session: the CI-like host this runs on must not make it automated.
        E2E_FAKE_CGROUP:
          "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-e2e.scope\n",
        DEVINTERN_SKIP_LICENSE_CHECK: "0",
        WORKER_RELAY_URL: relayUrl,
        DEVINTERN_API_BASE: proxy.url,
        ...env,
      },
      terminal: {
        cols: 200,
        rows: 50,
        data: (_terminal, data) => {
          raw += decoder.decode(data, { stream: true });
        },
      },
    },
  );
  try {
    const deadline = Date.now() + 120_000;
    let consumed = 0;
    for (const [prompt, keys] of answers) {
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
      child.terminal!.write(keys);
    }
    const exitCode = await Promise.race([
      child.exited,
      Bun.sleep(Math.max(deadline - Date.now(), 1)).then(() => {
        throw new Error(`${command.join(" ")} did not exit.\n${stripAnsi(raw)}`);
      }),
    ]);
    await Bun.sleep(100);
    return { exitCode, output: stripAnsi(raw) };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.terminal?.close();
  }
}

async function withFixture(
  extraEnv: Record<string, string>,
  run: (ctx: {
    fixture: WorkerInitFixture;
    proxy: RecordingProxy;
    invocations: string;
  }) => Promise<void>,
  allowSignInHost = false,
): Promise<void> {
  const fixture = new WorkerInitFixture();
  const proxy = await startRecordingProxy();
  try {
    await fixture.seedRepository();
    const invocations = await installFakeAgent(fixture, extraEnv);
    // The harness sets CI=1 for every fixture; an interactive session has neither it nor a unit.
    if (!extraEnv.E2E_KEEP_CI) {
      delete fixture.env.CI;
      delete fixture.env.SYSTEMD_EXEC_PID;
    }
    await run({ fixture, proxy, invocations });
    // The DevIntern sign-in step may reach devintern.com (refused here); nothing else may.
    expect(
      proxy.requests().filter((request) => !(allowSignInHost && request.host === "devintern.com")),
    ).toEqual([]);
  } finally {
    await proxy.close();
    fixture.release();
  }
}

const tryDir = (fixture: WorkerInitFixture) =>
  join(fixture.workspaceDir, "try", "acme-app", "tasks");

ptyTest(
  "try mode: suggestions, a foreground run, then declining the worker",
  () =>
    withFixture({}, async ({ fixture, proxy, invocations }) => {
      const run = await runWizard(fixture, proxy, [
        [TRACKER_PROMPT, "\r"],
        [FIRST_PROMPT, "\r"],
        [WORKER_PROMPT, "n\r"],
      ]);
      expect(run.exitCode, run.output).toBe(0);
      // The wizard's own lines (before the run starts) carry no stack trace.
      const beforeRun = run.output.slice(0, run.output.indexOf("Running"));
      for (const pattern of STACK_TRACE_PATTERNS) expect(beforeRun).not.toMatch(pattern);
      expect(run.output).toContain("Try it on this repo first (no tracker needed)");
      expect(run.output).toContain("Your agent found 3 tasks:");
      const screen = run.output.replaceAll("\r\n", "\n");
      for (const n of [1, 2, 3]) {
        expect(screen).toContain(
          `\n   ${n}. E2E suggested task ${n}\n` +
            `      The greeting in src/greeting.ts is wrong (reason ${n}).\n` +
            "      src/greeting.ts\n",
        );
      }
      // `stripAnsi` drops the carriage returns that redraw the waiting line in place.
      expect(screen).toMatch(/\n {3}Reading the repository for small tasks[^\n]*… {2}\d+s/);
      expect(screen).toContain('Running "E2E suggested task 1"');
      expect(run.output).toContain("This is a normal interactive run: no sign-in needed");
      expect(run.output).toContain("Setup stops here");
      expect(run.output).toContain("devintern worker init");
      // Tasks live in the workspace, the scan wrote nothing to the checkout, and the run
      // made its branch there.
      expect(readdirSync(tryDir(fixture)).length).toBe(3);
      expect(existsSync(join(fixture.repoDir, "tasks"))).toBe(false);
      expect(
        await checkedCommand(["git", "status", "--porcelain"], fixture.repoDir, fixture.env),
      ).toBe("");
      expect(
        await checkedCommand(
          ["git", "branch", "--list", "feature/*"],
          fixture.repoDir,
          fixture.env,
        ),
      ).toContain("feature/");
      // Read-only scan first, then the run's own agent calls; the workspace was not written.
      expect(agentModes(invocations)[0]).toBe("suggest");
      expect(agentModes(invocations)).toContain("implement");
      expect(existsSync(fixture.configPath)).toBe(false);
    }),
  240_000,
);

for (const continues of [true, false]) {
  ptyTest(
    `try mode: ${continues ? "continuing to the worker ends with" : "stopping after the first task shows no"} automations that fit`,
    () =>
      withFixture({}, async ({ fixture, proxy }) => {
        writeFileSync(join(fixture.repoDir, "bun.lock"), "{}\n");
        await checkedCommand(["git", "add", "bun.lock"], fixture.repoDir, fixture.env);
        await checkedCommand(["git", "commit", "-m", "Lock"], fixture.repoDir, fixture.env);
        const answers: Answer[] = [
          [TRACKER_PROMPT, "\r"],
          [FIRST_PROMPT, "\r"],
          [WORKER_PROMPT, continues ? "\r" : "n\r"],
          ...(continues
            ? ([
                [TOKEN_PROMPT, "\r"],
                [/Add it\? Enter 1 to add it, or press Enter for none: $/, "1\r"],
              ] as Answer[])
            : []),
        ];
        const run = await runWizard(fixture, proxy, answers, proxy.url, ["worker", "init"], {
          DEVINTERN_SKIP_LICENSE_CHECK: "1",
        });
        expect(run.exitCode, run.output).toBe(0);
        if (continues) {
          expect(run.output).toContain("✅ Added dependency-security to");
        } else {
          expect(run.output).toContain("Setup stops here");
          expect(run.output).not.toContain("💡");
        }
      }),
    240_000,
  );
}

ptyTest(
  "try mode: a first run that ends incomplete keeps its task available",
  () =>
    withFixture(
      { E2E_AGENT_MODE: "incomplete" },
      async ({ fixture, proxy }) => {
        const run = await runWizard(fixture, proxy, [
          [TRACKER_PROMPT, "\r"],
          [FIRST_PROMPT, "\r"],
          [/Let the worker do the 3 tasks in the background\? \[Y\/n\]: $/, "\r"],
          [TOKEN_PROMPT, "\r"],
          [SIGN_IN_WAIT, "\r"],
        ]);
        expect(run.output).not.toContain("✅ The run finished");
        expect(run.output).toContain("The run did not complete: implementation incomplete");
        expect(run.output).not.toContain("set GITHUB_TOKEN and run again");
        const statuses = readdirSync(tryDir(fixture)).map(
          (name) => /status:.*/.exec(readFileSync(join(tryDir(fixture), name), "utf8"))?.[0],
        );
        expect(statuses).toEqual(["status: todo", "status: todo", "status: todo"]);
        // The readiness query the wizard saved matches all three.
        expect(fixture.config().defaults?.task_query).toBe("status=todo");
        expect(run.output).toContain("✅ Query works: 3 task(s) match right now.");
      },
      true,
    ),
  240_000,
);

ptyTest(
  "try mode: an automated environment never runs the task in the foreground",
  () =>
    withFixture({ E2E_KEEP_CI: "1" }, async ({ fixture, proxy, invocations }) => {
      const run = await runWizard(fixture, proxy, [
        [TRACKER_PROMPT, "\r"],
        [FIRST_PROMPT, "\r"],
        [WORKER_PROMPT, "n\r"],
      ]);
      expect(run.output).toContain("Not running it here: this looks like an automated environment");
      expect(run.output).toContain("--create-pr");
      expect(agentModes(invocations)).toEqual(["suggest"]);
    }),
  240_000,
);

ptyTest(
  "try mode: accepting the worker reaches the one sign-in step",
  () =>
    withFixture(
      {},
      async ({ fixture, proxy }) => {
        const run = await runWizard(fixture, proxy, [
          [TRACKER_PROMPT, "\r"],
          [FIRST_PROMPT, "2\r"],
          [WORKER_PROMPT, "\r"],
          [TOKEN_PROMPT, "\r"],
          [SIGN_IN_WAIT, "\r"],
        ]);
        // The query is set for the person: no prompt, the try tasks' own query is saved.
        expect(run.output).not.toMatch(QUERY_PROMPT);
        expect(run.output).not.toContain("Which tasks should the worker pick up?");
        expect(run.output).toContain("the worker picks up the try tasks (status=todo)");
        expect(run.output).toContain('Running "E2E suggested task 2"');
        expect(run.output).toContain("Setting up the worker");
        expect(run.output).toContain("Moving to a real tracker later");
        expect(run.output).not.toContain("Setup stops here");
        const config = fixture.config();
        expect(config.defaults?.tracker).toBe("markdown");
        expect(config.defaults?.task_query).toBe("status=todo");
        // The task that ran is no longer ready; the other two still are.
        const ready = readdirSync(tryDir(fixture)).filter((name) =>
          /status:\s*todo/.test(readFileSync(join(tryDir(fixture), name), "utf8")),
        );
        expect(ready.length).toBe(2);
      },
      true,
    ),
  240_000,
);

ptyTest(
  "try mode: a first run that pushes its branch does not cause a base-branch prompt",
  () =>
    withFixture(
      {},
      async ({ fixture, proxy }) => {
        // A GitHub origin that fetch and push reach, so the run really pushes its branch.
        await useHostedOrigin(fixture, "https://github.com/example-group/demo.git");
        // What `git clone` records; without it the wizard never compares against the default.
        await checkedCommand(
          ["git", "remote", "set-head", "origin", "main"],
          fixture.repoDir,
          fixture.env,
        );
        // `runWizard` answers exactly these prompts: an extra one stalls the wizard and fails.
        const answers: Answer[] = [
          [TRACKER_PROMPT, "\r"],
          [FIRST_PROMPT, "\r"],
          [WORKER_PROMPT, "\r"],
          [TOKEN_PROMPT, "\r"],
          [SIGN_IN_WAIT, "\r"],
        ];
        const run = await runWizard(fixture, proxy, answers);
        expect(run.output).not.toContain("Base tasks and PRs on");
        // Every question ends in "]: " or a hidden-input colon; only the expected ones appeared.
        // The hidden token prompt and the sign-in wait are not such questions.
        expect(run.output.match(/\[[^\]\n]*\]: /g) ?? []).toHaveLength(answers.length - 2);
        const git = (...args: string[]) =>
          checkedCommand(["git", ...args], fixture.repoDir, fixture.env);
        const pushed = await git(
          "for-each-ref",
          "--format=%(refname:strip=3)",
          "refs/remotes/origin/feature/",
        );
        expect(pushed, run.output).toContain("feature/try-1-");
        expect(run.output).toContain(`Back on main; the run's branch is ${pushed.trim()}`);
        expect((await git("branch", "--show-current")).trim()).toBe("main");
        expect(fixture.config().repos?.[0]?.default_branch).toBe("main");
        // Pushed without a GitHub client: the exit is 0, but the guidance and a
        // browser compare link are printed so a person can open the PR.
        expect(run.output).toContain("no GitHub token");
        expect(run.output).toContain("set GITHUB_TOKEN and run again");
        expect(run.output).toContain("Open the pull request in your browser:");
        expect(run.output).toContain(
          `https://github.com/example-group/demo/compare/main...${pushed.trim()}?expand=1`,
        );
      },
      true,
    ),
  240_000,
);

ptyTest(
  "try mode: skipping the GitHub sign-in saves the setup and asks once",
  () =>
    withFixture(
      {},
      async ({ fixture, proxy }) => {
        await useHostedOrigin(fixture, "https://github.com/example-group/demo.git");
        const relay = startCapabilitiesRelay(false, false, true);
        try {
          const answers: Answer[] = [
            [TRACKER_PROMPT, "\r"],
            [FIRST_PROMPT, "\r"],
            [WORKER_PROMPT, "\r"],
            [/Enter 1 or 2 \[1\]: $/, "\r"],
            [/Waiting for authentication callback/, "\r"],
          ];
          const run = await runWizard(fixture, proxy, answers, relay.url);
          expect(run.exitCode, run.output).toBe(2);
          expect(run.output).toContain(
            "DevIntern needs GitHub access to open pull requests. You can set it up later.",
          );
          expect(run.output).not.toContain("Bitbucket");
          expect(run.output.match(/How should DevIntern connect to GitHub\?/g)).toHaveLength(1);
          // Choosing the sign-in is the consent: no second question before the
          // address, and the Pilot step does not start the sign-in again.
          expect(run.output).not.toContain("Sign in with GitHub now");
          expect(run.output.match(/Waiting for authentication callback/g)).toHaveLength(1);
          expect(run.output).toContain("Sign-in skipped");
          expect(run.output).toContain("Worker setup saved");
          // Both steps are left: connecting GitHub, and the DevIntern sign-in.
          // The sign-in leads (connect refuses without it), and the connect hint shows once.
          const left = run.output.slice(run.output.indexOf("Left for you before the worker"));
          expect(left).toMatch(
            /1\. Sign in: `devintern worker login[^`]* github`\n\s+2\. Connect GitHub so it can open pull requests: `devintern worker connect github[^`]*` \(or set GITHUB_TOKEN in \S+\)\n\s+3\. Start the worker: `devintern worker[^`]*`/,
          );
          const closingLines = run.output
            .slice(run.output.indexOf("Sign-in skipped"))
            .split("\n")
            .filter((line) => line.trim() !== "");
          const text = closingLines.join("\n");
          expect(closingLines.length, text).toBeLessThanOrEqual(15);
          expect(text.match(/devintern worker connect github/g)).toHaveLength(1);
          expect(text.match(/devintern worker login/g)).toHaveLength(1);
          expect(text).not.toMatch(
            /customer-owned GitHub App|air-gapped|advanced no-relay mode|Automation entitlement/i,
          );
          expect(run.output).not.toContain("setup stopped");
          expect(fixture.config().defaults?.task_query).toBe("status=todo");
          // Text doctor closes with the same steps, in the same order, numbered.
          const doctor = Bun.spawn([process.execPath, cliPath, "worker", "doctor"], {
            cwd: fixture.repoDir,
            env: {
              ...fixture.env,
              ...proxyEnvironment(proxy.url),
              DEVINTERN_SKIP_LICENSE_CHECK: "0",
              WORKER_RELAY_URL: relay.url,
              DEVINTERN_API_BASE: proxy.url,
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          const doctorText = stripAnsi(
            `${await new Response(doctor.stdout).text()}${await new Response(doctor.stderr).text()}`,
          );
          await doctor.exited;
          const closing = doctorText.slice(doctorText.lastIndexOf("👉 Setup is fine"));
          expect(closing).toContain("2 steps left");
          const first = closing.indexOf("1) Sign in to start");
          const second = closing.indexOf(
            "2) After signing in, run `devintern worker connect github",
          );
          expect(first).toBeGreaterThan(-1);
          expect(second).toBeGreaterThan(first);
          expect(closing.match(/worker connect github/g)).toHaveLength(1);
        } finally {
          await relay.cleanup();
        }
      },
      true,
    ),
  240_000,
);

/** Trackers with a browser connection: how to pick them, and what the closing list says. */
const SKIPPED_CONNECTIONS = [
  {
    tracker: "github",
    name: "GitHub",
    pick: [[TRACKER_PROMPT, "5\r"]] as Answer[],
    again: [] as Answer[],
    env: ["GITHUB_REPO=example-group/demo"],
    query: "is:open label:devintern",
    steps: [
      /Connect GitHub: `devintern worker connect github[^`]*` \(or set GITHUB_TOKEN in \S+\.env\)/,
    ],
    authorize: ["github_authorize"],
  },
  {
    tracker: "linear",
    name: "Linear",
    pick: [[TRACKER_PROMPT, "4\r"]] as Answer[],
    again: [] as Answer[],
    env: [],
    query: '"eqIgnoreCase":"devintern"',
    steps: [
      /Connect Linear: `devintern worker connect linear[^`]*` \(or set LINEAR_API_KEY in \S+\.env\)/,
      /Connect GitHub so it can open pull requests: `devintern worker connect github[^`]*` \(or set GITHUB_TOKEN in \S+\.env\)/,
    ],
    authorize: ["linear_authorize", "github_authorize"],
  },
  {
    tracker: "jira",
    name: "Jira",
    pick: [
      [TRACKER_PROMPT, "3\r"],
      [/JIRA instance URL[^\n]*: $/, "https://example.atlassian.net\r"],
    ] as Answer[],
    // The saved site is the Enter default.
    again: [[/JIRA instance URL[^\n]*\[https:\/\/example\.atlassian\.net\]: $/, "\r"]] as Answer[],
    env: ["JIRA_BASE_URL=https://example.atlassian.net"],
    query: "labels = devintern",
    steps: [
      /Connect Jira: `devintern worker connect jira[^`]*` \(or set JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN in \S+\.env\)/,
      /Connect GitHub so it can open pull requests: `devintern worker connect github[^`]*` \(or set GITHUB_TOKEN in \S+\.env\)/,
    ],
    authorize: ["jira_authorize", "github_authorize"],
  },
];

for (const scenario of SKIPPED_CONNECTIONS) {
  const { name, tracker } = scenario;
  ptyTest(
    `skipping the sign-in while connecting ${name} as the tracker saves the setup and asks once`,
    () =>
      withFixture(
        {},
        async ({ fixture, proxy }) => {
          await useHostedOrigin(fixture, "https://github.com/example-group/demo.git");
          const relay = startCapabilitiesRelay(true, true, true);
          const connectQuestion = `How should DevIntern connect to ${name}?`;
          const count = (output: string, text: string) => output.split(text).length - 1;
          /** The connection question, the skipped sign-in, and Enter at everything after it. */
          const skip: Answer[] = [
            [/Enter 1 or 2 \[1\]: $/, "\r"],
            ...(tracker === "github"
              ? []
              : ([[/Sign in with GitHub now\? \[Y\/n\]: $/, "\r"]] as Answer[])),
            [/Waiting for authentication callback/, "\r"],
          ];
          const defaults: Record<string, Answer[]> = {
            linear: [[/Default Linear team key[^\n]*: $/, "\r"]],
            jira: [[/Default JIRA project key[^\n]*: $/, "\r"]],
            github: [],
          };
          // Pull requests: connect after setup, without another sign-in.
          const pullRequests: Answer[] =
            tracker === "github" ? [] : [[/Enter 1 or 2 \[1\]: $/, "\r"]];
          const query: Answer = [/Ready-tasks query \[[^\n]*\]: $/, "\r"];
          try {
            const run = await runWizard(
              fixture,
              proxy,
              [...scenario.pick, ...skip, ...defaults[tracker]!, ...pullRequests, query],
              relay.url,
            );
            expect(run.exitCode, run.output).toBe(2);
            expect(count(run.output, connectQuestion), run.output).toBe(1);
            expect(count(run.output, "Waiting for authentication callback")).toBe(1);
            expect(run.output).toContain(`${name} is not connected yet; connect it after setup.`);
            expect(run.output).toContain("checks the query once");
            expect(run.output).not.toContain("Query failed");
            expect(run.output).not.toContain("back to the tracker step");
            expect(run.output).not.toContain("setup stopped");

            expect(fixture.config().defaults).toMatchObject({
              tracker,
              task_query: expect.stringContaining(scenario.query),
            });
            expect(fixture.config().repos).toHaveLength(1);
            const savedEnv = readFileSync(fixture.envPath, "utf8");
            for (const line of scenario.env) expect(savedEnv).toContain(line);

            const left = run.output.slice(run.output.indexOf("Left for you before the worker"));
            const steps = [
              /Sign in: `devintern worker login[^`]* github`/,
              ...scenario.steps,
              /Start the worker: `[^`]+`/,
            ];
            expect(left.match(/^\s+\d+\. .+$/gm)?.length, left).toBe(steps.length);
            const list = steps.map((step, index) => `${index + 1}\\. ${step.source}`);
            expect(left).toMatch(new RegExp(list.join("\\s+")));

            const doctor = await fixture.run(["worker", "doctor", "--json"], {
              env: {
                ...proxyEnvironment(proxy.url),
                DEVINTERN_SKIP_LICENSE_CHECK: "0",
                WORKER_RELAY_URL: relay.url,
                DEVINTERN_API_BASE: proxy.url,
              },
            });
            const report = JSON.parse(doctor.stdout) as {
              result: string;
              nextSteps: { id: string }[];
            };
            expect(report.result, doctor.stdout).toBe("action_required");
            expect(report.nextSteps.map((step) => step.id)).toEqual([
              "sign-in",
              ...scenario.authorize,
            ]);

            // Both commands continue the same setup and offer the connection again.
            for (const command of [["worker", "init"], ["init"]]) {
              const again = await runWizard(
                fixture,
                proxy,
                [
                  ...scenario.again,
                  ...skip,
                  ...(tracker === "jira" ? defaults.jira! : []),
                  ...pullRequests,
                  query,
                ],
                relay.url,
                command,
              );
              expect(again.exitCode, again.output).toBe(2);
              expect(count(again.output, connectQuestion), again.output).toBe(1);
              expect(count(again.output, "Waiting for authentication callback")).toBe(1);
            }
            expect(fixture.config().defaults?.tracker).toBe(tracker);
          } finally {
            await relay.cleanup();
          }
        },
        true,
      ),
    240_000,
  );
}

ptyTest(
  "try mode: `devintern init` continues a setup stopped at the GitHub sign-in, without a query prompt",
  () =>
    withFixture(
      {},
      async ({ fixture, proxy }) => {
        await useHostedOrigin(fixture, "https://github.com/example-group/demo.git");
        const relay = startCapabilitiesRelay(false, false, true);
        const env = {
          ...proxyEnvironment(proxy.url),
          DEVINTERN_SKIP_LICENSE_CHECK: "0",
          WORKER_RELAY_URL: relay.url,
          DEVINTERN_API_BASE: proxy.url,
        };
        try {
          const stopped = await runWizard(
            fixture,
            proxy,
            [
              [TRACKER_PROMPT, "\r"],
              [FIRST_PROMPT, "\r"],
              [WORKER_PROMPT, "\r"],
              [/Enter 1 or 2 \[1\]: $/, "\r"],
              [/Waiting for authentication callback/, "\x03"],
            ],
            relay.url,
          );
          expect(stopped.exitCode, stopped.output).toBe(1);
          expect(fixture.config().defaults?.task_query).toBeUndefined();

          // Without a terminal: no prompt, no wizard, the two things left and the command.
          const piped = await fixture.run(["init"], { env });
          expect(piped.exitCode, piped.stderr).toBe(0);
          expect(piped.stdout).toContain("is registered in");
          expect(piped.stdout).toContain(
            "Left: set the ready-tasks query and sign in to start your 14-day Worker Pilot. " +
              "Continue in a terminal with `devintern worker init`.",
          );
          expect(fixture.config().defaults?.task_query).toBeUndefined();

          // Doctor names the query next to the sign-in.
          const doctor = await fixture.run(["worker", "doctor", "--json"], { env });
          const report = JSON.parse(doctor.stdout) as {
            result: string;
            summary: string;
            nextSteps: { id: string; command: string }[];
          };
          expect(doctor.exitCode, doctor.stdout).toBe(2);
          expect(report.result).toBe("action_required");
          expect(report.summary).toContain("setting the missing ready-tasks query");
          const step = report.nextSteps.find((next) => next.id === "fix-query");
          expect(step?.command).toContain("--task-query 'status=todo'");

          const resumed = await runWizard(
            fixture,
            proxy,
            [
              [/Enter 1 or 2 \[1\]: $/, "\r"],
              [/Waiting for authentication callback/, "\r"],
            ],
            relay.url,
            ["init"],
          );
          expect(resumed.exitCode, resumed.output).toBe(2);
          expect(resumed.output).toMatch(
            /▶️ {2}Continuing the worker setup for "\S+"\. Left: set the ready-tasks query and sign in/,
          );
          expect(resumed.output).not.toContain("How do you want to run tickets?");
          expect(resumed.output).not.toContain("Ready-tasks query [");
          expect(resumed.output).toContain("the worker picks up the try tasks (status=todo)");
          expect(resumed.output).toContain("Worker setup saved");
          expect(fixture.config().defaults?.task_query).toBe("status=todo");
          // The tasks of the first run are kept, not proposed again.
          expect(readdirSync(tryDir(fixture)).length).toBe(3);
        } finally {
          await relay.cleanup();
        }
      },
      true,
    ),
  240_000,
);

ptyTest(
  "try mode: the doctor's query step runs as printed",
  () =>
    withFixture(
      {},
      async ({ fixture, proxy }) => {
        await runWizard(fixture, proxy, [
          [TRACKER_PROMPT, "\r"],
          [FIRST_PROMPT, "\r"],
          [WORKER_PROMPT, "\r"],
          [TOKEN_PROMPT, "\r"],
          [SIGN_IN_WAIT, "\x03"],
        ]);
        // Put the workspace back to where a stop before the query step leaves it.
        const config = readFileSync(fixture.configPath, "utf8");
        writeFileSync(fixture.configPath, config.replace(/^task_query = .*\n/m, ""));
        expect(fixture.config().defaults?.task_query).toBeUndefined();
        const env = { ...proxyEnvironment(proxy.url), DEVINTERN_SKIP_LICENSE_CHECK: "0" };
        const doctor = await fixture.run(["worker", "doctor", "--json"], { env });
        const { nextSteps } = JSON.parse(doctor.stdout) as {
          nextSteps: { id: string; command: string }[];
        };
        const command = nextSteps.find((step) => step.id === "fix-query")!.command;
        const shim = `devintern() { '${process.execPath}' '${cliPath}' "$@"; }`;
        const child = Bun.spawn(["/bin/sh", "-c", `${shim}\n${command}`], {
          cwd: fixture.repoDir,
          env: { ...fixture.env, ...env },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const stdout = await new Response(child.stdout).text();
        // Only signing in is left.
        expect(await child.exited, stdout).toBe(2);
        expect(fixture.config().defaults?.task_query).toBe("status=todo");
      },
      true,
    ),
  240_000,
);

ptyTest(
  "try mode: a GitLab checkout is asked for a GitLab token, not a GitHub one",
  () =>
    withFixture(
      {},
      async ({ fixture, proxy }) => {
        await useHostedOrigin(fixture, "https://gitlab.com/example-group/demo.git");
        const token = "glpat-e2e-placeholder";
        const run = await runWizard(fixture, proxy, [
          [TRACKER_PROMPT, "\r"],
          [FIRST_PROMPT, "\r"],
          [WORKER_PROMPT, "\r"],
          [GITLAB_TOKEN_PROMPT, `${token}\r`],
          [SIGN_IN_WAIT, "\r"],
        ]);
        expect(run.output).not.toContain("GitHub token");
        expect(run.output).not.toContain("DevIntern needs GitHub access");
        expect(run.output).not.toContain(token);
        expect(run.output).toContain("DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST=true");
        expect(readFileSync(fixture.envPath, "utf8")).toContain(`GITLAB_CODE_HOST_TOKEN=${token}`);
        expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
      },
      true,
    ),
  240_000,
);

ptyTest(
  "try mode: a scan that finds nothing falls back to the docs-only sample",
  () =>
    withFixture({ E2E_SUGGEST_EMPTY: "1" }, async ({ fixture, proxy }) => {
      const run = await runWizard(fixture, proxy, [
        [TRACKER_PROMPT, "\r"],
        [SINGLE_WORKER_PROMPT, "n\r"],
      ]);
      expect(run.output).toContain("using a small docs-only sample");
      expect(run.output).toContain("DevIntern sample task: add a short note to CONTRIBUTING.md");
      expect(run.output).toContain(
        "      This is a sample task created by `devintern worker init`",
      );
      expect(run.output).toContain("      CONTRIBUTING.md");
      expect(run.output).not.toContain("Your agent found");
      expect(readdirSync(tryDir(fixture))).toEqual(["devintern-sample-first-task.md"]);
    }),
  240_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker init --non-interactive --tracker try writes the tasks and never runs them",
  () =>
    withFixture({}, async ({ fixture, invocations }) => {
      const result = await fixture.run([
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "try",
        "--repo-from-cwd",
        "--json",
      ]);
      const report = parseReport(result.stdout);
      expect(report.tracker).toBe("markdown");
      const { trial } = report as unknown as {
        trial: { source: string; tasks: { path: string; summary?: string; files?: string[] }[] };
      };
      expect(trial.source).toBe("agent");
      expect(trial.tasks.length).toBe(3);
      expect(trial.tasks[0]).toMatchObject({
        summary: "The greeting in src/greeting.ts is wrong (reason 1). Change it.",
        files: ["src/greeting.ts"],
      });
      const step = report.nextSteps.find((next) => next.id === "run-first-task");
      expect(step?.command).toContain(trial.tasks[0]!.path);
      expect(step?.command).toContain("--create-pr");
      // Only the scan ran; nothing implemented a task.
      expect(agentModes(invocations)).toEqual(["suggest"]);
      expect(readdirSync(tryDir(fixture)).length).toBe(3);
    }),
  AGENT_TEST_TIMEOUT_MS,
);
