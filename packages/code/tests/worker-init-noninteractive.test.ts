import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync, spawnSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";

import {
  WORKER_INIT_LOCK_FILE,
  acquireWorkspaceInitLock,
  condenseMessage,
  emptyInitReport,
  initExitCode,
  parseNonInteractiveInitArgs,
  removeStaleLock,
  resultFor,
  runNonInteractiveWorkerInit,
} from "../src/lib/init/worker-init-noninteractive";
import { sampleTaskAddCommand } from "../src/lib/init/worker-init-first-task";
import { renderNonInteractiveReport } from "../src/lib/init/worker-init-noninteractive-text";
import type {
  InitCheck,
  NonInteractiveInitArgs,
  NonInteractiveInitDeps,
  NonInteractiveInitReport,
} from "../src/lib/init/worker-init-noninteractive";
import { runWorkerSignInFollowUp } from "../src/lib/init/worker-sign-in-followup";
import { COMPLETE_SIGN_IN_AFTER_FIX } from "../src/lib/observability/next-steps-text";
import { gitCommitIdentityCheck } from "../src/lib/observability/git-identity-readiness";
import type { WorkerDoctorDeps } from "../src/lib/observability/worker-readiness";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import { workspaceCodeStateDir } from "../src/lib/workspace/paths";
import type { ServiceCommandReport } from "../src/lib/worker/service-command";
import { loadWorkerStartIntent, workerStartIntentPath } from "../src/lib/worker/start-intent";

const JIRA_ENV = {
  JIRA_BASE_URL: "https://acme.atlassian.net",
  JIRA_EMAIL: "bot@acme.test",
  JIRA_API_TOKEN: "ATATT-very-secret-token",
  // The default fixture checkout is a GitHub remote, so it needs a PR credential to be ready.
  GITHUB_TOKEN: "ghp_test-pr-token",
};

function git(cwd: string, command: string): void {
  execSync(`git ${command}`, { cwd, stdio: "ignore" });
}

/** Offline doctor stubs: every probe passes unless overridden. */
function doctorStubs(overrides: WorkerDoctorDeps = {}): WorkerDoctorDeps {
  return {
    dryRunQuery: async () => 3,
    checkRepoAccess: async () => ({ ok: true, detail: "GitHub acme/app readable" }),
    checkEntitlement: async () => ({ valid: true, source: "license-key", message: "ok" }),
    checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "ok" }),
    checkSandbox: async () => ({ id: "sandbox", label: "Agent sandbox", status: "ok" }),
    checkGitIdentity: async () => ({
      id: "git-identity",
      label: "Git commit identity",
      status: "ok",
    }),
    isPortInUse: async () => false,
    workerStatus: () => ({ status: "stopped" }),
    ...overrides,
  };
}

describe("parseNonInteractiveInitArgs", () => {
  test("parses space and = forms", () => {
    const parsed = parseNonInteractiveInitArgs([
      "--non-interactive",
      "--tracker",
      "jira",
      "--task-query=project = X",
      "--repo-from-cwd",
      "--env-file",
      "creds.env",
      "--yes",
      "--json",
    ]);
    expect(parsed).toEqual({
      ok: true,
      args: {
        tracker: "jira",
        taskQuery: "project = X",
        repoFromCwd: true,
        envFile: "creds.env",
        yes: true,
        json: true,
      },
    });
  });

  test("rejects secret flags and points to the env and --env-file", () => {
    for (const flag of ["--jira-token", "--jira-token=abc"]) {
      const parsed = parseNonInteractiveInitArgs(["--non-interactive", flag]);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toContain("Unknown option: --jira-token");
        expect(parsed.error).toContain("--env-file");
        expect(parsed.error).toContain("environment");
        expect(parsed.error).not.toContain("abc");
      }
    }
  });

  test("--start, --no-relay, and --no-service", () => {
    expect(parseNonInteractiveInitArgs(["--start", "--no-relay"])).toMatchObject({
      ok: true,
      args: { start: true, noRelay: true },
    });
    expect(parseNonInteractiveInitArgs(["--no-service"])).toEqual({
      ok: true,
      args: { repoFromCwd: false, json: false, yes: false },
    });
    const both = parseNonInteractiveInitArgs(["--start", "--no-service", "--json"]);
    expect(both).toMatchObject({ ok: false, json: true });
    if (!both.ok) expect(both.error).toContain("--start and --no-service cannot be combined");
  });

  test("requires values for value flags", () => {
    const parsed = parseNonInteractiveInitArgs(["--tracker", "--json"]);
    expect(parsed).toMatchObject({ ok: false, json: true });
  });

  test("--sign-in takes an OAuth provider, email, or an email address", () => {
    expect(parseNonInteractiveInitArgs(["--sign-in", "github"])).toMatchObject({
      ok: true,
      args: { signIn: { method: "github" } },
    });
    expect(parseNonInteractiveInitArgs(["--sign-in=twitter"])).toMatchObject({
      ok: true,
      args: { signIn: { method: "x" } },
    });
    expect(parseNonInteractiveInitArgs(["--sign-in", "me@acme.test"])).toMatchObject({
      ok: true,
      args: { signIn: { method: "email", email: "me@acme.test" } },
    });
    // The email sign-in page asks for the address.
    expect(parseNonInteractiveInitArgs(["--sign-in", "email"])).toMatchObject({
      ok: true,
      args: { signIn: { method: "email" } },
    });
    for (const bad of [["--sign-in"], ["--sign-in", "--json"], ["--sign-in", "facebook"]]) {
      const parsed = parseNonInteractiveInitArgs(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("--sign-in");
    }
  });
});

describe("condenseMessage", () => {
  test("drops HTML error bodies and bounds the length", () => {
    expect(condenseMessage("JIRA API Error: 404 Not Found - <!DOCTYPE html>\n<html>...")).toBe(
      "JIRA API Error: 404 Not Found (HTML error page)",
    );
    expect(condenseMessage("x".repeat(500)).length).toBe(300);
  });
});

describe("runNonInteractiveWorkerInit", () => {
  let root: string;
  let workspaceDir: string;
  let repoDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "worker-init-ni-"));
    workspaceDir = join(root, "workspace");
    repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init -q -b main");
    git(repoDir, "remote add origin git@github.com:acme/app.git");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(
    args: Partial<NonInteractiveInitArgs>,
    deps: Partial<NonInteractiveInitDeps> & { doctorOverrides?: WorkerDoctorDeps } = {},
  ) {
    const { doctorOverrides, ...rest } = deps;
    return runNonInteractiveWorkerInit(
      { repoFromCwd: false, json: false, yes: false, ...args },
      {
        cwd: repoDir,
        workspaceDir,
        processEnv: {},
        probe: async () => {},
        probeTimeoutMs: 2_000,
        githubCliToken: () => null,
        checkServiceManager: async () => ({ available: true }),
        doctor: doctorStubs(doctorOverrides),
        ...rest,
      },
    );
  }

  test("no connect step when the repository is not on GitHub or GitLab", async () => {
    git(repoDir, "remote set-url origin git@git.example.test:acme/app.git");
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(report.result).toBe("success");
    const ids = report.nextSteps.map((step) => step.id);
    expect(ids).toContain("service");
    expect(ids).not.toContain("connect");
  });

  describe("agent reuse", () => {
    const signedInCodex = {
      which: (command: string) => (command === "codex" ? "/bin/codex" : null),
      run: () => ({ status: 0, output: "Logged in using ChatGPT" }),
    };

    test("picks the only installed, signed-in agent when none is configured", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
        { processEnv: { ...JIRA_ENV }, agentReuse: signedInCodex },
      );
      expect(report.error).toBeUndefined();
      expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain("AGENT_HARNESS=codex");
      const picked = report.checks.find((check) => check.name === "agent-selected");
      expect(picked).toMatchObject({ status: "pass" });
      expect(picked?.message).toContain("AGENT_HARNESS=codex");
    });

    test("an explicit AGENT_HARNESS or several ready agents keep today's behaviour", async () => {
      const explicit = await run(
        { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
        { processEnv: { ...JIRA_ENV, AGENT_HARNESS: "claude-code" }, agentReuse: signedInCodex },
      );
      expect(explicit.checks.some((check) => check.name === "agent-selected")).toBe(false);
      expect(readFileSync(join(workspaceDir, ".env"), "utf8")).not.toContain("AGENT_HARNESS=codex");
    });

    test("two ready agents are not guessed between", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
        {
          processEnv: { ...JIRA_ENV, CODEX_API_KEY: "sk-x", CURSOR_API_KEY: "ck-x" },
          agentReuse: {
            which: (command) => (["codex", "cursor-agent"].includes(command) ? command : null),
          },
        },
      );
      expect(report.checks.some((check) => check.name === "agent-selected")).toBe(false);
      expect(readFileSync(join(workspaceDir, ".env"), "utf8")).not.toContain("AGENT_HARNESS");
    });
  });

  test("no service manager: run-foreground replaces the service step", async () => {
    const report = await run(
      { tracker: "jira", yes: true, repoFromCwd: true, json: true },
      {
        processEnv: { ...JIRA_ENV },
        checkServiceManager: async () => ({
          available: false,
          reason: "no systemd user session is running (boom)",
        }),
      },
    );
    const ids = report.nextSteps.map((step) => step.id);
    expect(ids).not.toContain("service");
    const step = report.nextSteps.find((s) => s.id === "run-foreground");
    expect(step?.command).toBe("devintern worker");
    expect(step?.message).toContain("no systemd user session is running (boom)");
  });

  test("tasks already matching the query leave out try-first-task", async () => {
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(report.result).toBe("success");
    expect(report.nextSteps.map((step) => step.id)).toEqual(["service", "connect"]);
  });

  test("happy path: writes tracker, task_query, and repo, and every check passes", async () => {
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP AND labels = ai", repoFromCwd: true },
      { processEnv: { ...JIRA_ENV }, doctorOverrides: { dryRunQuery: async () => 0 } },
    );
    expect(report.error).toBeUndefined();
    expect(report.result).toBe("success");
    const config = loadWorkspaceConfig(join(workspaceDir, "workspace.toml"));
    expect(config.defaults.tracker).toBe("jira");
    expect(config.defaults.taskQuery).toBe("project = APP AND labels = ai");
    expect(config.repos.map((repo) => repo.remote)).toEqual(["git@github.com:acme/app.git"]);
    expect(report.repo).toEqual({
      name: "app",
      remote: "git@github.com:acme/app.git",
      added: true,
      branch: "main",
    });
    // No origin/HEAD: the checkout branch is not assumed to be the remote
    // default, so the worker resolves it from the clone at run time.
    expect(config.repos[0]?.defaultBranch).toBeUndefined();
    expect(report.filesWritten).toEqual([
      join(workspaceDir, ".env"),
      join(workspaceDir, "workspace.toml"),
    ]);
    const byName = Object.fromEntries(report.checks.map((check) => [check.name, check.status]));
    expect(byName).toMatchObject({
      "tracker-auth": "pass",
      query: "warn",
      repo: "pass",
      entitlement: "pass",
    });
    // Credentials from the environment are saved for the service.
    const env = readFileSync(join(workspaceDir, ".env"), "utf8");
    expect(env).toContain("JIRA_API_TOKEN=ATATT-very-secret-token");
    expect(statSync(join(workspaceDir, ".env")).mode & 0o777).toBe(0o600);
    if (process.platform !== "win32") {
      expect(statSync(join(workspaceDir, "workspace.toml")).mode & 0o777).toBe(0o600);
    }
    // The background service comes first; nothing blocks an agent waiting for a browser.
    expect(report.nextSteps.map((step) => step.id)).toEqual([
      "service",
      "connect",
      "try-first-task",
    ]);
    // Optional and runnable; nothing is created in flags mode.
    const firstTask = report.nextSteps.find((step) => step.id === "try-first-task")!;
    expect(firstTask.message).toStartWith("Optional:");
    expect(firstTask.command).toContain("devintern worker add --repo app --title ");
    expect(report.nextSteps.map((step) => step.command)).toEqual([
      `DEVINTERN_WORKSPACE_DIR=${workspaceDir} devintern worker service install --json`,
      `devintern worker connect github --no-wait --json --workspace ${join(workspaceDir, "workspace.toml")}`,
      sampleTaskAddCommand(workspaceDir, "app"),
    ]);
    expect(report.changed).toBe(true);
    expect(report.persisted).toBe(true);
    // Nothing secret in the report.
    expect(JSON.stringify(report)).not.toContain(JIRA_ENV.JIRA_API_TOKEN);
    expect(existsSync(join(workspaceDir, WORKER_INIT_LOCK_FILE))).toBe(false);
  });

  test("a rejecting entitlement check is not an unhandled rejection while later probes run", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
        {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: {
            checkEntitlement: () =>
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error("entitlement boom")), 10),
              ),
            dryRunQuery: () => new Promise((resolve) => setTimeout(() => resolve(3), 100)),
          },
        },
      );
      expect(report.result).toBe("failure");
      expect(report.checks.find((check) => check.name === "entitlement")?.status).toBe("fail");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a host without a git identity gets a Git commit identity warning, not a failure", async () => {
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, json: true },
      {
        processEnv: {
          ...JIRA_ENV,
          PATH: process.env.PATH,
          HOME: join(root, "home"),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          // A key answers the sign-in check, so it does not run the real agent CLI from PATH.
          ANTHROPIC_API_KEY: "test-key",
        },
        doctorOverrides: { checkGitIdentity: gitCommitIdentityCheck },
      },
    );
    expect(report.result).toBe("success");
    const identity = report.checks.find((check) => check.name === "git-identity");
    expect(identity).toMatchObject({ label: "Git commit identity", status: "warn" });
    expect(identity?.message).toContain("DevIntern <devintern@users.noreply.github.com>");
    expect(identity?.hint).toContain("git_author_name");
  });

  test("0 matching tasks is a warning, not a failure", async () => {
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      { processEnv: { ...JIRA_ENV }, doctorOverrides: { dryRunQuery: async () => 0 } },
    );
    expect(report.result).toBe("success");
    expect(report.checks.find((check) => check.name === "query")).toMatchObject({
      status: "warn",
      message: "jira ([defaults]): 0 tasks match",
    });
  });

  test("a failed harness check offers install-agent and withholds start and service", async () => {
    const failedHarness = async () => ({
      id: "harness",
      label: "Agent harness",
      status: "fail" as const,
      detail: "no harness CLI found",
      hint: "Install the agent CLI",
    });
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      {
        processEnv: { ...JIRA_ENV, AGENT_HARNESS: "codex" },
        doctorOverrides: { checkHarness: failedHarness },
      },
    );
    expect(report.result).toBe("failure");
    const ids = report.nextSteps.map((step) => step.id);
    expect(ids).toContain("install-agent");
    expect(ids).not.toContain("start");
    expect(ids).not.toContain("service");
    expect(report.nextSteps.find((step) => step.id === "install-agent")?.command).toBe(
      "npm install -g @openai/codex",
    );

    const unknown = await run(
      { tracker: "jira", taskQuery: "project = APP", yes: true },
      {
        processEnv: { ...JIRA_ENV, AGENT_HARNESS: "goose" },
        doctorOverrides: { checkHarness: failedHarness },
      },
    );
    expect(unknown.nextSteps.find((step) => step.id === "install-agent")?.command).toBe(
      "https://devintern.com/docs/code/agent-harness",
    );
  });

  test("the credential probe and doctor's credentials row have distinct labels", async () => {
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      { processEnv: { ...JIRA_ENV } },
    );
    const labels = report.checks.map((check) => check.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  test("names every missing input and writes nothing", async () => {
    const report = await run({});
    expect(report.result).toBe("failure");
    expect(report.error).toStartWith("missing: --tracker, --task-query.");
    expect(existsSync(workspaceDir)).toBe(false);

    // Jira has a default query (open tickets labeled devintern): only credentials are missing.
    const jira = await run({ tracker: "jira" }, { processEnv: { JIRA_BASE_URL: "https://x" } });
    expect(jira.error).toStartWith("missing: JIRA_EMAIL, JIRA_API_TOKEN.");
    expect(existsSync(workspaceDir)).toBe(false);

    // Asana's query language has no label filter, so --task-query stays required.
    const asana = await run({ tracker: "asana" }, { processEnv: {} });
    expect(asana.code).toBe("missing_input");
    expect(asana.missing).toEqual(["--task-query", "ASANA_API_TOKEN"]);
  });

  test("a missing MARKDOWN_TASKS_DIR is named as the task folder with an absolute-path example", async () => {
    const markdown = await run({ tracker: "markdown" });
    expect(markdown.error).toBe(
      "missing: MARKDOWN_TASKS_DIR. Pass the flags, and set credentials in the " +
        "environment or in a file passed with --env-file <path> (mode 0600). MARKDOWN_TASKS_DIR " +
        "is the folder that holds the Markdown task files; set it to an absolute path, for " +
        "example MARKDOWN_TASKS_DIR=$PWD/tasks.",
    );
    expect(existsSync(workspaceDir)).toBe(false);

    // Other trackers keep their wording. `noRelay`: with Jira sign-in available
    // the token variables are not required, and this must not ask the hosted relay.
    const jira = await run({ tracker: "jira", taskQuery: "project = X", noRelay: true });
    expect(jira.error).toBe(
      "missing: JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN. Pass the flags, and set credentials " +
        "in the environment or in a file passed with --env-file <path> (mode 0600).",
    );
  });

  test("--repo-from-cwd defaults the markdown folder to ./tasks in the checkout and creates it", async () => {
    const report = await run(
      { tracker: "markdown", taskQuery: "*", repoFromCwd: true },
      { processEnv: {}, doctorOverrides: { dryRunQuery: async () => 1 } },
    );
    const absolute = join(repoDir, "tasks");
    expect(report.error).toBeUndefined();
    expect(statSync(absolute).isDirectory()).toBe(true);
    expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain(
      `MARKDOWN_TASKS_DIR=${absolute}`,
    );
    expect(report.warnings).toContain(
      `Created the markdown tasks folder ${absolute} (MARKDOWN_TASKS_DIR); add your task files there.`,
    );
  });

  test("without a checkout a missing folder stays missing_input, echoes the query, and offers a retry", async () => {
    const report = await run({ tracker: "markdown", taskQuery: "status=todo" }, { processEnv: {} });
    expect(report.code).toBe("missing_input");
    expect(report.missing).toEqual(["MARKDOWN_TASKS_DIR"]);
    expect(report.taskQuery).toBe("status=todo");
    expect(report.nextSteps).toHaveLength(1);
    expect(report.nextSteps[0]).toMatchObject({ id: "retry" });
    expect(report.nextSteps[0]?.command).toContain("MARKDOWN_TASKS_DIR=$PWD/tasks ");
    expect(report.nextSteps[0]?.command).toContain("--task-query 'status=todo'");
  });

  test("a relative MARKDOWN_TASKS_DIR is saved as an absolute path with a note", async () => {
    const logs: string[] = [];
    let queriedDir: string | undefined;
    const report = await run(
      { tracker: "markdown", taskQuery: "*" },
      {
        processEnv: { MARKDOWN_TASKS_DIR: "./tasks" },
        log: (line) => logs.push(line),
        doctorOverrides: {
          dryRunQuery: async (_tracker, env) => {
            queriedDir = env.MARKDOWN_TASKS_DIR;
            return 1;
          },
        },
      },
    );
    const absolute = join(repoDir, "tasks");
    expect(report.error).toBeUndefined();
    expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain(
      `MARKDOWN_TASKS_DIR=${absolute}`,
    );
    expect(queriedDir).toBe(absolute);
    expect(logs).toContain(`ℹ️  MARKDOWN_TASKS_DIR=./tasks saved as the absolute path ${absolute}`);
    // The missing folder is created, and the report says so.
    expect(statSync(absolute).isDirectory()).toBe(true);
    expect(report.warnings).toContain(
      `Created the markdown tasks folder ${absolute} (MARKDOWN_TASKS_DIR); add your task files there.`,
    );
  });

  /** A markdown dry run that fails like the real client when the folder is missing. */
  const markdownDryRun = async (_tracker: string, env: Record<string, string | undefined>) => {
    const dir = env.MARKDOWN_TASKS_DIR ?? "";
    if (!existsSync(dir)) throw new Error(`Markdown tasks directory not found: ${dir}`);
    return 0;
  };

  test("a missing MARKDOWN_TASKS_DIR is created before the checks, and a re-run is unchanged", async () => {
    const tasksDir = join(root, "nested", "tasks");
    const envFile = join(root, "creds.env");
    writeFileSync(envFile, `MARKDOWN_TASKS_DIR=${tasksDir}\n`, { mode: 0o600 });
    const args = { tracker: "markdown", taskQuery: "status=todo", envFile };
    const deps = { doctorOverrides: { dryRunQuery: markdownDryRun } };

    const first = await run(args, deps);
    expect(first.result).not.toBe("failure");
    expect(first.checks.find((check) => check.name === "query")?.status).toBe("warn");
    expect(statSync(tasksDir).isDirectory()).toBe(true);
    expect(
      first.warnings.some((w) => w.startsWith(`Created the markdown tasks folder ${tasksDir}`)),
    ).toBe(true);

    const second = await run(args, deps);
    expect(second.result).toBe("unchanged");
    expect(second.warnings.some((w) => w.startsWith("Created the markdown tasks folder"))).toBe(
      false,
    );
  });

  test("a failed run removes the tasks folder it created", async () => {
    const tasksDir = join(root, "nested", "tasks");
    const report = await run(
      { tracker: "markdown", taskQuery: "status=todo" },
      {
        processEnv: { MARKDOWN_TASKS_DIR: tasksDir },
        doctorOverrides: {
          dryRunQuery: async () => {
            throw new Error("Invalid markdown query: unknown field 'bogus'");
          },
        },
      },
    );
    expect(report.result).toBe("failure");
    expect(existsSync(tasksDir)).toBe(false);
    // Parents it created go too; the ones that were there stay.
    expect(existsSync(join(root, "nested"))).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(report.warnings.some((w) => w.startsWith("Created the markdown tasks folder"))).toBe(
      false,
    );
  });

  test("a failed run keeps a tasks folder that already existed", async () => {
    const tasksDir = join(root, "tasks");
    mkdirSync(tasksDir);
    const report = await run(
      { tracker: "markdown", taskQuery: "status=todo" },
      {
        processEnv: { MARKDOWN_TASKS_DIR: tasksDir },
        doctorOverrides: {
          dryRunQuery: async () => {
            throw new Error("Invalid markdown query");
          },
        },
      },
    );
    expect(report.result).toBe("failure");
    expect(existsSync(tasksDir)).toBe(true);
  });

  test("a relative MARKDOWN_TASKS_DIR from --env-file is saved as an absolute path", async () => {
    const envFile = join(root, "creds.env");
    writeFileSync(envFile, "MARKDOWN_TASKS_DIR=todo\n", { mode: 0o600 });
    const report = await run({ tracker: "markdown", taskQuery: "*", envFile });
    expect(report.error).toBeUndefined();
    const env = readFileSync(join(workspaceDir, ".env"), "utf8");
    expect(env).toContain(`MARKDOWN_TASKS_DIR=${join(repoDir, "todo")}`);
    expect(env).not.toContain("MARKDOWN_TASKS_DIR=todo");
  });

  test("an absolute MARKDOWN_TASKS_DIR is saved unchanged without a note", async () => {
    const logs: string[] = [];
    const absolute = join(root, "tasks");
    await run(
      { tracker: "markdown", taskQuery: "*" },
      { processEnv: { MARKDOWN_TASKS_DIR: absolute }, log: (line) => logs.push(line) },
    );
    expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain(
      `MARKDOWN_TASKS_DIR=${absolute}`,
    );
    expect(logs.some((line) => line.includes("absolute path"))).toBe(false);
  });

  test("lists supported trackers for an unsupported value", async () => {
    const report = await run({ tracker: "notion", taskQuery: "x" });
    expect(report.error).toContain('Unsupported --tracker "notion"');
    expect(report.error).toContain("jira, linear");
  });

  test("a rejected credential fails by name with the status and env names, and is redacted", async () => {
    let queried = false;
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      {
        processEnv: { ...JIRA_ENV },
        probe: async (_tracker, env) => {
          throw new Error(
            `JIRA API Error: 401 Unauthorized - token ${env.JIRA_API_TOKEN} rejected`,
          );
        },
        doctorOverrides: {
          dryRunQuery: async () => {
            queried = true;
            return 1;
          },
        },
      },
    );
    expect(report.result).toBe("failure");
    const auth = report.checks.find((check) => check.name === "tracker-auth");
    expect(auth?.status).toBe("fail");
    expect(auth?.message).toContain("HTTP 401");
    expect(auth?.hint).toContain("JIRA_API_TOKEN");
    expect(report.checks.find((check) => check.name === "query")?.status).toBe("skipped");
    expect(queried).toBe(false);
    const rendered = JSON.stringify(report) + renderNonInteractiveReport(report).join("\n");
    expect(rendered).not.toContain(JIRA_ENV.JIRA_API_TOKEN);
  });

  test.each([
    [
      "an invalid GitHub token",
      'GitHub API error (401) checking acme/app: {"message":"Bad credentials"}',
      "the token is invalid, expired, or revoked",
      "https://github.com/settings/personal-access-tokens/new",
    ],
    [
      "a GitHub token without the repository",
      "GitHub token cannot access acme/app (HTTP 404): check GITHUB_REPO and that the token is granted this repository",
      "GITHUB_TOKEN has no access to acme/app",
      "add it under Repository access",
    ],
  ])("%s gets the wizard's wording in the row and fix-credentials", async (_, error, text, fix) => {
    const report = await run(
      { tracker: "github", taskQuery: "label:devintern" },
      {
        processEnv: { GITHUB_TOKEN: "ghp_bad", GITHUB_REPO: "acme/app" },
        probe: async () => {
          throw new Error(error);
        },
      },
    );
    expect(report.result).toBe("failure");
    const auth = report.checks.find((check) => check.name === "tracker-auth");
    expect(auth?.status).toBe("fail");
    expect(auth?.message).toContain(text);
    expect(auth?.hint).toContain(fix);
    const step = report.nextSteps.find((next) => next.id === "fix-credentials");
    expect(step?.message).toContain(text);
    expect(step?.message).toContain(fix);
  });

  test("an invalid query fails with the tracker's message", async () => {
    const report = await run(
      { tracker: "jira", taskQuery: "project = = APP" },
      {
        processEnv: { ...JIRA_ENV },
        doctorOverrides: {
          dryRunQuery: async () => {
            throw new Error("Error in the JQL Query: Expecting a field name");
          },
        },
      },
    );
    expect(report.result).toBe("failure");
    expect(report.checks.find((check) => check.name === "query")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("Expecting a field name"),
    });
  });

  test("a hung tracker times out and the independent checks still run", async () => {
    const started = Date.now();
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
      {
        processEnv: { ...JIRA_ENV },
        probeTimeoutMs: 50,
        probe: () => new Promise(() => {}),
      },
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(report.result).toBe("failure");
    expect(report.checks.find((check) => check.name === "tracker-auth")?.message).toContain(
      "timed out",
    );
    expect(report.checks.find((check) => check.name === "repo")?.status).toBe("pass");
  });

  describe("sign-in and the result / exit code matrix", () => {
    const notSignedIn = async () => ({
      valid: false,
      source: "none",
      message: "No automation license or Worker Pilot was found.",
      signInRequired: true,
    });
    const pilotUsedUp = async () => ({
      valid: false,
      source: "none",
      message: "Your account has no matching license.",
    });
    const fakeStart = (calls: unknown[]) => async (dir: string, login: unknown) => {
      calls.push({ dir, login });
      return {
        method: "github" as const,
        url: "https://example.supabase.co/auth/v1/authorize?provider=github",
        redirectTo: "http://127.0.0.1:17865/auth/callback",
        confirmationCode: "BCDF-GHJK",
        expiresAt: "2026-11-26T12:30:00.000Z",
      };
    };

    test("only sign-in missing: action_required (exit 2), config saved, concrete sign-in step", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP" },
        { processEnv: { ...JIRA_ENV }, doctorOverrides: { checkEntitlement: notSignedIn } },
      );
      expect(report.result).toBe("action_required");
      expect(initExitCode(report.result)).toBe(2);
      expect(report.filesWritten).toContain(join(workspaceDir, "workspace.toml"));
      const entitlement = report.checks.find((check) => check.name === "entitlement");
      expect(entitlement).toMatchObject({
        status: "action",
        message: "Not started: sign in to begin your 14-day free Worker Pilot, no card required",
      });
      // Not an asymmetric matcher: bun's toMatchObject writes it back into the report.
      expect(entitlement?.hint).toContain("devintern worker login");
      expect(report.checks.some((check) => check.status === "fail")).toBe(false);
      const signIn = report.nextSteps[0];
      expect(signIn.id).toBe("sign-in");
      // A concrete command with a method, for this (non-default) workspace.
      expect(signIn.command).toBe(
        `devintern worker login --workspace ${join(workspaceDir, "workspace.toml")} github --no-wait --json`,
      );
      expect(signIn.message).toContain("14-day free Worker Pilot, no card required");
      expect(report.signIn).toBeUndefined();
      const text = renderNonInteractiveReport(report).join("\n");
      expect(text).toContain("👉 entitlement: Not started");
      expect(text).toContain(
        "👉 Configuration saved. One step left: sign in to begin your 14-day free Worker Pilot, no card required",
      );
      expect(text).not.toContain("re-run with --yes");
      expect(text).not.toContain("❌");
      // A person in a terminal gets the interactive sign-in, never the agent flags.
      expect(text).not.toContain("--no-wait");
      expect(text).not.toContain("--json");
      expect(text).toContain(
        `devintern worker login --workspace ${join(workspaceDir, "workspace.toml")}\n`,
      );
      expect(text).toContain("opens your browser");
    });

    test("sign-in missing plus a warning is still action_required", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP" },
        {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: { checkEntitlement: notSignedIn, dryRunQuery: async () => 0 },
        },
      );
      expect(report.checks.some((check) => check.status === "warn")).toBe(true);
      expect(report.result).toBe("action_required");
    });

    test("sign-in missing plus a real failure is a failure (exit 1)", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP" },
        {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: {
            checkEntitlement: notSignedIn,
            checkHarness: async () => ({
              id: "harness",
              label: "Agent harness",
              status: "fail",
              detail: "claude not found",
            }),
          },
        },
      );
      expect(report.result).toBe("failure");
      expect(initExitCode(report.result)).toBe(1);
      expect(report.nextSteps[0].id).toBe("sign-in");
    });

    test("signed in without an entitlement (Pilot used up) is a failure, not an action", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP" },
        { processEnv: { ...JIRA_ENV }, doctorOverrides: { checkEntitlement: pilotUsedUp } },
      );
      expect(report.result).toBe("failure");
      expect(report.checks.find((check) => check.name === "entitlement")?.status).toBe("fail");
    });

    test("a paid LICENSE_KEY passes as before (exit 0)", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP" },
        { processEnv: { ...JIRA_ENV } },
      );
      expect(report.result).toBe("success");
      expect(initExitCode(report.result)).toBe(0);
      expect(report.nextSteps.some((step) => step.id === "sign-in")).toBe(false);
    });

    test("an active Worker Pilot shows its end date", async () => {
      const endsAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP" },
        {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: {
            checkEntitlement: async () => ({
              valid: true,
              source: "trial",
              message: "Free Worker Pilot active.",
              trialEndsAt: endsAt,
            }),
          },
        },
      );
      expect(report.result).toBe("success");
      expect(report.checks.find((check) => check.name === "entitlement")?.message).toBe(
        `Worker Pilot, active until ${endsAt.slice(0, 10)} (10 days left)`,
      );
    });

    test("--sign-in starts the sign-in and puts it, with its confirmation code, in the report", async () => {
      const calls: unknown[] = [];
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP", signIn: { method: "github" } },
        {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: { checkEntitlement: notSignedIn },
          startSignIn: fakeStart(calls),
        },
      );
      expect(calls).toEqual([{ dir: workspaceDir, login: { method: "github" } }]);
      const complete = `devintern worker login --workspace ${join(workspaceDir, "workspace.toml")} --complete`;
      expect(report.signIn).toEqual({
        url: "https://example.supabase.co/auth/v1/authorize?provider=github",
        confirmationCode: "BCDF-GHJK",
        method: "github",
        expiresAt: "2026-11-26T12:30:00.000Z",
        complete,
      });
      expect(Object.keys(JSON.parse(JSON.stringify(report)).signIn).sort()).toEqual(
        ["complete", "confirmationCode", "expiresAt", "method", "url"].sort(),
      );
      expect(report.result).toBe("action_required");
      expect(report.nextSteps[0].message).toContain("if the page asks for a code, it is BCDF-GHJK");
      expect(report.nextSteps[0]).toMatchObject({
        id: "complete-sign-in",
        command: complete,
        url: "https://example.supabase.co/auth/v1/authorize?provider=github",
      });
      const text = renderNonInteractiveReport(report).join("\n");
      expect(text).toContain(
        "🔑 Sign in to begin your 14-day free Worker Pilot, no card required:",
      );
      expect(text).toContain("https://example.supabase.co/auth/v1/authorize?provider=github");
      expect(text).toContain(complete);
      expect(text).toContain("BCDF-GHJK");
      expect(text).toContain(
        "open the address above and sign in (if the page asks for a code, enter BCDF-GHJK), then run",
      );
    });

    describe("--start and --no-relay", () => {
      const serviceReport = (result: string): ServiceCommandReport => ({
        schema: "devintern.worker-service",
        version: 1,
        action: "install",
        result,
        workspaceDir,
        warnings: [],
        nextSteps:
          result === "starting"
            ? [
                {
                  id: "check-start",
                  message: "Check",
                  command: "devintern worker service status --json",
                },
              ]
            : [],
        ...(result === "error" ? { error: "systemctl failed", code: "install_failed" } : {}),
      });

      test("checks pass: installs and starts the service and drops the service step", async () => {
        const installs: string[] = [];
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", start: true },
          {
            processEnv: { ...JIRA_ENV },
            installService: async (dir) => {
              installs.push(dir);
              return serviceReport("running");
            },
          },
        );
        expect(installs).toEqual([workspaceDir]);
        expect(report.result).toBe("success");
        expect(report.start).toEqual({ result: "installed" });
        expect(report.service?.result).toBe("running");
        expect(report.nextSteps.some((step) => step.id === "service")).toBe(false);
        expect(existsSync(workerStartIntentPath(workspaceDir))).toBe(false);
        expect(renderNonInteractiveReport(report).join("\n")).toContain(
          "The worker is running as a background service.",
        );
      });

      test("a still-starting worker keeps the service's own check step", async () => {
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", start: true },
          { processEnv: { ...JIRA_ENV }, installService: async () => serviceReport("starting") },
        );
        expect(report.start).toEqual({ result: "installed" });
        expect(report.nextSteps.map((step) => step.id)).toContain("check-start");
      });

      test("a failed install is a failed service check (exit 1)", async () => {
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", start: true },
          { processEnv: { ...JIRA_ENV }, installService: async () => serviceReport("error") },
        );
        expect(report.start).toEqual({ result: "failed" });
        expect(report.result).toBe("failure");
        expect(report.code).toBe("service_start_failed");
        expect(report.checks.find((check) => check.name === "service")?.message).toContain(
          "systemctl failed",
        );
        const fix = report.nextSteps.find((step) => step.id === "fix-service");
        expect(fix?.command).toContain("devintern worker service install --json");
      });

      test("a failed check installs nothing", async () => {
        let installs = 0;
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", start: true },
          {
            processEnv: { ...JIRA_ENV },
            doctorOverrides: { dryRunQuery: async () => Promise.reject(new Error("bad JQL")) },
            installService: async () => {
              installs += 1;
              return serviceReport("running");
            },
          },
        );
        expect(installs).toBe(0);
        expect(report.start).toEqual({ result: "not_ready" });
        expect(existsSync(workerStartIntentPath(workspaceDir))).toBe(false);
      });

      test("the re-run commands of a failed --start --no-relay run keep both flags", async () => {
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", start: true, noRelay: true },
          {
            processEnv: { ...JIRA_ENV },
            doctorOverrides: { dryRunQuery: async () => Promise.reject(new Error("bad JQL")) },
            installService: async () => serviceReport("running"),
          },
        );
        // `add-repo` registers another checkout; it is not a re-run of this command.
        const rerunSteps = report.nextSteps.filter(
          (step) =>
            step.id !== "add-repo" &&
            step.command?.includes("devintern worker init --non-interactive"),
        );
        expect(rerunSteps.map((step) => step.id)).toContain("fix-query");
        expect(rerunSteps.length).toBeGreaterThan(0);
        for (const step of rerunSteps) {
          expect(step.command).toContain(" --start");
          expect(step.command).toContain(" --no-relay");
        }
      });

      test("only sign-in left: the intent is recorded for worker login, no service or connect step", async () => {
        let installs = 0;
        const report = await run(
          {
            tracker: "jira",
            taskQuery: "project = APP",
            repoFromCwd: true,
            signIn: { method: "github" },
            start: true,
          },
          {
            processEnv: { ...JIRA_ENV },
            doctorOverrides: { checkEntitlement: notSignedIn },
            startSignIn: fakeStart([]),
            installService: async () => {
              installs += 1;
              return serviceReport("running");
            },
          },
        );
        expect(installs).toBe(0);
        expect(report.result).toBe("action_required");
        expect(report.start).toEqual({ result: "after_sign_in" });
        expect(loadWorkerStartIntent(workspaceDir)).toMatchObject({ relay: true });
        // The headless happy path: one step, the sign-in completion.
        expect(report.nextSteps.map((step) => step.id)).toEqual(["complete-sign-in"]);
        expect(report.nextSteps[0].message).toContain(
          "It also pairs the relay and installs and starts the worker service",
        );
        const text = renderNonInteractiveReport(report).join("\n");
        expect(text).toContain("that also installs and starts the worker service");
        // The person-facing message keeps the relay and service note.
        expect(text).toContain(
          "It waits until the sign-in is done. It also pairs the relay and installs and starts the worker service",
        );
      });

      test("--start without --sign-in still defers the service and omits the redundant connect step", async () => {
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, start: true },
          {
            processEnv: { ...JIRA_ENV },
            doctorOverrides: { checkEntitlement: notSignedIn },
          },
        );
        expect(report.result).toBe("action_required");
        expect(report.start).toEqual({ result: "after_sign_in" });
        expect(loadWorkerStartIntent(workspaceDir)).toMatchObject({ relay: true });
        // Signing in with the reported command pairs the relay and starts the
        // service, so neither is a separate next step.
        expect(report.nextSteps.map((step) => step.id)).toEqual(["sign-in"]);
      });

      test("a later run without --start, or one that is not ready, forgets the recorded start", async () => {
        const signInLeft = {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: { checkEntitlement: notSignedIn },
        };
        const first = await run(
          { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, start: true },
          signInLeft,
        );
        expect(first.start).toEqual({ result: "after_sign_in" });
        expect(loadWorkerStartIntent(workspaceDir)).not.toBeNull();
        const withoutStart = await run(
          { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true },
          signInLeft,
        );
        expect(withoutStart.start).toBeUndefined();
        expect(existsSync(workerStartIntentPath(workspaceDir))).toBe(false);

        await run(
          { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, start: true },
          signInLeft,
        );
        expect(loadWorkerStartIntent(workspaceDir)).not.toBeNull();
        const notReady = await run(
          { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, start: true },
          {
            ...signInLeft,
            doctorOverrides: {
              checkEntitlement: notSignedIn,
              dryRunQuery: async () => Promise.reject(new Error("bad JQL")),
            },
          },
        );
        expect(notReady.start).toEqual({ result: "not_ready" });
        expect(existsSync(workerStartIntentPath(workspaceDir))).toBe(false);
      });

      test("--no-relay drops the connect step and tells worker login to skip pairing", async () => {
        const report = await run(
          {
            tracker: "jira",
            taskQuery: "project = APP",
            signIn: { method: "github" },
            start: true,
            noRelay: true,
          },
          {
            processEnv: { ...JIRA_ENV },
            doctorOverrides: { checkEntitlement: notSignedIn },
            startSignIn: fakeStart([]),
          },
        );
        expect(report.signIn?.complete).toEndWith("--complete --no-relay");
        expect(loadWorkerStartIntent(workspaceDir)).toMatchObject({ relay: false });
        expect(report.nextSteps[0].message).not.toContain("pairs the relay");

        const entitled = await run(
          { tracker: "jira", taskQuery: "project = APP", noRelay: true },
          { processEnv: { ...JIRA_ENV } },
        );
        expect(entitled.nextSteps.some((step) => step.id === "connect")).toBe(false);
        expect(entitled.nextSteps.some((step) => step.id === "service")).toBe(true);
      });

      test("--no-relay without --start carries the choice into the sign-in step and the completion", async () => {
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, noRelay: true },
          {
            processEnv: { ...JIRA_ENV },
            doctorOverrides: { checkEntitlement: notSignedIn },
          },
        );
        expect(report.start).toBeUndefined();
        const signIn = report.nextSteps.find((step) => step.id === "sign-in");
        expect(signIn?.command).toEndWith("github --no-wait --json --no-relay");
        expect(loadWorkerStartIntent(workspaceDir)).toMatchObject({ relay: false, start: false });

        // What runs after the generated `--complete` must not pair the relay.
        const connects: string[][] = [];
        const followUp = await runWorkerSignInFollowUp(
          {
            workspaceDir,
            configPath: join(workspaceDir, "workspace.toml"),
            json: true,
            noRelay: false,
            signedIn: true,
          },
          {
            connect: async (args) => {
              connects.push(args);
              return 0;
            },
            installService: async () => {
              throw new Error("a relay-only intent must not install the service");
            },
          },
        );
        expect(connects).toEqual([]);
        expect(followUp.relay).toMatchObject({ result: "skipped", code: "no_relay" });
        expect(followUp.service).toBeUndefined();
      });

      test("a passing --no-relay run leaves no intent, so a later login still pairs", async () => {
        const report = await run(
          { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, noRelay: true },
          { processEnv: { ...JIRA_ENV } },
        );
        expect(report.result).toBe("success");
        expect(report.nextSteps.some((step) => step.id === "sign-in")).toBe(false);
        expect(existsSync(workerStartIntentPath(workspaceDir))).toBe(false);

        const connects: string[][] = [];
        const followUp = await runWorkerSignInFollowUp(
          {
            workspaceDir,
            configPath: join(workspaceDir, "workspace.toml"),
            json: true,
            noRelay: false,
            signedIn: true,
          },
          {
            connect: async (args) => {
              connects.push(args);
              return 0;
            },
          },
        );
        expect(connects).toEqual([["--no-wait", "--json"]]);
        // Pairing ran; the stub reported nothing, so it is not a --no-relay skip.
        expect((followUp.relay as { result: string }).result).not.toBe("skipped");
      });

      test("a pending sign-in without --start pairs the relay itself: no connect step", async () => {
        const report = await run(
          {
            tracker: "jira",
            taskQuery: "project = APP",
            signIn: { method: "github" },
            repoFromCwd: true,
          },
          {
            processEnv: { ...JIRA_ENV },
            doctorOverrides: { checkEntitlement: notSignedIn },
            startSignIn: fakeStart([]),
          },
        );
        expect(report.start).toBeUndefined();
        expect(report.nextSteps.map((step) => step.id)).toEqual(["complete-sign-in", "service"]);
        expect(report.nextSteps[0].message).toContain("It also pairs the relay");
      });
    });

    test("--sign-in does nothing when the workspace is already entitled", async () => {
      const calls: unknown[] = [];
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP", signIn: { method: "github" } },
        { processEnv: { ...JIRA_ENV }, startSignIn: fakeStart(calls) },
      );
      expect(calls).toEqual([]);
      expect(report.signIn).toBeUndefined();
      expect(report.result).toBe("success");
    });

    test("--sign-in that cannot start is a failed check", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP", signIn: { method: "github" } },
        {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: { checkEntitlement: notSignedIn },
          startSignIn: async () => {
            throw new Error("network down");
          },
        },
      );
      expect(report.signIn).toBeUndefined();
      expect(report.checks.find((check) => check.name === "sign-in")).toMatchObject({
        status: "fail",
        message: "Could not start the sign-in: network down",
      });
      expect(report.result).toBe("failure");
    });

    test("a failed run lists the fix before complete-sign-in, and keeps the signIn object", async () => {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP", signIn: { method: "github" } },
        {
          processEnv: { ...JIRA_ENV },
          doctorOverrides: {
            checkEntitlement: notSignedIn,
            dryRunQuery: async () => Promise.reject(new Error("bad JQL")),
          },
          startSignIn: fakeStart([]),
        },
      );
      expect(report.result).toBe("failure");
      expect(report.signIn).toBeDefined();
      const ids = report.nextSteps.map((step) => step.id);
      expect(ids.at(-1)).toBe("complete-sign-in");
      expect(ids[0]).not.toBe("complete-sign-in");
      expect(report.nextSteps.at(-1)?.message).toStartWith(COMPLETE_SIGN_IN_AFTER_FIX);
      const text = renderNonInteractiveReport(report).join("\n");
      expect(text).toContain(COMPLETE_SIGN_IN_AFTER_FIX);
    });

    test("resultFor and initExitCode", () => {
      const check = (status: "pass" | "warn" | "action" | "fail" | "skipped") => ({
        name: status,
        label: status,
        status,
        message: "",
      });
      expect(resultFor([check("pass"), check("skipped")])).toBe("success");
      expect(resultFor([check("pass"), check("warn")])).toBe("success");
      expect(resultFor([check("warn"), check("action")])).toBe("action_required");
      expect(resultFor([check("action"), check("fail")])).toBe("failure");
      expect([
        initExitCode("success"),
        initExitCode("action_required"),
        initExitCode("failure"),
      ]).toEqual([0, 2, 1]);
    });
  });

  test("reads a 0600 --env-file and saves its values", async () => {
    const envFile = join(root, "creds.env");
    writeFileSync(
      envFile,
      Object.entries(JIRA_ENV)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
      { mode: 0o600 },
    );
    chmodSync(envFile, 0o600);
    const report = await run({ tracker: "jira", taskQuery: "project = APP", envFile });
    expect(report.result).toBe("success");
    expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain(
      "JIRA_API_TOKEN=ATATT-very-secret-token",
    );
    expect(JSON.stringify(report)).not.toContain("ATATT-very-secret-token");
  });

  test("non-secret --env-file values are not redacted from the report", async () => {
    const envFile = join(root, "creds.env");
    writeFileSync(
      envFile,
      [
        "TASK_TRACKER=jira",
        "GITHUB_REPO=acme/app",
        ...Object.entries(JIRA_ENV).map(([k, v]) => `${k}=${v}`),
      ].join("\n"),
      { mode: 0o600 },
    );
    chmodSync(envFile, 0o600);
    const report = await run({
      tracker: "jira",
      taskQuery: "project = APP",
      envFile,
      repoFromCwd: true,
    });
    expect(report.error).toBeUndefined();
    expect(report.tracker).toBe("jira");
    expect(report.repo?.remote).toBe("git@github.com:acme/app.git");
    const json = JSON.stringify(report);
    expect(json).not.toContain("***");
    expect(json).not.toContain(JIRA_ENV.JIRA_API_TOKEN);
  });

  test("default entitlement check receives LICENSE_KEY from --env-file", async () => {
    const envFile = join(root, "creds.env");
    writeFileSync(envFile, "LICENSE_KEY=lic-from-env-file\n", { mode: 0o600 });
    chmodSync(envFile, 0o600);
    const seen: (string | undefined)[] = [];
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP", envFile },
      {
        processEnv: { ...JIRA_ENV },
        doctorOverrides: { checkEntitlement: undefined },
        checkLicense: async (options) => {
          seen.push(options.licenseKey);
          return {
            valid: options.licenseKey === "lic-from-env-file",
            source: "license-key",
            message: "ok",
          };
        },
      },
    );
    expect(seen).toEqual(["lic-from-env-file"]);
    expect(report.checks.find((check) => check.name === "entitlement")?.status).toBe("pass");
    expect(report.nextSteps.some((step) => step.id === "sign-in")).toBe(false);
  });

  test("default entitlement check receives LICENSE_KEY from the workspace .env", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, ".env"), "LICENSE_KEY=lic-from-workspace\n");
    const seen: (string | undefined)[] = [];
    await run(
      { tracker: "jira", taskQuery: "project = APP" },
      {
        processEnv: { ...JIRA_ENV },
        doctorOverrides: { checkEntitlement: undefined },
        checkLicense: async (options) => {
          seen.push(options.licenseKey);
          return { valid: true, source: "license-key", message: "ok" };
        },
      },
    );
    expect(seen).toEqual(["lic-from-workspace"]);
  });

  test("refuses an --env-file readable by group or others", async () => {
    const envFile = join(root, "creds.env");
    writeFileSync(envFile, "JIRA_API_TOKEN=x\n");
    chmodSync(envFile, 0o644);
    const report = await run({ tracker: "jira", taskQuery: "q", envFile });
    expect(report.error).toContain(`chmod 600 ${envFile}`);
    expect(existsSync(workspaceDir)).toBe(false);
  });

  test("--repo-from-cwd outside git or without an origin names the directory", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const outside = await run(
      { tracker: "jira", taskQuery: "q", repoFromCwd: true },
      { cwd: plain, processEnv: { ...JIRA_ENV } },
    );
    expect(outside.error).toContain(`${plain} is not inside a git repository`);

    git(repoDir, "remote remove origin");
    const noOrigin = await run(
      { tracker: "jira", taskQuery: "q", repoFromCwd: true },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(noOrigin.error).toContain("has no origin remote");
    expect(noOrigin.error).toContain(resolve(repoDir));
    expect(existsSync(workspaceDir)).toBe(false);
  });

  test("--repo-from-cwd registers a non-GitHub origin", async () => {
    git(repoDir, "remote set-url origin https://gitlab.com/acme/app.git");
    const report = await run(
      { tracker: "jira", taskQuery: "q", repoFromCwd: true },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(report.error).toBeUndefined();
    expect(report.repo).toEqual({
      name: "app",
      remote: "https://gitlab.com/acme/app.git",
      added: true,
      // `git init -b main` with no origin/HEAD: no unverified default_branch is recorded.
      branch: "main",
    });
    const config = loadWorkspaceConfig(join(workspaceDir, "workspace.toml"));
    expect(config.repos.map((repo) => repo.remote)).toEqual(["https://gitlab.com/acme/app.git"]);
  });

  test("a GitHub tracker repo other than the checkout is an info check, not a failure", async () => {
    const report = await run(
      { tracker: "github", taskQuery: "is:open label:ai", repoFromCwd: true },
      { processEnv: { GITHUB_TOKEN: "ghp_x", GITHUB_REPO: "acme/issues" } },
    );
    expect(report.error).toBeUndefined();
    expect(report.result).toBe("success");
    const notice = report.checks.find((check) => check.name === "tracker-repo");
    expect(notice?.status).toBe("pass");
    expect(notice?.message).toContain("Tickets come from acme/issues, PRs go to acme/app");
  });

  test("a GitHub tracker repo that is the checkout adds no tracker-repo check", async () => {
    const report = await run(
      { tracker: "github", taskQuery: "is:open label:ai", repoFromCwd: true },
      { processEnv: { GITHUB_TOKEN: "ghp_x", GITHUB_REPO: "Acme/App" } },
    );
    expect(report.error).toBeUndefined();
    expect(report.checks.some((check) => check.name === "tracker-repo")).toBe(false);
  });

  test("--repo-from-cwd with a non-GitHub origin does not invent GITHUB_REPO", async () => {
    git(repoDir, "remote set-url origin https://gitlab.com/acme/app.git");
    const report = await run(
      { tracker: "github", taskQuery: "label:ai", repoFromCwd: true },
      { processEnv: { GITHUB_TOKEN: "ghp_x" } },
    );
    expect(report.error).toContain("GITHUB_REPO");
    expect(existsSync(join(workspaceDir, "workspace.toml"))).toBe(false);
  });

  test("an existing workspace needs --yes, and --yes keeps unrelated settings", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    const configPath = join(workspaceDir, "workspace.toml");
    const original =
      '# my notes\n[workspace]\nci_failure_fix = true\n\n[defaults]\ntracker = "linear"\npoll_interval = 123\n\n[[repos]]\nname = "other"\nremote = "git@github.com:acme/other.git"\n';
    writeFileSync(configPath, original);

    const refused = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(refused.error).toContain("--yes");
    expect(readFileSync(configPath, "utf8")).toBe(original);

    const updated = await run(
      { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, yes: true },
      { processEnv: { ...JIRA_ENV }, doctorOverrides: { dryRunQuery: async () => 0 } },
    );
    expect(updated.result).toBe("success");
    const text = readFileSync(configPath, "utf8");
    expect(text).toContain("# my notes");
    const config = loadWorkspaceConfig(configPath);
    expect(config.defaults.tracker).toBe("jira");
    expect(config.defaults.taskQuery).toBe("project = APP");
    expect(config.defaults.pollIntervalSeconds).toBe(123);
    expect(config.workspace.ciFailureFix).toBe(true);
    expect(config.repos.map((repo) => repo.name)).toEqual(["other", "app"]);
    // Two repos: `worker add` requires --repo, so the sample names the one just registered.
    const firstTask = updated.nextSteps.find((step) => step.id === "try-first-task");
    expect(firstTask?.command).toBe(sampleTaskAddCommand(workspaceDir, "app"));
  });

  test("a concurrent run fails with 'workspace is being modified' and leaves the file intact", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    const held = acquireWorkspaceInitLock(workspaceDir);
    expect(held.ok).toBe(true);
    try {
      const report = await run(
        { tracker: "jira", taskQuery: "project = APP" },
        { processEnv: { ...JIRA_ENV } },
      );
      expect(report.result).toBe("failure");
      expect(report.error).toContain("workspace is being modified");
      expect(existsSync(join(workspaceDir, "workspace.toml"))).toBe(false);
    } finally {
      if (held.ok) held.release();
    }
  });

  test("an unwritable workspace path fails with a report instead of throwing", async () => {
    const blocker = join(root, "blocker");
    writeFileSync(blocker, "not a directory");
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      { processEnv: { ...JIRA_ENV }, workspaceDir: join(blocker, "ws") },
    );
    expect(report.result).toBe("failure");
    expect(report.error).toContain(`Cannot create ${join(blocker, "ws")}`);
    expect(report.error).toContain("ENOTDIR");
    expect(report.checks).toEqual([]);
  });

  test("a write failure under the lock is reported and releases the lock", async () => {
    // A file where the state directory belongs makes ensureWorkspaceCodeState throw.
    const stateParent = dirname(workspaceCodeStateDir(workspaceDir));
    mkdirSync(dirname(stateParent), { recursive: true });
    writeFileSync(stateParent, "x");
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(report.result).toBe("failure");
    expect(report.error).toStartWith(`Cannot write to ${workspaceDir}`);
    expect(existsSync(join(workspaceDir, WORKER_INIT_LOCK_FILE))).toBe(false);
  });

  test("an unreadable existing workspace.toml fails with a report instead of throwing", async () => {
    // A directory named workspace.toml makes readFileSync throw EISDIR.
    mkdirSync(join(workspaceDir, "workspace.toml"), { recursive: true });
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP", yes: true },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(report.result).toBe("failure");
    expect(report.error).toContain(`Cannot read ${join(workspaceDir, "workspace.toml")}`);
    expect(report.error).toContain("EISDIR");
  });

  test("an unexpected throw becomes a redacted failure report", async () => {
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP" },
      {
        processEnv: { ...JIRA_ENV },
        log: () => {
          throw new Error(`boom ${JIRA_ENV.JIRA_API_TOKEN}`);
        },
      },
    );
    expect(report.result).toBe("failure");
    expect(report.error).toContain("boom");
    expect(JSON.stringify(report)).not.toContain(JIRA_ENV.JIRA_API_TOKEN);
  });

  test("a lock left by a dead process is taken over", () => {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, WORKER_INIT_LOCK_FILE), JSON.stringify({ pid: 2 ** 22 + 7 }));
    const lock = acquireWorkspaceInitLock(workspaceDir);
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.release();
  });

  test("release leaves a lock that another run now holds", () => {
    mkdirSync(workspaceDir, { recursive: true });
    const lockPath = join(workspaceDir, WORKER_INIT_LOCK_FILE);
    const lock = acquireWorkspaceInitLock(workspaceDir);
    expect(lock.ok).toBe(true);
    const other = JSON.stringify({ pid: 424242, acquiredAt: 1 });
    writeFileSync(lockPath, other);
    if (lock.ok) lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(other);
  });

  test("a stale takeover that loses the race keeps the winner's fresh lock", () => {
    mkdirSync(workspaceDir, { recursive: true });
    const lockPath = join(workspaceDir, WORKER_INIT_LOCK_FILE);
    const stale = JSON.stringify({ pid: 2 ** 22 + 7 });
    // Run A already replaced the stale lock with its own before run B acts.
    const winner = acquireWorkspaceInitLock(workspaceDir);
    expect(winner.ok).toBe(true);
    const fresh = readFileSync(lockPath, "utf8");
    expect(removeStaleLock(lockPath, stale)).toBe(false);
    expect(readFileSync(lockPath, "utf8")).toBe(fresh);
    // B's next create attempt sees A's live lock.
    expect(acquireWorkspaceInitLock(workspaceDir).ok).toBe(false);
    if (winner.ok) winner.release();
    expect(existsSync(lockPath)).toBe(false);
    // Matching content is removed.
    writeFileSync(lockPath, stale);
    expect(removeStaleLock(lockPath, stale)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  test("a freshly created, still-empty lock is not taken over", () => {
    mkdirSync(workspaceDir, { recursive: true });
    const lockPath = join(workspaceDir, WORKER_INIT_LOCK_FILE);
    writeFileSync(lockPath, "");
    const lock = acquireWorkspaceInitLock(workspaceDir);
    expect(lock.ok).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  test("--yes keeps a 0600 workspace.toml at 0600", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    const configPath = join(workspaceDir, "workspace.toml");
    writeFileSync(
      configPath,
      '[defaults]\ntracker = "linear"\n\n[[repos]]\nname = "other"\nremote = "git@github.com:acme/other.git"\n  [repos.env]\n  GITHUB_TOKEN = "ghp_secret"\n',
    );
    chmodSync(configPath, 0o600);
    const report = await run(
      { tracker: "jira", taskQuery: "project = APP", repoFromCwd: true, yes: true },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(report.error).toBeUndefined();
    expect(report.filesWritten).toContain(configPath);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(workspaceDir, ".env")).mode & 0o777).toBe(0o600);
  });

  test("--env-file and the workspace .env accept quoted values and export lines", async () => {
    const envFile = join(root, "creds.env");
    writeFileSync(
      envFile,
      `export JIRA_BASE_URL=${JIRA_ENV.JIRA_BASE_URL}\nJIRA_EMAIL='${JIRA_ENV.JIRA_EMAIL}'\n`,
    );
    chmodSync(envFile, 0o600);
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, ".env"), `JIRA_API_TOKEN="${JIRA_ENV.JIRA_API_TOKEN}"\n`);
    const probed: Array<Record<string, string>> = [];
    const report = await run(
      { tracker: "jira", taskQuery: "q", envFile },
      {
        processEnv: { GITHUB_TOKEN: "ghp_test-pr-token" },
        probe: async (_tracker, env) => {
          probed.push(env);
        },
      },
    );
    expect(report.error).toBeUndefined();
    const { GITHUB_TOKEN: _github, ...jiraOnly } = JIRA_ENV;
    expect(probed[0]).toMatchObject(jiraOnly);
    const saved = readFileSync(join(workspaceDir, ".env"), "utf8");
    // The quoted token equals the parsed value, so it is not rewritten.
    expect(saved).toContain(`JIRA_API_TOKEN="${JIRA_ENV.JIRA_API_TOKEN}"`);
    expect(saved).toContain(`JIRA_EMAIL=${JIRA_ENV.JIRA_EMAIL}`);
    expect(saved).not.toContain("export JIRA_BASE_URL");
  });

  test("--repo-from-cwd imports the checkout env and seeds routing like add-repo", async () => {
    mkdirSync(join(repoDir, ".devintern-code"), { recursive: true });
    writeFileSync(
      join(repoDir, ".devintern-code", ".env"),
      "JIRA_DEFAULT_PROJECT_KEY=APP\nAPP_ONLY=1\nJIRA_EMAIL=other@acme.test\nWEBHOOK_QUEUE_DB=/x.db\n",
    );
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, ".env"), `JIRA_EMAIL=${JIRA_ENV.JIRA_EMAIL}\n`);
    const report = await run(
      { tracker: "jira", taskQuery: "q", repoFromCwd: true },
      { processEnv: { ...JIRA_ENV } },
    );
    expect(report.error).toBeUndefined();
    const config = loadWorkspaceConfig(join(workspaceDir, "workspace.toml"));
    expect(config.repos[0].env).toEqual({ JIRA_EMAIL: "other@acme.test" });
    expect(config.routing).toEqual([expect.objectContaining({ repo: "app", project: "APP" })]);
    const saved = readFileSync(join(workspaceDir, ".env"), "utf8");
    expect(saved).toContain("APP_ONLY=1");
    expect(saved).toContain("JIRA_DEFAULT_PROJECT_KEY=APP");
    expect(saved).not.toContain("WEBHOOK_QUEUE_DB");
    expect(saved).not.toContain("other@acme.test");
  });
});

describe("worker init --non-interactive action_required closing line", () => {
  const action = (name: string): InitCheck => ({
    name,
    label: name,
    status: "action",
    message: `${name} needs a person`,
  });
  const authorize = (id: string): NonInteractiveInitReport["nextSteps"][number] => ({
    id,
    message: id,
    command: `devintern worker connect ${id.replace("_authorize", "")}`,
  });
  const closingLineFor = (overrides: Partial<NonInteractiveInitReport>) =>
    renderNonInteractiveReport({
      ...emptyInitReport("/tmp/workspace"),
      result: "action_required",
      persisted: true,
      ...overrides,
    }).at(-1);

  test("lists both the tracker and GitHub when credentials, repo, and GitHub credential are actions", () => {
    const line = closingLineFor({
      tracker: "jira",
      checks: [action("credentials"), action("repo"), action("github-credential")],
      nextSteps: [authorize("jira_authorize"), authorize("github_authorize")],
    });
    expect(line).toContain("connect Jira and GitHub");
  });

  test("names a GitHub Issues tracker GitHub rather than Linear", () => {
    const line = closingLineFor({
      tracker: "github",
      checks: [action("credentials"), action("repo")],
      nextSteps: [authorize("github_authorize")],
    });
    expect(line).toContain("connect GitHub");
    expect(line).not.toContain("Linear");
  });

  test("includes sign-in when repository access and entitlement are actions", () => {
    const line = closingLineFor({
      checks: [action("entitlement"), action("repo")],
      nextSteps: [
        { id: "sign-in", message: "Sign in", command: "devintern worker login github" },
        authorize("github_authorize"),
      ],
    });
    expect(line).toContain("sign in, then connect GitHub");
  });

  test("includes sign-in and every connect target", () => {
    const line = closingLineFor({
      tracker: "linear",
      checks: [
        action("credentials"),
        action("repo"),
        action("github-credential"),
        action("entitlement"),
      ],
      nextSteps: [authorize("linear_authorize"), authorize("github_authorize")],
    });
    expect(line).toContain("sign in, then connect Linear and GitHub");
  });
});

describe("devintern worker init (CLI)", () => {
  const entry = resolve(import.meta.dir, "../src/index.ts");

  function cli(args: string[]) {
    return spawnSync(process.execPath, [entry, "worker", "init", ...args], {
      input: "",
      encoding: "utf8",
      env: { ...process.env, DEVINTERN_TELEMETRY_DISABLED: "1", SENTRY_DISABLED: "1" },
      timeout: 60_000,
    });
  }

  test("closed stdin without --non-interactive exits 1 and points to it", () => {
    const result = cli([]);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("--non-interactive");
    expect(result.stdout + result.stderr).not.toContain("AbortError");
  });

  test("--json prints exactly one JSON document on input errors", () => {
    const result = cli(["--non-interactive", "--json", "--jira-token", "x"]);
    expect(result.status).toBe(1);
    const doc = JSON.parse(result.stdout);
    expect(doc).toMatchObject({
      schema: "devintern.worker-init",
      version: 1,
      result: "failure",
      checks: [],
    });
    expect(doc.error).toContain("Unknown option: --jira-token");
  });

  test("--json prints one failure document when the workspace cannot be created", () => {
    const root = mkdtempSync(join(tmpdir(), "worker-init-cli-"));
    try {
      const blocker = join(root, "blocker");
      writeFileSync(blocker, "not a directory");
      const result = spawnSync(
        process.execPath,
        [
          entry,
          "worker",
          "init",
          "--non-interactive",
          "--json",
          "--tracker",
          "linear",
          "--task-query",
          "q",
        ],
        {
          input: "",
          encoding: "utf8",
          env: {
            ...process.env,
            DEVINTERN_TELEMETRY_DISABLED: "1",
            SENTRY_DISABLED: "1",
            DEVINTERN_WORKSPACE_DIR: join(blocker, "ws"),
            LINEAR_API_KEY: "lin_api_very_secret_key",
          },
          timeout: 60_000,
        },
      );
      expect(result.status).toBe(1);
      const doc = JSON.parse(result.stdout);
      expect(doc).toMatchObject({ schema: "devintern.worker-init", result: "failure" });
      expect(doc.error).toContain("ENOTDIR");
      expect(result.stdout).not.toContain("lin_api_very_secret_key");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
