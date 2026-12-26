import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";

// Fresh bun subprocesses for each case; under full-suite load they routinely
// exceed bun's 5s default.
setDefaultTimeout(30_000);

const CLI_PATH = join(__dirname, "..", "src", "index.ts");
const CLI_SPAWN_TIMEOUT_MS = 30_000;
/** Closed local port: argument-parse tests must not hang on a live tracker host. */
const CLI_UNREACHABLE_TRACKER_URL = "http://127.0.0.1:1";

function cliTrackerTestEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // Ambient auto-review caps from the developer's shell would override the
  // values (and the deprecated-variable fallback) these tests assert on.
  const {
    AUTO_REVIEW_ITERATIONS: _iterations,
    WEBHOOK_AUTO_REVIEW_MAX_ITERATIONS: _deprecatedIterations,
    ...ambient
  } = process.env;
  return {
    ...ambient,
    JIRA_BASE_URL: CLI_UNREACHABLE_TRACKER_URL,
    JIRA_EMAIL: "test@example.com",
    JIRA_API_TOKEN: "test-token",
    LINEAR_API_URL: `${CLI_UNREACHABLE_TRACKER_URL}/graphql`,
    TRELLO_API_BASE_URL: `${CLI_UNREACHABLE_TRACKER_URL}/1`,
    DEVINTERN_FETCH_MAX_RETRIES: "0",
    DEVINTERN_SKIP_LICENSE_CHECK: "1",
    DEVINTERN_NO_UPDATE: "1",
    // These argument-parsing runs never invoke the agent, but the CLI resolves
    // its harness before dispatching. Point that resolution at the running Bun
    // binary so the tests don't depend on a developer/CI machine having an
    // agent CLI installed (the test runner scrubs ambient *_CLI_PATH values).
    AGENT_CLI_PATH: process.execPath,
    // The spawned CLI initializes Sentry with the baked-in production DSN;
    // without this, the expected connection failure against the closed port
    // ("Unable to connect. Is the computer able to access the url?" thrown by
    // fetchWithRetry) is captured by the CLI's error handlers and shipped to
    // Sentry from CI (see DEVINTERN-6).
    SENTRY_DISABLED: "1",
    ...extra,
  };
}

interface CLIResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

// Helper to run the CLI in an isolated directory to avoid lock conflicts.
// Async so tests in describe.concurrent can overlap their subprocesses.
async function runCLI(
  args: string[],
  options: {
    env?: Record<string, string>;
    rawEnv?: boolean;
    /** Prepare fixture files inside the isolated cwd before the spawn runs. */
    prepareDir?: (testDir: string) => void;
  } = {},
): Promise<CLIResult> {
  // Create unique temp directory for this test run
  const testDir = join(
    tmpdir(),
    `cli-test-${Date.now()}-${Math.random().toString(36).substring(7)}`,
  );
  mkdirSync(testDir, { recursive: true });
  options.prepareDir?.(testDir);

  try {
    // Skip git for argument-handling runs (init has its own gitignore checks).
    // The webhook subcommand parses its own args and rejects --no-git.
    // Login rejects unknown flags, so it gets none either.
    const strictArgs = args[0] === "login" || (args[0] === "worker" && args[1] === "login");
    const extraArgs =
      args[0] === "init" || args.includes("--no-git") || args[0] === "webhook" || strictArgs
        ? []
        : ["--no-git"];
    const env = options.rawEnv
      ? { ...process.env, ...options.env }
      : cliTrackerTestEnv(options.env);
    // Concurrent runs reuse ticket keys (TEST-123); a workspace per run keeps
    // their per-ticket locks apart, as the per-run cwd does for checkout locks.
    if (!options.env?.DEVINTERN_WORKSPACE_DIR) {
      env.DEVINTERN_WORKSPACE_DIR = join(testDir, ".workspace");
    }
    const signal = AbortSignal.timeout(CLI_SPAWN_TIMEOUT_MS);
    const proc = Bun.spawn({
      cmd: ["bun", CLI_PATH, ...args, ...extraArgs],
      cwd: testDir, // Run in isolated directory
      env,
      stdout: "pipe",
      stderr: "pipe",
      signal,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited.then((code) => code ?? 0),
    ]);
    return { stdout, stderr, exitCode, timedOut: signal.aborted };
  } finally {
    // Clean up temp directory
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

describe.concurrent("CLI Argument Handling", () => {
  const withWorkspace = (testDir: string) => {
    mkdirSync(join(testDir, ".workspace"), { recursive: true });
    writeFileSync(join(testDir, ".workspace", "workspace.toml"), "");
  };

  test("worker login rejects unknown flags instead of starting a sign-in", async () => {
    const result = await runCLI(["worker", "login", "github", "--no-browser"], {
      prepareDir: withWorkspace,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Unknown option for devintern worker login");
    expect(result.stderr).toContain("--no-browser");
    expect(result.stderr).toContain("--no-wait");
    expect(result.stdout).not.toContain("supabase.co");
  });

  test("worker login --json reports argument errors as a JSON document", async () => {
    const result = await runCLI(["worker", "login", "--no-wait", "--json"], {
      prepareDir: withWorkspace,
    });
    expect(result.exitCode).toBe(1);
    const doc = JSON.parse(result.stdout);
    expect(doc).toMatchObject({ schema: "devintern.login", version: 1, result: "failure" });
    expect(doc.error).toContain("--no-wait needs a sign-in method");
  });

  test("worker login --complete without a pending sign-in fails cleanly", async () => {
    const result = await runCLI(
      ["worker", "login", "--complete", "http://127.0.0.1:17865/auth/callback?code=x", "--json"],
      { prepareDir: withWorkspace },
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ result: "failure", code: "missing" });
  });

  test("worker login --help lists the two-step options", async () => {
    const result = await runCLI(["worker", "login", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--no-wait");
    expect(result.stdout).toContain("--complete [<address>]");
    expect(result.stdout).toContain("14-day free Worker Pilot, no card required");
  });

  test("spawn env must disable Sentry for CLI subprocesses (DEVINTERN-6)", () => {
    // These tests spawn the real CLI against a closed tracker port. The
    // fetch failure surfaces as fetchWithRetry's TypeError ("Unable to
    // connect. Is the computer able to access the url?") and is captured by
    // the CLI's top-level error handlers; SENTRY_DISABLED=1 keeps those
    // expected failures from shipping to the baked-in production Sentry DSN
    // from CI (515 error-level events under DEVINTERN-6).
    const env = cliTrackerTestEnv();
    expect(env.SENTRY_DISABLED).toBe("1");
    expect(env.JIRA_BASE_URL).toBe(CLI_UNREACHABLE_TRACKER_URL);
    expect(env.DEVINTERN_FETCH_MAX_RETRIES).toBe("0");
  });

  test("should show help with --help", async () => {
    const result = await runCLI(["--help"]);
    expect(result.stdout).toContain("devintern");
    expect(result.stdout).toContain("One or more task keys");
    expect(result.stdout).toContain("PROJ-123 PROJ-456 PROJ-789");
    expect(result.stdout).toContain("full card URL");
    expect(result.stdout).toContain(
      "devintern https://trello.com/c/4uWKPOTv/card-slug --create-pr",
    );
    expect(result.stdout).toContain("devintern ./tasks/feature-spec.md --no-git");
    expect(result.stdout).toContain("markdown file paths");
    expect(result.stdout).not.toContain("JIRA task key");
    expect(result.stdout).not.toContain("--no-agent");
    expect(result.stdout).not.toContain("--jql");
    expect(result.stdout).not.toContain("--claude-path");
    expect(result.stdout).not.toContain("--skip-jira-comments");
    expect(result.stdout).toContain("devintern PROJ-123 PROJ-456 PROJ-789 --create-pr");
    expect(result.stdout).toContain("devintern ENG-42 ENG-43 ENG-44 --create-pr");
    expect(result.stdout).toContain("Worker Pilot");
    expect(result.stdout).toContain("webhook serve");
    expect(result.stdout).not.toContain("Deprecated alias for 'webhook serve'");
    // Commander wraps long option descriptions, so compare on one line.
    expect(result.stdout.replace(/\s+/g, " ")).toContain(
      "Target branch for pull request (default: repository default branch)",
    );
    expect(result.exitCode).toBe(0);
  });

  test("should show webhook command help", async () => {
    const result = await runCLI(["webhook", "--help"]);
    expect(result.stdout).toContain("Usage: devintern webhook <command>");
    expect(result.stdout).toContain("serve");
    expect(result.stderr).not.toContain("deprecated");
    expect(result.exitCode).toBe(0);
  });

  test("should show canonical webhook serve help without a deprecation warning", async () => {
    const result = await runCLI(["webhook", "serve", "--help"]);
    expect(result.stdout).toContain("Usage: devintern webhook serve [options]");
    expect(result.stdout).toContain("--port <port>");
    expect(result.stdout).not.toContain("WEBHOOK_AUTO_REPLY");
    expect(result.stderr).not.toContain("deprecated");
    expect(result.exitCode).toBe(0);
  });

  test("should omit removed flags and env vars from worker help", async () => {
    const result = await runCLI(["worker", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: devintern worker");
    expect(result.stdout).toContain("scaffold");
    expect(result.stdout).toContain("add-repo");
    expect(result.stdout).toContain("connect");
    expect(result.stdout).toContain("Worker Pilot");
    expect(result.stdout).not.toContain("--repo");
    expect(result.stdout).toContain("--workspace <path>");
    expect(result.stdout).toContain("workspace.toml");
    expect(result.stdout).not.toContain("--listen");
    expect(result.stdout).not.toContain("--no-workspace");
    expect(result.stdout).not.toContain("--host");
    expect(result.stdout).not.toContain("--port");
    expect(result.stdout).not.toContain("--no-ui");
    expect(result.stdout).not.toContain("--query");
    expect(result.stdout).not.toContain("Environment variables:");
    expect(result.stdout).not.toContain("WORKER_TASK_QUERY");
    expect(result.stdout).not.toContain("WORKER_POLL_INTERVAL");
  });

  test("should show help for non-interactive worker setup commands", async () => {
    // Independent --help invocations: overlap the subprocesses instead of paying
    // bun startup three times in series.
    const [scaffold, addRepo, add] = await Promise.all([
      runCLI(["worker", "scaffold", "--help"]),
      runCLI(["worker", "add-repo", "--help"]),
      runCLI(["worker", "add", "--help"]),
    ]);
    expect(scaffold.exitCode).toBe(0);
    expect(scaffold.stdout).toContain("Usage: devintern worker scaffold");

    expect(addRepo.exitCode).toBe(0);
    expect(addRepo.stdout).toContain("Usage: devintern worker add-repo");

    expect(add.exitCode).toBe(0);
    expect(add.stdout).toContain("Usage: devintern worker add");
    expect(add.stdout).toContain("--idempotency-key");
    expect(add.stdout).toContain("--body-file");
  });

  test("should show workspace-only worker connect help", async () => {
    const result = await runCLI(["worker", "connect", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: devintern worker connect");
    expect(result.stdout).toContain("--workspace <path>");
    expect(result.stdout).toContain("sentry");
    expect(result.stdout).toContain("--repo <name>");
  });

  test("should reject the removed top-level workspace namespace", async () => {
    const result = await runCLI(["workspace"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Unknown command: workspace");
    expect(result.stderr).toContain("devintern worker --help");
    expect(result.stdout).not.toContain("Processing");
  });

  test("should reject removed worker flags", async () => {
    const flags = ["--listen", "--no-workspace", "--port", "--host", "--query", "--no-ui"];
    // Each invocation runs in its own isolated temp dir, so the subprocesses
    // are independent and can overlap instead of paying startup cost serially.
    const results = await Promise.all(flags.map((flag) => runCLI(["worker", flag])));
    flags.forEach((flag, i) => {
      expect(results[i].stderr).toContain(`${flag} has been removed from devintern worker`);
      expect(results[i].exitCode).toBe(1);
    });
  });

  test("should show version with --version", async () => {
    const result = await runCLI(["--version"]);
    expect(result.stdout).toMatch(/\d+\.\d+\.\d+/);
    expect(result.exitCode).toBe(0);
  });

  test("should handle init command", async () => {
    const result = await runCLI(["init"]);
    expect(result.stdout).toContain("Initializing @getdevintern/code");
    expect(result.exitCode).toBe(0);
  });

  test("should accept single task key", async () => {
    const result = await runCLI(["TEST-123"]);
    // Will fail to fetch from JIRA but should parse arguments correctly
    expect(result.stdout).toContain("Processing");
    expect(result.stdout).toContain("TEST-123");
  });

  test("should accept multiple task keys", async () => {
    const result = await runCLI(["TEST-123", "TEST-456"]);
    expect(result.stdout).toContain("Processing 2 task");
    expect(result.stdout).toContain("TEST-123");
    expect(result.stdout).toContain("TEST-456");
  });

  test("should accept multiple Linear identifiers and uppercase them", async () => {
    const result = await runCLI(["dan-6", "dan-7", "dan-8"], {
      env: {
        TASK_TRACKER: "linear",
        LINEAR_API_KEY: "lin_api_test",
      },
    });
    const output = result.stdout + result.stderr;
    expect(result.timedOut).toBe(false);
    expect(output).not.toContain("Unsupported task tracker");
    expect(output).toContain("Processing 3 task(s): DAN-6, DAN-7, DAN-8");
    expect(output).toContain("[1/3] 🔍 Fetching task: DAN-6");
    expect(output).toContain("[2/3] 🔍 Fetching task: DAN-7");
    expect(output).toContain("[3/3] 🔍 Fetching task: DAN-8");
  });

  test("should handle --query option", async () => {
    const result = await runCLI(["--query", "project = TEST"]);
    expect(result.stdout).toContain("Searching task tracker with query");
  });

  test("should handle --jql option as deprecated alias for --query", async () => {
    const result = await runCLI(["--jql", "project = TEST"]);
    const output = result.stdout + result.stderr;
    expect(output).toContain("--jql is deprecated");
    expect(result.stdout).toContain("Searching task tracker with query");
  });

  test("should handle --no-git option", async () => {
    const result = await runCLI(["TEST-123", "--no-git"]);
    // Should not try to create git branch
    expect(result.stdout).not.toContain("Creating feature branch");
  });

  test("should handle --max-turns option", async () => {
    const result = await runCLI(["TEST-123", "--max-turns", "500"]);
    expect(result.stdout).toContain("Processing");
  });

  test("should handle --create-pr option", async () => {
    const result = await runCLI(["TEST-123", "--create-pr"]);
    expect(result.stdout).toContain("Processing");
  });

  test("should handle --pr-target-branch option", async () => {
    const result = await runCLI(["TEST-123", "--create-pr", "--pr-target-branch", "develop"]);
    expect(result.stdout).toContain("Processing");
  });

  test("should handle --skip-clarity-check option", async () => {
    const result = await runCLI(["TEST-123", "--skip-clarity-check"]);
    expect(result.stdout).not.toContain("clarity assessment");
  });

  test("should handle --skip-comments option", async () => {
    const result = await runCLI(["TEST-123", "--skip-comments"]);
    expect(result.stdout).toContain("Processing");
  });

  test("should handle --skip-jira-comments as deprecated alias for --skip-comments", async () => {
    const result = await runCLI(["TEST-123", "--skip-jira-comments"]);
    const output = result.stdout + result.stderr;
    expect(output).toContain("--skip-jira-comments is deprecated");
    expect(result.stdout).toContain("Processing");
  });

  test("should handle --verbose option", async () => {
    const result = await runCLI(["TEST-123", "-v"]);
    // Verbose mode shows resolved agent harness
    expect(result.stdout).toContain("resolved to");
  });

  test("should handle --no-auto-commit option", async () => {
    const result = await runCLI(["TEST-123", "--no-auto-commit"]);
    expect(result.stdout).toContain("Processing");
  });

  test("should handle --hook-retries option", async () => {
    const result = await runCLI(["TEST-123", "--hook-retries", "5"]);
    expect(result.stdout).toContain("Processing");
  });

  // One spawn per case: several in a row under one timeout run out of time on a
  // loaded machine.
  test.each(["abc", "0", "-1", "1.5"])(
    "should reject an invalid --auto-review-iterations value before any agent runs: %s",
    async (value) => {
      const result = await runCLI(["TEST-123", "--create-pr", "--auto-review-iterations", value]);
      const output = result.stdout + result.stderr;
      expect(result.exitCode).toBe(1);
      expect(output).toContain(
        "--auto-review-iterations must be a whole number of iterations >= 1",
      );
      expect(output).toContain(`(got "${value}")`);
      expect(output).not.toContain("Processing");
    },
  );

  test("should reject an invalid AUTO_REVIEW_ITERATIONS env var when auto-review is on", async () => {
    const result = await runCLI(["TEST-123", "--create-pr", "--auto-review"], {
      env: { AUTO_REVIEW_ITERATIONS: "0" },
    });
    const output = result.stdout + result.stderr;
    expect(result.exitCode).toBe(1);
    expect(output).toContain("AUTO_REVIEW_ITERATIONS must be a whole number of iterations >= 1");
    expect(output).not.toContain("Processing");
  });

  test("should ignore an invalid AUTO_REVIEW_ITERATIONS env var when auto-review is off", async () => {
    const result = await runCLI(["TEST-123"], {
      env: { AUTO_REVIEW_ITERATIONS: "abc" },
    });
    const output = result.stdout + result.stderr;
    expect(output).not.toContain("AUTO_REVIEW_ITERATIONS");
    expect(output).not.toContain("must be a whole number");
    expect(result.stdout).toContain("Processing");
  });

  test("should accept a valid unified env var with --auto-review", async () => {
    const result = await runCLI(["TEST-123", "--create-pr", "--auto-review"], {
      env: { AUTO_REVIEW_ITERATIONS: "2" },
    });
    const output = result.stdout + result.stderr;
    expect(output).not.toContain("must be a whole number");
    expect(result.stdout).toContain("Processing");
  });

  test("should honor AUTO_REVIEW_ITERATIONS from .devintern-code/.env", async () => {
    const result = await runCLI(["TEST-123", "--create-pr", "--auto-review"], {
      prepareDir: (dir) => {
        mkdirSync(join(dir, ".devintern-code"), { recursive: true });
        writeFileSync(join(dir, ".devintern-code", ".env"), "AUTO_REVIEW_ITERATIONS=3\n");
      },
    });
    const output = result.stdout + result.stderr;
    // A valid value from the project .env must not trip startup validation;
    // the run proceeds past the startup cap resolution to the task pipeline.
    expect(output).not.toContain("must be a whole number");
    expect(result.stdout).toContain("Processing");
  });

  test("should reject an invalid AUTO_REVIEW_ITERATIONS from .devintern-code/.env before any agent runs", async () => {
    const result = await runCLI(["TEST-123", "--create-pr", "--auto-review"], {
      prepareDir: (dir) => {
        mkdirSync(join(dir, ".devintern-code"), { recursive: true });
        writeFileSync(join(dir, ".devintern-code", ".env"), "AUTO_REVIEW_ITERATIONS=abc\n");
      },
    });
    const output = result.stdout + result.stderr;
    // Failing on the value from the .env file proves the file is loaded into
    // process.env before the startup resolution block, as documented.
    expect(result.exitCode).toBe(1);
    expect(output).toContain(
      'AUTO_REVIEW_ITERATIONS must be a whole number of iterations >= 1 (got "abc")',
    );
    expect(output).not.toContain("Processing");
  });

  test("webhook serve should abort startup on an invalid AUTO_REVIEW_ITERATIONS when auto-review is on", async () => {
    // Explicit WEBHOOK_AUTO_REVIEW/WEBHOOK_SECRET keep the test hermetic
    // against ambient env or .env fallbacks. No secret: the cap resolution
    // runs first, so the invalid value must stop startup before the secret
    // check (and before any listen).
    const result = await runCLI(["webhook", "serve"], {
      env: { WEBHOOK_AUTO_REVIEW: "true", WEBHOOK_SECRET: "", AUTO_REVIEW_ITERATIONS: "abc" },
    });
    const output = result.stdout + result.stderr;
    expect(result.exitCode).toBe(1);
    expect(output).toContain("AUTO_REVIEW_ITERATIONS must be a whole number of iterations >= 1");
    expect(output).not.toContain(
      "WEBHOOK_SECRET, GITLAB_WEBHOOK_SECRET, or GITLAB_WEBHOOK_SIGNING_TOKEN is required",
    );
    expect(output).not.toContain("Starting @devintern/code Webhook Server");
  });

  test("webhook serve should honor the deprecated WEBHOOK_AUTO_REVIEW_MAX_ITERATIONS with a warning", async () => {
    const result = await runCLI(["webhook", "serve"], {
      env: {
        WEBHOOK_AUTO_REVIEW: "true",
        WEBHOOK_SECRET: "",
        WEBHOOK_AUTO_REVIEW_MAX_ITERATIONS: "3",
      },
    });
    const output = result.stdout + result.stderr;
    // The deprecated value resolves (warning printed) and startup proceeds
    // past cap resolution to the next gate (missing WEBHOOK_SECRET).
    expect(output).toContain(
      "WEBHOOK_AUTO_REVIEW_MAX_ITERATIONS is deprecated, use AUTO_REVIEW_ITERATIONS instead",
    );
    expect(output).toContain(
      "WEBHOOK_SECRET, GITLAB_WEBHOOK_SECRET, or GITLAB_WEBHOOK_SIGNING_TOKEN is required",
    );
    expect(result.exitCode).toBe(1);
  });

  test("webhook serve should ignore an invalid AUTO_REVIEW_ITERATIONS when auto-review is off", async () => {
    const result = await runCLI(["webhook", "serve"], {
      env: { WEBHOOK_AUTO_REVIEW: "false", WEBHOOK_SECRET: "", AUTO_REVIEW_ITERATIONS: "abc" },
    });
    const output = result.stdout + result.stderr;
    // Mirroring the CLI, the unused cap is not resolved, so startup gets past
    // cap resolution and fails at the secret gate instead.
    expect(output).not.toContain("must be a whole number");
    expect(output).toContain(
      "WEBHOOK_SECRET, GITLAB_WEBHOOK_SECRET, or GITLAB_WEBHOOK_SIGNING_TOKEN is required",
    );
    expect(result.exitCode).toBe(1);
  });

  test("should handle combination of options", async () => {
    const result = await runCLI([
      "TEST-123",
      "--max-turns",
      "500",
      "--create-pr",
      "--pr-target-branch",
      "master",
      "--skip-clarity-check",
    ]);
    expect(result.stdout).toContain("Processing");
    expect(result.stdout).toContain("TEST-123");
  });

  test("should error when no task keys and no query provided", async () => {
    const result = await runCLI([]);
    // The error appears in stdout as part of the main() function
    const output = result.stdout + result.stderr;
    expect(output).toContain("No tasks specified");
  });

  test("should accept trello task keys without unsupported tracker error", async () => {
    const result = await runCLI(["4uWKPOTv"], {
      env: {
        TASK_TRACKER: "trello",
        TRELLO_API_KEY: "test-api-key",
        TRELLO_API_TOKEN: "test-api-token",
      },
    });
    const output = result.stdout + result.stderr;
    expect(result.timedOut).toBe(false);
    expect(output).not.toContain("Unsupported task tracker");
    expect(output).toContain("Fetching task");
  });

  test("should accept --query with the trello tracker", async () => {
    const result = await runCLI(["--query", 'list:"To Do" is:open'], {
      env: {
        TASK_TRACKER: "trello",
        TRELLO_API_KEY: "test-api-key",
        TRELLO_API_TOKEN: "test-api-token",
      },
    });
    const output = result.stdout + result.stderr;
    expect(result.timedOut).toBe(false);
    expect(output).not.toContain("--query is not supported");
    expect(output).toContain("Searching task tracker with query");
  });

  test("should handle task keys that look like options", async () => {
    // Hyphenated tracker keys must stay positional args, not Commander flags.
    // Tracker I/O is aimed at a closed local port with retries disabled so
    // this cannot hang on test.atlassian.net until bun's 30s timeout.
    const result = await runCLI(["TEST-123"]);
    const output = result.stdout + result.stderr;
    expect(result.timedOut).toBe(false);
    expect(output).not.toMatch(/unknown option/i);
    expect(result.stdout).toContain("Processing");
    expect(result.stdout).toContain("TEST-123");
  });

  test("worker --query points at workspace.toml", async () => {
    const result = await runCLI(["worker", "--query", "status=todo"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("has been removed");
    expect(result.stderr).toContain("[defaults].task_query");
  });

  test("worker --workspace requires a path", async () => {
    const result = await runCLI(["worker", "--workspace"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--workspace requires a path");
  });

  test("dashboard --workspace rejects a file that is not workspace.toml", async () => {
    const result = await runCLI(["dashboard", "--workspace", "not-workspace.toml"], {
      prepareDir: (testDir) => writeFileSync(join(testDir, "not-workspace.toml"), ""),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("No workspace.toml at");
    expect(result.stderr).toContain("directory that contains it");
  });

  test("worker requires a workspace", async () => {
    const emptyWorkspaceDir = join(
      tmpdir(),
      `cli-no-workspace-${Date.now()}-${Math.random().toString(36).substring(7)}`,
    );
    mkdirSync(emptyWorkspaceDir, { recursive: true });

    try {
      const result = await runCLI(["worker"], {
        env: { DEVINTERN_WORKSPACE_DIR: emptyWorkspaceDir },
      });
      expect(result.stderr).toContain("No workspace configured");
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(emptyWorkspaceDir, { recursive: true, force: true });
    }
  });

  test("worker --workspace starts without a team-tier license", async () => {
    // Empty workspace: getting past the license gate lands on the
    // "No repos configured" startup error instead of a tier upgrade wall.
    const wsDir = join(
      tmpdir(),
      `cli-ws-gate-${Date.now()}-${Math.random().toString(36).substring(7)}`,
    );
    mkdirSync(wsDir, { recursive: true });
    const configPath = join(wsDir, "workspace.toml");
    writeFileSync(configPath, '[defaults]\ntracker = "markdown"\ntask_query = "status=todo"\n');

    try {
      const result = await runCLI(["worker", "--workspace", configPath]);
      expect(result.timedOut).toBe(false);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain("team automation subscription");
      expect(output).not.toContain("single-repo automation only");
      expect(output).toContain("No repos configured");
      // A configuration error a restart cannot fix: EX_CONFIG, which the
      // generated systemd unit does not restart.
      expect(result.exitCode).toBe(78);
    } finally {
      try {
        rmSync(wsDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  });
});

describe.concurrent("CLI Init Command", () => {
  test("init should not be treated as a task key", async () => {
    const result = await runCLI(["init"]);
    expect(result.stdout).not.toContain("Fetching JIRA task: init");
    expect(result.stdout).toContain("Initializing @getdevintern/code");
    expect(result.exitCode).toBe(0);
  });

  test("init should work without other arguments", async () => {
    const result = await runCLI(["init"]);
    // Check for either success message or "already exists" message
    expect(result.stdout).toContain("Registered");
    expect(result.exitCode).toBe(0);
  });

  test("init writes nothing into the checkout", async () => {
    // Create unique temp directory for this test
    const testDir = join(
      tmpdir(),
      `cli-init-test-${Date.now()}-${Math.random().toString(36).substring(7)}`,
    );
    const workspaceDir = join(testDir, "..", `${basename(testDir)}-home`);
    mkdirSync(testDir, { recursive: true });

    try {
      const result = spawnSync("bun", [CLI_PATH, "init"], {
        encoding: "utf8",
        timeout: CLI_SPAWN_TIMEOUT_MS,
        cwd: testDir,
        env: {
          ...process.env,
          DEVINTERN_NO_UPDATE: "1",
          DEVINTERN_WORKSPACE_DIR: workspaceDir,
        },
      });

      expect(result.status).toBe(0);
      // No config folder or .gitignore block in the project...
      expect(existsSync(join(testDir, ".devintern-code"))).toBe(false);
      expect(existsSync(join(testDir, ".gitignore"))).toBe(false);
      // ...the checkout is registered in the workspace instead.
      const toml = readFileSync(join(workspaceDir, "workspace.toml"), "utf8");
      expect(toml).toContain("manual_only = true");
      expect(toml).toContain(`path = ${JSON.stringify(testDir)}`);
    } finally {
      rmSync(testDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
