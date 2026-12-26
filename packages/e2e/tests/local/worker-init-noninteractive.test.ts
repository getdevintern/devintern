/**
 * `devintern worker init --non-interactive`: the flag-driven, prompt-free
 * worker setup, fully offline.
 *
 * The built CLI runs with stdin closed and no TTY against a Markdown task
 * folder and a checkout whose `origin` is a local bare repository, so the
 * tracker, repository-access, and query checks all run for real without a
 * network or credentials. PATH holds only `git`, `bun`, and (when a test
 * wants it) a stub `claude` CLI; see `helpers/worker-init.ts`.
 */
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { startCapabilitiesRelay } from "../../helpers/capabilities-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { checkedCommand } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { storeSession } from "../../helpers/signed-in-worker";
import {
  STACK_TRACE_PATTERNS,
  WorkerInitFixture,
  installSignedOutAgent,
  outputLines,
  parseReport,
  useHostedOrigin,
} from "../../helpers/worker-init";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const SUPABASE_PRELOAD = resolve(import.meta.dir, "../../helpers/supabase-redirect-preload.cjs");
const GITHUB_PRELOAD = resolve(import.meta.dir, "../../helpers/github-api-redirect-preload.cjs");
const cliTest = test.skipIf(!existsSync(cliPath));

async function withFixture(
  run: (fixture: WorkerInitFixture) => Promise<void>,
  options?: ConstructorParameters<typeof WorkerInitFixture>[0],
): Promise<void> {
  const fixture = new WorkerInitFixture(options);
  try {
    await fixture.seedRepository();
    await run(fixture);
  } finally {
    fixture.release();
  }
}

function expectNoStackTrace(result: CommandResult): void {
  for (const pattern of STACK_TRACE_PATTERNS) {
    expect(result.stdout).not.toMatch(pattern);
    expect(result.stderr).not.toMatch(pattern);
  }
}

/** One `❌` line on stderr, nothing on stdout, exit 1, no workspace files. */
function expectInputError(
  fixture: WorkerInitFixture,
  result: CommandResult,
  message: string,
): void {
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.stdout).toBe("");
  const lines = outputLines(result.stderr);
  expect(lines.filter((line) => line.startsWith("❌"))).toEqual([expect.stringContaining(message)]);
  expect(lines[0]).toStartWith("❌");
  expectNoStackTrace(result);
  expect(fixture.workspaceFiles()).toEqual([]);
}

cliTest(
  "worker init --non-interactive: a host without a systemd user bus gets run-foreground, not service",
  async () => {
    await withFixture(async (fixture) => {
      const result = await fixture.init(["--json"], {
        env: {
          XDG_RUNTIME_DIR: "/nonexistent-devintern-e2e",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent-devintern-e2e/bus",
        },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const report = parseReport(result.stdout);
      const ids = report.nextSteps.map((step) => step.id);
      expect(ids).toContain("run-foreground");
      expect(ids).not.toContain("service");
      expect(report.nextSteps.find((step) => step.id === "run-foreground")?.command).toBe(
        "devintern worker",
      );
    });
  },
);

cliTest(
  "worker init --non-interactive: automations that fit are optional next steps, never installed",
  async () => {
    await withFixture(async (fixture) => {
      const plain = parseReport((await fixture.init(["--json"])).stdout);
      expect(plain.nextSteps.map((step) => step.id)).not.toContain("add-automation");

      writeFileSync(join(fixture.repoDir, "bun.lock"), "{}\n");
      const result = await fixture.init(["--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      const report = parseReport(result.stdout);
      expect(report.nextSteps.slice(0, -1)).toEqual(plain.nextSteps);
      const step = report.nextSteps.at(-1);
      expect(step).toMatchObject({
        id: "add-automation",
        message: expect.stringContaining("acme-app has a bun.lock and no Dependabot"),
        command: expect.stringMatching(
          /^devintern automations add dependency-security --repo acme-app/,
        ),
      });
      expect(readFileSync(fixture.configPath, "utf8")).not.toContain("dependency-security");

      const added = await fixture.run(step!.command.split(" ").slice(1));
      expect(added.exitCode, added.stderr).toBe(0);
      const after = parseReport((await fixture.init(["--json"])).stdout);
      expect(after.nextSteps).toEqual(plain.nextSteps);
    });
  },
  120_000,
);

cliTest(
  "worker init --non-interactive: a code host that never answers adds at most the time limit and no text",
  async () => {
    await withFixture(async (fixture) => {
      let stalled = false;
      let stalledRequests = 0;
      // Setup's own checks are answered; the CI history is what never arrives.
      const host = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        fetch: (request) => {
          const { pathname } = new URL(request.url);
          if (pathname === "/repos/e2e-org/fixture") {
            return Response.json({
              id: 1,
              name: "fixture",
              default_branch: "main",
              private: true,
              permissions: { push: true },
            });
          }
          if (stalled && pathname.endsWith("/actions/runs")) {
            stalledRequests++;
            return new Promise<Response>(() => {});
          }
          return Response.json({ message: "Not Found" }, { status: 404 });
        },
      });
      try {
        await useHostedOrigin(fixture, "https://github.com/e2e-org/fixture.git");
        const env = {
          GITHUB_TOKEN: "ghp_e2e_not_a_token",
          BUN_OPTIONS: `--preload ${GITHUB_PRELOAD}`,
          E2E_GITHUB_API_URL: host.url.origin,
        };
        const timed = async () => {
          const startedAt = Date.now();
          const result = await fixture.init(["--json"], { env });
          expect(result.exitCode, result.stdout).toBe(0);
          return { result, ms: Date.now() - startedAt };
        };
        await timed();
        const answered = await timed();
        stalled = true;
        const waited = await timed();
        expect(stalledRequests).toBe(1);
        expect(waited.ms - answered.ms).toBeLessThan(13_000);
        expect(waited.result.stdout).toBe(answered.result.stdout);
        expect(waited.result.stderr).toBe(answered.result.stderr);
      } finally {
        await host.stop(true);
      }
    });
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: markdown without --task-query saves status=todo, and a re-run is unchanged",
  async () => {
    await withFixture(async (fixture) => {
      const args = [
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "markdown",
        "--repo-from-cwd",
        "--json",
      ];
      const env = { MARKDOWN_TASKS_DIR: fixture.tasksDir };
      const first = await fixture.run(args, { env });
      expect(first.exitCode, first.stderr).toBe(0);
      expect(parseReport(first.stdout)).toMatchObject({
        result: "success",
        taskQuery: "status=todo",
      });
      expect(fixture.config().defaults).toMatchObject({ task_query: "status=todo" });
      const hashes = () => [fixture.configPath, fixture.envPath].map((path) => fixture.hash(path));
      const before = hashes();

      const again = await fixture.run(args, { env });
      expect(again.exitCode, again.stderr).toBe(0);
      expect(parseReport(again.stdout)).toMatchObject({
        result: "unchanged",
        taskQuery: "status=todo",
      });
      expect(hashes()).toEqual(before);
    });
  },
);

cliTest(
  "worker init --non-interactive: markdown happy path writes the workspace and doctor agrees",
  async () => {
    await withFixture(async (fixture) => {
      const result = await fixture.init(["--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expectNoStackTrace(result);

      // stdout is exactly one JSON document (JSON.parse rejects trailing text).
      const report = parseReport(result.stdout);
      expect(report).toMatchObject({
        schema: "devintern.worker-init",
        version: 1,
        result: "success",
        workspaceDir: fixture.workspaceDir,
        tracker: "markdown",
        taskQuery: "status=todo",
        repo: { name: "acme-app", remote: fixture.remoteDir, added: true },
      });
      expect(report.error).toBeUndefined();
      expect([...report.filesWritten].sort()).toEqual([fixture.envPath, fixture.configPath]);
      const checks = Object.fromEntries(report.checks.map((check) => [check.name, check]));
      expect(checks.query).toMatchObject({ status: "pass" });
      expect(checks.query!.message).toContain("1 task matches");
      expect(checks.repo).toMatchObject({ status: "pass" });
      expect(checks.repo!.message).toContain("remote reachable");
      expect(checks.harness).toMatchObject({ status: "pass" });
      expect(report.checks.filter((check) => check.status === "fail")).toEqual([]);
      // Never started here: starting the worker stays a next step (the service,
      // or the foreground worker on a host without a systemd user session).
      const ids = report.nextSteps.map((step) => step.id);
      expect(ids.includes("service") || ids.includes("run-foreground")).toBe(true);

      expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(fixture.envPath, "utf8")).toContain(
        `MARKDOWN_TASKS_DIR=${fixture.tasksDir}`,
      );
      const config = fixture.config();
      expect(config.defaults).toMatchObject({ tracker: "markdown", task_query: "status=todo" });
      expect(config.repos).toEqual([
        expect.objectContaining({ name: "acme-app", remote: fixture.remoteDir }),
      ]);

      // Init never starts or installs anything.
      expect(fixture.workspaceFiles()).not.toContain("devintern-worker.service");

      // A follow-up doctor reads the same files and reaches the same verdict.
      const doctor = await fixture.run(["worker", "doctor"]);
      expect(doctor.exitCode, doctor.stdout).toBe(0);
      expect(doctor.stdout).toContain("✅ Tracker credentials — markdown ([defaults])");
      expect(doctor.stdout).toContain("✅ Task query — markdown ([defaults]): 1 task matches");
      expect(doctor.stdout).toContain(
        `✅ Repository access — [[repos]] "acme-app" (${fixture.remoteDir}): remote reachable`,
      );
      expect(doctor.stdout).toContain("✅ Agent harness — claude-code");
      expect(doctor.stdout).not.toContain("❌");
    });
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: a task with `status: To Do` matches the default status=todo query",
  async () => {
    await withFixture(
      async (fixture) => {
        writeFileSync(
          join(fixture.tasksDir, "my-feature.md"),
          "---\nkey: my-feature\nstatus: To Do\ntype: Feature\n---\n\n# Add user profile page\n",
        );
        const result = await fixture.init(["--json"]);
        expect(result.exitCode, result.stderr).toBe(0);
        const report = parseReport(result.stdout);
        expect(report.taskQuery).toBe("status=todo");

        const doctor = await fixture.run(["worker", "doctor", "--json"]);
        expect(doctor.exitCode, doctor.stdout).toBe(0);
        for (const { checks } of [report, parseReport(doctor.stdout)]) {
          const query = checks.find((check) => check.name === "query");
          expect(query).toMatchObject({ status: "pass" });
          expect(query!.message).toContain("1 task matches");
        }
      },
      { tasks: 0 },
    );
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: text mode prints the report and next steps on stdout",
  async () => {
    await withFixture(async (fixture) => {
      const result = await fixture.init();
      expect(result.exitCode, result.stderr).toBe(0);
      expectNoStackTrace(result);
      expect(result.stdout).toContain("1 task matches");
      expect(result.stdout).toContain("devintern worker");
      expect(() => JSON.parse(result.stdout)).toThrow();
      expect(fixture.config().defaults?.tracker).toBe("markdown");
    });
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: a query with 0 matches is a warning, not a failure",
  async () => {
    await withFixture(
      async (fixture) => {
        const result = await fixture.init(["--json"]);
        expect(result.exitCode, result.stderr).toBe(0);
        const report = parseReport(result.stdout);
        expect(report.result).toBe("success");
        const query = report.checks.find((check) => check.name === "query");
        expect(query).toMatchObject({ status: "warn" });
        expect(query!.message).toContain("0 tasks match");
        expect(query!.hint).toContain("matches nothing");
      },
      { tasks: 0 },
    );
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: a missing MARKDOWN_TASKS_DIR is created, and a re-run is unchanged",
  async () => {
    await withFixture(async (fixture) => {
      const tasksDir = join(fixture.root, "new-tasks");
      const envFile = join(fixture.root, "markdown.env");
      writeFileSync(envFile, `MARKDOWN_TASKS_DIR=${tasksDir}\n`, { mode: 0o600 });

      const result = await fixture.init(["--env-file", envFile, "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expectNoStackTrace(result);
      const report = parseReport(result.stdout);
      expect(report.result).toBe("success");
      expect(statSync(tasksDir).isDirectory()).toBe(true);
      expect(report.warnings).toContain(
        `Created the markdown tasks folder ${tasksDir} (MARKDOWN_TASKS_DIR); add your task files there.`,
      );
      const query = report.checks.find((check) => check.name === "query");
      expect(query).toMatchObject({ status: "warn" });
      expect(query!.message).toContain("0 tasks match");

      const again = parseReport((await fixture.init(["--env-file", envFile, "--json"])).stdout);
      expect(again.result).toBe("unchanged");
      expect(
        (again.warnings ?? []).some((warning) => warning.startsWith("Created the markdown")),
      ).toBe(false);
    });
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: markdown without MARKDOWN_TASKS_DIR defaults ./tasks in the checkout",
  async () => {
    await withFixture(async (fixture) => {
      const none = { MARKDOWN_TASKS_DIR: "" };
      // Outside a checkout and without --repo-from-cwd: still missing_input, with a retry step.
      const missing = await fixture.run(
        [
          "worker",
          "init",
          "--non-interactive",
          "--tracker",
          "markdown",
          "--task-query",
          "status=todo",
          "--json",
        ],
        { cwd: fixture.root, env: none },
      );
      expect(missing.exitCode).toBe(1);
      const failed = parseReport(missing.stdout);
      expect(failed.code).toBe("missing_input");
      expect(failed.taskQuery).toBe("status=todo");
      expect(failed.nextSteps[0]?.id).toBe("retry");
      expect(failed.nextSteps[0]?.command).toContain("MARKDOWN_TASKS_DIR=");

      // --repo-from-cwd: the wizard's default, ./tasks in the checkout, created.
      const result = await fixture.init(["--json"], { env: none });
      expect(result.exitCode, result.stdout + result.stderr).toBeLessThanOrEqual(2);
      const report = parseReport(result.stdout);
      expect(["success", "action_required"]).toContain(report.result);
      const tasksDir = join(fixture.repoDir, "tasks");
      expect(statSync(tasksDir).isDirectory()).toBe(true);
      expect(readFileSync(fixture.envPath, "utf8")).toContain(`MARKDOWN_TASKS_DIR=${tasksDir}`);
      expect(report.warnings).toContain(
        `Created the markdown tasks folder ${tasksDir} (MARKDOWN_TASKS_DIR); add your task files there.`,
      );
    });
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: a failed run removes the MARKDOWN_TASKS_DIR it created",
  async () => {
    await withFixture(async (fixture) => {
      const tasksDir = join(fixture.root, "new-tasks");
      // The registered repository's remote is gone, so the repo check fails.
      rmSync(fixture.remoteDir, { recursive: true, force: true });

      const result = await fixture.init(["--json"], { env: { MARKDOWN_TASKS_DIR: tasksDir } });
      expect(result.exitCode).toBe(1);
      expectNoStackTrace(result);
      const report = parseReport(result.stdout);
      expect(report.result).toBe("failure");
      expect(report.checks.find((check) => check.name === "repo")?.status).toBe("fail");
      expect(existsSync(tasksDir)).toBe(false);
      expect(
        (report.warnings ?? []).some((warning) => warning.startsWith("Created the markdown")),
      ).toBe(false);
    });
  },
  180_000,
);

cliTest(
  "worker init --non-interactive --sign-in: a failed run lists the fix before complete-sign-in",
  async () => {
    await withFixture(async (fixture) => {
      // The registered repository's remote is gone, so the repo check fails.
      rmSync(fixture.remoteDir, { recursive: true, force: true });

      const result = await fixture.init(["--sign-in", "github", "--json"], {
        env: { DEVINTERN_SKIP_LICENSE_CHECK: "" },
      });
      expect(result.exitCode, result.stdout).toBe(1);
      expectNoStackTrace(result);
      const report = parseReport(result.stdout);
      expect(report.result).toBe("failure");
      expect(report.signIn?.complete).toContain("--complete");
      const code = report.signIn?.confirmationCode ?? "";
      expect(code).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
      expect(report.nextSteps?.find((step) => step.id === "complete-sign-in")?.message).toContain(
        code,
      );
      const ids = (report.nextSteps ?? []).map((step) => step.id);
      expect(ids[0]).toBe("fix-repo-access");
      expect(ids).toContain("complete-sign-in");
      expect(ids.indexOf("complete-sign-in")).toBeGreaterThan(0);
    });
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: no agent CLI on PATH fails the harness check with exit 1",
  async () => {
    await withFixture(
      async (fixture) => {
        const result = await fixture.init(["--json"]);
        expect(result.exitCode, result.stdout).toBe(1);
        expectNoStackTrace(result);
        const report = parseReport(result.stdout);
        expect(report.result).toBe("failure");
        // The checks ran (no input error); only the harness fails.
        expect(report.error).toBeUndefined();
        const failed = report.checks.filter((check) => check.status === "fail");
        expect(failed.map((check) => check.name)).toEqual(["harness"]);
        expect(failed[0]!.message).toContain('Harness "claude-code" is not installed');
        expect(failed[0]!.hint).toContain("AGENT_HARNESS");
      },
      { agent: false },
    );
  },
  180_000,
);

cliTest(
  "worker init --non-interactive: input errors write nothing and exit 1 with one line",
  async () => {
    await withFixture(async (fixture) => {
      // Missing flags, text mode: every missing flag and variable in one line.
      // Jira has a default query (open tickets labeled `devintern`), so
      // `--task-query` is not among them. The token variables are required
      // because the fixture's relay offers no Jira sign-in.
      expectInputError(
        fixture,
        await fixture.run(["worker", "init", "--non-interactive", "--tracker", "jira"]),
        "missing: JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN.",
      );

      // Missing flags, JSON mode: the error is in the document, stderr stays empty.
      const missingJson = await fixture.run(["worker", "init", "--non-interactive", "--json"]);
      expect(missingJson.exitCode).toBe(1);
      expect(missingJson.stderr).toBe("");
      const missingReport = parseReport(missingJson.stdout);
      expect(missingReport).toMatchObject({
        schema: "devintern.worker-init",
        version: 1,
        result: "failure",
        tracker: null,
        filesWritten: [],
        checks: [],
      });
      expect(missingReport.error).toStartWith("missing: --tracker, --task-query.");
      expect(fixture.workspaceFiles()).toEqual([]);

      // A secret-looking flag is refused without echoing its value.
      const secretValue = `e2e-flag-secret-${crypto.randomUUID()}`;
      const secretFlag = await fixture.run([
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "jira",
        "--task-query",
        "project = DEV",
        "--jira-token",
        secretValue,
      ]);
      expectInputError(fixture, secretFlag, "Unknown option: --jira-token.");
      expect(secretFlag.stderr).toContain("Secrets are never accepted as flags");
      expect(secretFlag.stderr).not.toContain(secretValue);

      // Unsupported tracker (JSON).
      const tracker = await fixture.run([
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "youtrack",
        "--task-query",
        "x",
        "--json",
      ]);
      expect(tracker.exitCode).toBe(1);
      expect(parseReport(tracker.stdout).error).toStartWith(
        'Unsupported --tracker "youtrack". Supported trackers: jira,',
      );
      expect(fixture.workspaceFiles()).toEqual([]);
      // ...and in text mode.
      expectInputError(
        fixture,
        await fixture.run([
          "worker",
          "init",
          "--non-interactive",
          "--tracker",
          "youtrack",
          "--task-query",
          "x",
        ]),
        'Unsupported --tracker "youtrack".',
      );

      // An --env-file readable by others is refused before it is read.
      const envFile = join(fixture.root, "creds.env");
      const fileSecret = `e2e-envfile-secret-${crypto.randomUUID()}`;
      writeFileSync(
        envFile,
        `JIRA_BASE_URL=https://jira.invalid\nJIRA_EMAIL=bot@example.invalid\nJIRA_API_TOKEN=${fileSecret}\n`,
      );
      chmodSync(envFile, 0o644);
      const loose = await fixture.run([
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "jira",
        "--task-query",
        "project = DEV",
        "--env-file",
        envFile,
      ]);
      expectInputError(
        fixture,
        loose,
        `Refusing to read --env-file ${envFile}: mode 0644 lets group or others read it. Fix: chmod 600 ${envFile}`,
      );
      expect(loose.stderr).not.toContain(fileSecret);

      // --repo-from-cwd outside a git repository.
      const plain = join(fixture.root, "plain");
      mkdirSync(plain);
      expectInputError(
        fixture,
        await fixture.init([], { cwd: plain }),
        `--repo-from-cwd: ${plain} is not inside a git repository.`,
      );

      // --repo-from-cwd in a checkout without an origin remote.
      const noOrigin = join(fixture.root, "no-origin");
      mkdirSync(noOrigin);
      await checkedCommand(["git", "init", "--initial-branch", "main"], noOrigin, fixture.env);
      expectInputError(
        fixture,
        await fixture.init([], { cwd: noOrigin }),
        `--repo-from-cwd: ${noOrigin} has no origin remote.`,
      );

      // Non-interactive flags without --non-interactive.
      expectInputError(
        fixture,
        await fixture.run(["worker", "init", "--yes", "--json"]),
        "--yes needs --non-interactive.",
      );
      expectInputError(
        fixture,
        await fixture.run(["worker", "init", "--tracker", "markdown"]),
        "--tracker needs --non-interactive.",
      );
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive: Jira without a token on a relay with Jira sign-in saves the setup and asks to connect (exit 2)",
  async () => {
    const relay = startCapabilitiesRelay(false, true);
    try {
      await withFixture(async (fixture) => {
        const result = await fixture.run(
          ["worker", "init", "--non-interactive", "--tracker", "jira", "--repo-from-cwd", "--json"],
          { env: { WORKER_RELAY_URL: relay.url } },
        );
        expect(result.exitCode, result.stdout + result.stderr).toBe(2);
        expectNoStackTrace(result);
        const report = parseReport(result.stdout);
        expect(report).toMatchObject({ result: "action_required", tracker: "jira" });
        expect(report.error).toBeUndefined();
        expect(report.checks.find((check) => check.name === "credentials")).toMatchObject({
          status: "action",
          message: "jira ([defaults]): Jira is not connected yet",
        });
        const step = report.nextSteps.find((entry) => entry.id === "jira_authorize");
        expect(step?.command).toStartWith("devintern worker connect jira");
        expect(fixture.config().defaults).toMatchObject({ tracker: "jira" });
      });
    } finally {
      await relay.cleanup();
    }
  },
  120_000,
);

cliTest(
  "worker init --non-interactive: an existing workspace is refused without --yes, and --yes updates only the query",
  async () => {
    await withFixture(async (fixture) => {
      const first = await fixture.init(["--json"]);
      expect(first.exitCode, first.stderr).toBe(0);
      const configBefore = readFileSync(fixture.configPath, "utf8");
      const envBefore = fixture.hash(fixture.envPath);

      // Without --yes: refused, one line, nothing changes.
      const refused = await fixture.init([], { query: "status=ready" });
      expect(refused.exitCode).toBe(1);
      expect(refused.stdout).toBe("");
      expect(outputLines(refused.stderr)).toEqual([
        `❌ ${fixture.configPath} already exists with other settings; nothing was changed. Pass --yes to update its tracker, task_query, and repository entries (all other settings are kept).`,
        expect.stringContaining("--task-query 'status=ready' --repo-from-cwd --yes"),
      ]);
      // Text output is for a person: the rerun hint leaves out the agent's --json.
      expect(refused.stderr).not.toContain("--json");
      expect(readFileSync(fixture.configPath, "utf8")).toBe(configBefore);
      expect(fixture.hash(fixture.envPath)).toBe(envBefore);

      // With --yes and only a new query: just task_query changes.
      const updated = await fixture.init(["--yes", "--json"], { query: "status=ready" });
      expect(updated.exitCode, updated.stderr).toBe(0);
      const report = parseReport(updated.stdout);
      expect(report).toMatchObject({
        result: "success",
        tracker: "markdown",
        taskQuery: "status=ready",
        repo: { name: "acme-app", added: false },
        filesWritten: [fixture.configPath],
      });
      const configAfter = readFileSync(fixture.configPath, "utf8");
      expect(configAfter).toBe(
        configBefore.replace('task_query = "status=todo"', 'task_query = "status=ready"'),
      );
      expect(configAfter).not.toBe(configBefore);
      expect(fixture.config().repos).toHaveLength(1);
      expect(fixture.hash(fixture.envPath)).toBe(envBefore);
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive: concurrent runs write once and register one repo",
  async () => {
    await withFixture(async (fixture) => {
      const runs = await Promise.all([1, 2, 3].map(() => fixture.init(["--json"])));
      const reports = runs.map((run) => parseReport(run.stdout));
      const writers = reports.filter((report) => report.filesWritten.length > 0);
      expect(writers).toHaveLength(1);
      expect(writers[0]!.error).toBeUndefined();
      expect(writers[0]!.result).toBe("success");
      const others = runs
        .map((run, index) => ({ run, report: reports[index]! }))
        .filter(({ report }) => report.filesWritten.length === 0);
      expect(others).toHaveLength(2);
      for (const { run, report } of others) {
        if (report.result === "unchanged") {
          // Started after the winner saved the same config: a no-op (exit 0).
          expect(report.error).toBeUndefined();
          expect(run.exitCode).toBe(0);
          continue;
        }
        // Otherwise the write lock was held while the winner was writing.
        expect(report.result).toBe("failure");
        expect(report.checks).toEqual([]);
        expect(report.error).toMatch(/already exists|being modified|another|in progress|lock/i);
        expect(run.exitCode).toBe(1);
      }
      const config = readFileSync(fixture.configPath, "utf8");
      expect(config.match(/^\[\[repos\]\]$/gm)).toHaveLength(1);
      expect(fixture.config().repos).toHaveLength(1);
    });
  },
  240_000,
);

cliTest(
  "worker init without a TTY points to --non-interactive and writes nothing",
  async () => {
    await withFixture(async (fixture) => {
      const result = await fixture.run(["worker", "init"]);
      expect(result.exitCode).toBe(1);
      expectNoStackTrace(result);
      const output = result.stdout + result.stderr;
      expect(output).toContain("❌ 'devintern worker init' needs a terminal for its prompts.");
      expect(output).toContain(
        'devintern worker init --non-interactive --tracker jira --task-query "<query>" --repo-from-cwd',
      );
      expect(fixture.workspaceFiles()).toEqual([]);
    });
  },
  120_000,
);

cliTest(
  "worker init --non-interactive: --env-file secrets never reach stdout or stderr",
  async () => {
    await withFixture(async (fixture) => {
      const token = `ghp_e2eInitSecret${crypto.randomUUID().replaceAll("-", "")}`;
      const licenseKey = `E2E-LICENSE-${crypto.randomUUID()}`;
      const envFile = join(fixture.root, "creds.env");
      writeFileSync(
        envFile,
        [
          `export GITHUB_TOKEN="${token}"`,
          `LICENSE_KEY=${licenseKey}`,
          `MARKDOWN_TASKS_DIR=${fixture.tasksDir}`,
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      chmodSync(envFile, 0o600);
      const expectRedacted = (result: CommandResult) => {
        for (const secret of [token, licenseKey]) {
          for (const output of [result.stdout, result.stderr]) {
            expect(output).not.toContain(secret);
            expect(output).not.toContain(encodeURIComponent(secret));
          }
        }
      };

      const args = [
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "markdown",
        "--task-query",
        "status=todo",
        "--repo-from-cwd",
        "--env-file",
        envFile,
      ];
      const json = await fixture.run([...args, "--json"]);
      expectRedacted(json);
      expect(json.exitCode, json.stderr).toBe(0);
      expect(parseReport(json.stdout).result).toBe("success");
      // The secrets reached the workspace .env (mode 0600), just never the terminal.
      const saved = readFileSync(fixture.envPath, "utf8");
      expect(saved).toContain(token);
      expect(saved).toContain(licenseKey);
      expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);

      const text = await fixture.run([...args, "--yes"]);
      expectRedacted(text);
      expect(text.exitCode, text.stderr).toBe(0);
      expectRedacted(await fixture.run(["worker", "doctor"]));
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive --start: with only sign-in left it records the intent and shrinks the next steps",
  async () => {
    await withFixture(async (fixture) => {
      const result = await fixture.init(["--start", "--json"], {
        env: { DEVINTERN_SKIP_LICENSE_CHECK: "0" },
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(2);
      expectNoStackTrace(result);
      const report = parseReport(result.stdout);
      expect(report.result).toBe("action_required");
      expect(report.start).toEqual({ result: "after_sign_in" });
      // The completing `worker login` pairs the relay and starts the service,
      // so neither is a separate step.
      expect(report.nextSteps.map((step) => step.id)).toEqual(["sign-in"]);
      const intentPath = join(fixture.workspaceDir, "state", "code", "start-after-sign-in.json");
      expect(existsSync(intentPath)).toBe(true);
      expect(JSON.parse(readFileSync(intentPath, "utf8"))).toMatchObject({ relay: true });
      expect(fixture.workspaceFiles()).not.toContain("devintern-worker.service");
    });
  },
  120_000,
);

cliTest(
  "worker init --non-interactive: no sign-in yet is action_required (exit 2) in init and doctor alike, and a skipped check passes",
  async () => {
    await withFixture(async (fixture) => {
      // Licensing on, with no LICENSE_KEY or session in the temp HOME: nothing
      // is broken; signing in to start the Worker Pilot is the one step left.
      const licensing = { DEVINTERN_SKIP_LICENSE_CHECK: "0" };
      const init = await fixture.init(["--json"], { env: licensing });
      expect(init.exitCode, init.stdout + init.stderr).toBe(2);
      const report = parseReport(init.stdout);
      expect(report.result).toBe("action_required");
      const entitlement = report.checks.find((check) => /entitlement/i.test(check.label));
      expect(entitlement, init.stdout).toMatchObject({
        status: "action",
        message: "Not started: sign in to begin your 14-day free Worker Pilot, no card required",
      });
      expect(report.nextSteps[0]?.id).toBe("sign-in");
      expect(report.nextSteps[0]?.command).toMatch(
        /^devintern worker login( --workspace \S+)? github --no-wait --json$/,
      );
      expectNoStackTrace(init);
      // The setup is kept, so doctor has a workspace to judge.
      expect(fixture.config().defaults).toMatchObject({ tracker: "markdown" });

      const doctor = await fixture.run(["worker", "doctor"], { env: licensing });
      expect(doctor.exitCode, doctor.stdout + doctor.stderr).toBe(2);
      expect(doctor.stdout).toMatch(/👉 Automation entitlement — Not started/);
      expect(doctor.stdout).not.toMatch(/❌ Automation entitlement/);

      // With the check skipped, doctor passes on the same workspace.
      const skipped = await fixture.run(["worker", "doctor"], {
        env: { DEVINTERN_SKIP_LICENSE_CHECK: "1" },
      });
      expect(skipped.exitCode, skipped.stdout + skipped.stderr).toBe(0);
    });
  },
  120_000,
);

/**
 * Seed an existing non-GitHub workspace whose remote is the GitHub repository
 * `slug`, rewritten to the fixture's local bare remote so git stays offline.
 */
function seedGitHubRemoteWorkspace(fixture: WorkerInitFixture, slug = "e2e-org/fixture"): void {
  const remote = `https://github.com/${slug}.git`;
  const gitConfig = join(fixture.root, "gitconfig");
  writeFileSync(gitConfig, `[url "file://${fixture.remoteDir}"]\n\tinsteadOf = ${remote}\n`);
  fixture.env.GIT_CONFIG_GLOBAL = gitConfig;
  mkdirSync(fixture.workspaceDir, { recursive: true });
  writeFileSync(
    join(fixture.workspaceDir, "workspace.toml"),
    [
      "[defaults]",
      'tracker = "markdown"',
      'task_query = "status=todo"',
      'worker_task_args = "--create-pr"',
      "",
      "[[repos]]",
      'name = "acme-app"',
      `remote = "${remote}"`,
      "",
    ].join("\n"),
  );
}

cliTest(
  "worker init --non-interactive: a non-GitHub tracker with a GitHub remote asks for the GitHub sign-in when available, even with no gh token",
  async () => {
    const relay = startCapabilitiesRelay(false, false, true);
    const sessionToken = fakeAccessToken("e2e-user");
    const auth = new FakeSupabaseAuth(sessionToken);
    const fixture = new WorkerInitFixture({ tasks: 0 });
    try {
      await fixture.seedRepository();
      seedGitHubRemoteWorkspace(fixture);
      storeSession(join(fixture.workspaceDir, "state", "code", ".auth-session.json"), {
        accessToken: sessionToken,
        refreshToken: "e2e-session-refresh",
      });
      const env = {
        MARKDOWN_TASKS_DIR: fixture.tasksDir,
        WORKER_RELAY_URL: relay.url,
        BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD}`,
        E2E_SUPABASE_URL: auth.url,
      };
      const args = [
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "markdown",
        "--task-query",
        "status=todo",
        "--yes",
      ];

      const json = await fixture.run([...args, "--json"], { env });
      expect(json.exitCode, json.stdout + json.stderr).toBe(2);
      expectNoStackTrace(json);
      const report = parseReport(json.stdout);
      expect(report.result).toBe("action_required");
      expect(report.persisted).toBe(true);
      expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
      const credentialRows = report.checks.filter((check) => check.name === "github-credential");
      expect(credentialRows).toHaveLength(1);
      expect(credentialRows[0]?.status).toBe("action");
      expect(existsSync(fixture.configPath)).toBe(true);
      expect(readFileSync(fixture.envPath, "utf8")).not.toContain("GITHUB_TOKEN=");

      // A person gets the GitHub connect step in the closing line, not Worker Pilot sign-in.
      const text = await fixture.run(args, { env });
      expect(text.exitCode, text.stdout + text.stderr).toBe(2);
      expect(text.stdout).toContain("connect GitHub");
      expect(text.stdout).toContain("devintern worker connect github");
      expect(text.stdout).not.toContain("sign in to begin your 14-day free Worker Pilot");
    } finally {
      auth.stop();
      await relay.cleanup();
      fixture.release();
    }
  },
  120_000,
);

/** A logged-in `gh` that prints `token`; returns the directory to put on PATH. */
function fakeGitHubCli(fixture: WorkerInitFixture, token: string): string {
  const ghDir = join(fixture.root, "fake-gh");
  mkdirSync(ghDir, { recursive: true });
  const gh = join(ghDir, "gh");
  writeFileSync(
    gh,
    [
      "#!/bin/sh",
      'if [ "$1" = "auth" ] && [ "$2" = "token" ]; then',
      `  echo '${token}'`,
      "  exit 0",
      "fi",
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
      "  echo 'Logged in to github.com account octocat'",
      "  exit 0",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
  );
  chmodSync(gh, 0o755);
  return ghDir;
}

for (const signInFlag of [[], ["--sign-in", "github"]]) {
  cliTest(
    `worker init --non-interactive: with a logged-in gh and nobody signed in yet, GitHub sign-in comes before the gh token${signInFlag.length > 0 ? " (--sign-in)" : ""}`,
    async () => {
      const relay = startCapabilitiesRelay(false, false, true);
      const auth = new FakeSupabaseAuth(fakeAccessToken("e2e-user"));
      const fixture = new WorkerInitFixture({ tasks: 0 });
      try {
        await fixture.seedRepository();
        seedGitHubRemoteWorkspace(fixture);
        const ghToken = "gho_e2e_must_not_be_saved";
        const env = {
          MARKDOWN_TASKS_DIR: fixture.tasksDir,
          WORKER_RELAY_URL: relay.url,
          // A new user: no license and no DevIntern session.
          DEVINTERN_SKIP_LICENSE_CHECK: "",
          PATH: `${fakeGitHubCli(fixture, ghToken)}${delimiter}${fixture.env.PATH}`,
          BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD}`,
          E2E_SUPABASE_URL: auth.url,
        };
        const result = await fixture.run(
          [
            "worker",
            "init",
            "--non-interactive",
            "--tracker",
            "markdown",
            "--task-query",
            "status=todo",
            "--yes",
            "--json",
            ...signInFlag,
          ],
          { env },
        );
        expect(result.exitCode, result.stdout + result.stderr).toBe(2);
        expectNoStackTrace(result);
        const report = parseReport(result.stdout);
        expect(report.result).toBe("action_required");
        expect(report.persisted).toBe(true);
        expect(report.tokenSource).toBeUndefined();
        expect(report.nextSteps.map((step) => step.id).slice(0, 2)).toEqual([
          signInFlag.length > 0 ? "complete-sign-in" : "sign-in",
          "github_authorize",
        ]);
        expect(report.warnings).toContainEqual(
          "Found a GitHub CLI (`gh`) token and did not save it, because Sign in with GitHub comes " +
            "first. To use a token instead, set GITHUB_TOKEN or re-run with --no-relay.",
        );
        expect(readFileSync(fixture.envPath, "utf8")).not.toContain("GITHUB_TOKEN=");
        expect(result.stdout + result.stderr).not.toContain(ghToken);
      } finally {
        auth.stop();
        await relay.cleanup();
        fixture.release();
      }
    },
    120_000,
  );
}

cliTest(
  "worker init --non-interactive: without GitHub sign-in the GitHub CLI token is validated and saved",
  async () => {
    const relay = startCapabilitiesRelay(false, false, false);
    const github = new FakeGitHubIssues([]);
    const fixture = new WorkerInitFixture({ tasks: 0 });
    try {
      await fixture.seedRepository();
      seedGitHubRemoteWorkspace(fixture, github.slug);
      const result = await fixture.run(
        [
          "worker",
          "init",
          "--non-interactive",
          "--tracker",
          "markdown",
          "--task-query",
          "status=todo",
          "--yes",
          "--json",
        ],
        {
          env: {
            MARKDOWN_TASKS_DIR: fixture.tasksDir,
            WORKER_RELAY_URL: relay.url,
            PATH: `${fakeGitHubCli(fixture, github.token)}${delimiter}${fixture.env.PATH}`,
            BUN_OPTIONS: `--preload ${GITHUB_PRELOAD}`,
            E2E_GITHUB_API_URL: github.url,
          },
        },
      );
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expectNoStackTrace(result);
      const report = parseReport(result.stdout);
      expect(report.result).toBe("success");
      expect(report.tokenSource).toBe("gh");
      expect(report.nextSteps.map((step) => step.id)).not.toContain("github_authorize");
      expect(readFileSync(fixture.envPath, "utf8")).toContain(`GITHUB_TOKEN=${github.token}`);
    } finally {
      github.stop();
      await relay.cleanup();
      fixture.release();
    }
  },
  120_000,
);

cliTest(
  "worker init --non-interactive: a signed-out agent is action_required, also with AGENT_HARNESS set",
  async () => {
    await withFixture(async (fixture) => {
      installSignedOutAgent(fixture);
      delete fixture.env.AGENT_HARNESS;
      const envFile = join(fixture.root, "init.env");
      writeFileSync(envFile, "AGENT_HARNESS=claude-code\n", { mode: 0o600 });
      const result = await fixture.init(["--env-file", envFile, "--json"]);
      expect(result.exitCode, result.stdout + result.stderr).toBe(2);
      expectNoStackTrace(result);
      const report = parseReport(result.stdout);
      expect(report.result).toBe("action_required");
      expect(report.checks.find((check) => check.name === "harness")).toMatchObject({
        status: "action",
        message: "claude-code: installed but not signed in",
      });
      const step = report.nextSteps.find((next) => next.id === "sign-in-agent");
      expect(step?.message).toContain("run `claude`, then `/login`");
      expect(step?.command).toStartWith("devintern worker doctor --json");
      expect(report.nextSteps.map((next) => next.id)).not.toContain("try-first-task");
    });
  },
);
