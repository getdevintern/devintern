import { saveRelayState } from "../src/lib/relay/state";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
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
import { tmpdir, userInfo } from "os";
import path from "path";

import { LoginSkippedError, stdinClosedError } from "@devintern/auth";
import { PromptAttemptsExceededError } from "@devintern/task-trackers";

import { isPromptAbort } from "../src/lib/cli/prompt-abort";
import { connectRelayTarget } from "../src/lib/relay/connect";
import { loadWorkspaceConfig, parseWorkspaceConfig } from "../src/lib/workspace/config";
import { loadWorkerStartIntent, saveWorkerStartIntent } from "../src/lib/worker/start-intent";
import { parseEnvFileContent } from "../src/lib/workspace/env";
import { loadGitHubAppRecord, saveGitHubAppRecord } from "../src/lib/code-host/github/app-setup";
import { readGitHubCliToken } from "../src/lib/init/github-cli-token";
import {
  ANALYTICS_CONFIG_DIR_ENV,
  setAnalyticsCaptureForTests,
} from "../src/lib/observability/analytics";
import {
  configureWorkerOperatingPolicy,
  copyProjectSessionToWorkspace,
  defaultEnsureTracker,
  generateWebhookSecret,
  renderLaunchdPlist,
  renderSystemdUnit,
  runWorkerInit,
  upsertEnvVars,
  workerAuthSessionPath,
  workspaceGitHubRepos,
} from "../src/lib/init/worker-init";
import type { ReadinessCheck } from "../src/lib/observability/readiness";
import { runNonInteractiveWorkerInit } from "../src/lib/init/worker-init-noninteractive";

/** Start of the one-question worker-settings prompt. */
const RECOMMENDED_QUESTION = "Use the recommended worker settings";

/** The login name the service step passes to loginctl (same lookup order). */
function loginName(): string {
  return process.env.USER || process.env.LOGNAME || userInfo().username;
}

describe("upsertEnvVars", () => {
  test("appends new keys under a worker section", () => {
    const result = upsertEnvVars("TASK_TRACKER=jira\n", { WORKER_TASK_QUERY: "status=todo" });
    expect(result).toContain("TASK_TRACKER=jira");
    expect(result).toContain("worker init");
    expect(result).toContain("WORKER_TASK_QUERY=status=todo");
  });

  test("updates existing keys in place without duplicating", () => {
    const result = upsertEnvVars("WORKER_TASK_QUERY=old\nTASK_TRACKER=jira\n", {
      WORKER_TASK_QUERY: "new",
    });
    expect(result).toContain("WORKER_TASK_QUERY=new");
    expect(result).not.toContain("WORKER_TASK_QUERY=old");
    expect(result.match(/WORKER_TASK_QUERY=/g)).toHaveLength(1);
  });

  test("activates commented-out template keys", () => {
    const result = upsertEnvVars("# WEBHOOK_SECRET=your-secret\n", { WEBHOOK_SECRET: "abc" });
    expect(result).toContain("WEBHOOK_SECRET=abc");
    expect(result).not.toContain("# WEBHOOK_SECRET");
  });
});

describe("renderSystemdUnit", () => {
  test("renders working directory, exec, and restart policy", () => {
    const unit = renderSystemdUnit({
      execPath: "/usr/local/bin/devintern",
      projectDir: "/srv/app",
      listen: false,
    });
    expect(unit).toContain("WorkingDirectory=/srv/app");
    expect(unit).toContain("ExecStart=/usr/local/bin/devintern worker\n");
    expect(unit).toContain("Restart=on-failure");
  });

  test("does not redirect stdout/stderr — the worker self-captures", () => {
    const unit = renderSystemdUnit({
      execPath: "/usr/local/bin/devintern",
      projectDir: "/srv/app",
    });
    expect(unit).not.toContain("StandardOutput=");
    expect(unit).not.toContain("StandardError=");
  });

  test("uses the canonical webhook command when webhook mode is chosen", () => {
    const unit = renderSystemdUnit({ execPath: "devintern", projectDir: "/srv/app", listen: true });
    expect(unit).toContain("ExecStart=devintern webhook serve");
  });
});

describe("renderLaunchdPlist", () => {
  test("renders a user agent with escaped paths and restart behavior", () => {
    const plist = renderLaunchdPlist({
      execPath: "/Applications/Dev & Intern/devintern",
      workingDir: "/Users/dev/Dev & Intern",
    });
    expect(plist).toContain("com.devintern.worker");
    expect(plist).toContain("/Applications/Dev &amp; Intern/devintern");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<key>KeepAlive</key>");
  });
});

describe("generateWebhookSecret", () => {
  test("produces 64 hex chars, unique per call", () => {
    const a = generateWebhookSecret();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(generateWebhookSecret()).not.toBe(a);
  });
});

test("workspaceGitHubRepos registers every GitHub repo once", () => {
  const config = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[repos]]
name = "mirror"
remote = "https://git.example.com/acme/api.git"
[repos.env]
GITHUB_REPO = "acme/api"
`);

  expect(workspaceGitHubRepos(config)).toEqual(["acme/api", "acme/web"]);
});

describe("runWorkerInit", () => {
  let tempDir: string;
  let workspaceDir: string;
  let logs: string[];
  let telemetryDir: string;
  const savedTracker = process.env.TASK_TRACKER;
  const savedWorkspace = process.env.DEVINTERN_WORKSPACE_DIR;
  const savedSentryToken = process.env.SENTRY_AUTH_TOKEN;
  // Worker task subprocesses carry a real LICENSE_KEY; the license step
  // branches on it, so the suite starts from the no-key default.
  const savedLicenseKey = process.env.LICENSE_KEY;
  const savedConfigDir = process.env[ANALYTICS_CONFIG_DIR_ENV];

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "devintern-worker-init-"));
    workspaceDir = path.join(tempDir, "workspace");
    mkdirSync(path.join(tempDir, ".devintern-code"), { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(tempDir, ".devintern-code", ".env"), "TASK_TRACKER=markdown\n", "utf8");
    writeFileSync(
      path.join(workspaceDir, "workspace.toml"),
      '[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
    );
    process.env.TASK_TRACKER = "markdown";
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    delete process.env.SENTRY_AUTH_TOKEN;
    delete process.env.LICENSE_KEY;
    logs = [];
  });

  afterEach(() => {
    setAnalyticsCaptureForTests(undefined);
    delete process.env.POSTHOG_API_KEY;
    if (savedConfigDir === undefined) delete process.env[ANALYTICS_CONFIG_DIR_ENV];
    else process.env[ANALYTICS_CONFIG_DIR_ENV] = savedConfigDir;
    if (telemetryDir) rmSync(telemetryDir, { recursive: true, force: true });
    if (savedTracker === undefined) delete process.env.TASK_TRACKER;
    else process.env.TASK_TRACKER = savedTracker;
    if (savedWorkspace === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
    else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspace;
    if (savedSentryToken === undefined) delete process.env.SENTRY_AUTH_TOKEN;
    else process.env.SENTRY_AUTH_TOKEN = savedSentryToken;
    if (savedLicenseKey === undefined) delete process.env.LICENSE_KEY;
    else process.env.LICENSE_KEY = savedLicenseKey;
    rmSync(tempDir, { recursive: true, force: true });
  });

  function deps(answers: string[], overrides: Partial<Parameters<typeof runWorkerInit>[0]> = {}) {
    const queued = [...answers, "n", "n"];
    return {
      cwd: tempDir,
      log: (m: string) => logs.push(m),
      // `--customize` takes the expanded settings path (CI, conflicts, hours,
      // Sentry), which these scripted answers walk through.
      customize: true,
      prompt: async (question: string) => {
        if (question.startsWith(RECOMMENDED_QUESTION)) throw new Error(`asked: ${question}`);
        return queued.shift() ?? "n";
      },
      ensureTracker: async () => "markdown",
      bootstrapWorkspace: async () => ({ workspaceDir }),
      configureOperatingPolicy: async () => {},
      githubCliToken: () => null,
      // A relay without the Sentry integration; the real one is never asked.
      sentryIntegration: {
        fetchImpl: (async () =>
          new Response("not found", { status: 404 })) as unknown as typeof fetch,
      },
      // Detection is real otherwise: PRManager inspects the *runner's* cwd.
      detectGithubRepo: async () => null,
      // Never the real browser sign-in, which the license step starts unasked.
      signIn: async () => null,
      // Hermetic service step: detection stays in the temp home and never
      // touches the runner's real systemd/launchd session.
      platform: "linux" as NodeJS.Platform,
      homedir: tempDir,
      checkServiceManager: async () => ({ available: true as const }),
      // Never run the real systemctl/launchctl/loginctl: the unit name is fixed,
      // so a real call would restart the developer's live worker.
      run: async () => ({ status: 0, stdout: "", stderr: "" }),
      // The honest start check would wait for a real worker lock.
      verifyServiceStart: async () => ({ state: "running" as const, pid: 4242 }),
      ...overrides,
    };
  }

  /** Pin analytics to a throwaway config dir and record captured events. */
  function stubAnalytics(): Array<{ event?: string; properties?: Record<string, unknown> }> {
    telemetryDir = path.join(tempDir, "telemetry");
    process.env.POSTHOG_API_KEY = "phc_test";
    process.env[ANALYTICS_CONFIG_DIR_ENV] = telemetryDir;
    const recorded: Array<{ event?: string; properties?: Record<string, unknown> }> = [];
    setAnalyticsCaptureForTests({ capture: (payload) => recorded.push(payload) });
    return recorded;
  }

  test("fails when tracker setup does not finish", async () => {
    const result = await runWorkerInit(deps([], { ensureTracker: async () => null }));
    expect(result.ok).toBe(false);
    expect(logs.join("\n")).toContain("Tracker setup did not finish");
  });

  test("writes task_query to workspace.toml, not WORKER_TASK_QUERY", async () => {
    const result = await runWorkerInit(deps(["", "status=todo"], { dryRunQuery: async () => 3 }));
    expect(result.ok).toBe(true);
    const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
    expect(config.defaults.taskQuery).toBe("status=todo");
    expect(config.defaults.tracker).toBe("markdown");
    const env = readFileSync(path.join(tempDir, ".devintern-code", ".env"), "utf8");
    expect(env).not.toContain("WORKER_TASK_QUERY");
    expect(logs.join("\n")).toContain("3 task(s) match");
    expect(logs.join("\n")).not.toContain("webhook listener");
  });

  describe("GitHub PR token fallback for a GitHub remote", () => {
    const savedGithubToken = process.env.GITHUB_TOKEN;
    const savedGithubRepo = process.env.GITHUB_REPO;

    beforeEach(() => {
      delete process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_REPO;
    });

    afterEach(() => {
      if (savedGithubToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedGithubToken;
      if (savedGithubRepo === undefined) delete process.env.GITHUB_REPO;
      else process.env.GITHUB_REPO = savedGithubRepo;
    });

    /** Answer the token question and the rest of the wizard. */
    function scriptedPrompt(questions: string[], token: string) {
      return async (question: string): Promise<string> => {
        questions.push(question);
        if (question.startsWith("GitHub token for creating")) return token;
        if (question.startsWith("Ready-tasks")) return "status=todo";
        return "n";
      };
    }

    test("asks for the token when gh is absent", async () => {
      const questions: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          githubCliToken: () => null,
          prompt: scriptedPrompt(questions, "ghp_from_prompt"),
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions.some((question) => question.startsWith("GitHub token for creating"))).toBe(
        true,
      );
      expect(logs.join("\n")).toContain("DevIntern needs GitHub access to open pull requests");
      expect(readFileSync(path.join(workspaceDir, ".env"), "utf8")).toContain(
        "GITHUB_TOKEN=ghp_from_prompt",
      );
    });

    test("asks for no GitHub token when the only remote is on another host", async () => {
      writeFileSync(
        path.join(workspaceDir, "workspace.toml"),
        '[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "mirror"\nremote = "https://git.example.com/acme/api.git"\n',
      );
      const questions: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          githubCliToken: () => null,
          prompt: scriptedPrompt(questions, "unused"),
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions.some((question) => question.startsWith("GitHub token for creating"))).toBe(
        false,
      );
      expect(logs.join("\n")).toContain("Pull requests can't be opened for git.example.com");
    });

    test("persists a shell GITHUB_TOKEN to the workspace .env without prompting", async () => {
      process.env.GITHUB_TOKEN = "ghp_from_shell";
      const questions: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          githubCliToken: () => ({ token: "gho_should_not_be_read" }),
          prompt: scriptedPrompt(questions, "ghp_from_prompt"),
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions.some((question) => question.startsWith("GitHub token for creating"))).toBe(
        false,
      );
      const env = readFileSync(path.join(workspaceDir, ".env"), "utf8");
      expect(env).toContain("GITHUB_TOKEN=ghp_from_shell");
      expect(env).not.toContain("gho_should_not_be_read");
    });

    test("asks for the token when gh is signed out", async () => {
      const ghDir = mkdtempSync(path.join(tempDir, "gh-signed-out-"));
      writeFileSync(
        path.join(ghDir, "gh"),
        "#!/bin/sh\necho 'You are not logged into any GitHub hosts.' >&2\nexit 1\n",
      );
      chmodSync(path.join(ghDir, "gh"), 0o755);
      const questions: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          githubCliToken: () =>
            readGitHubCliToken({ env: { ...process.env, PATH: `${ghDir}:/usr/bin:/bin` } }),
          prompt: scriptedPrompt(questions, "ghp_signed_out"),
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions.some((question) => question.startsWith("GitHub token for creating"))).toBe(
        true,
      );
      expect(readFileSync(path.join(workspaceDir, ".env"), "utf8")).toContain(
        "GITHUB_TOKEN=ghp_signed_out",
      );
    });

    test("asks for another token when gh's token is rejected", async () => {
      const questions: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          githubCliToken: () => ({ token: "gho_rejected", account: "octocat" }),
          githubTokenProbe: async () => {
            throw new Error("GitHub API error (401): Bad credentials");
          },
          prompt: scriptedPrompt(questions, "ghp_replacement"),
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions.some((question) => question.startsWith("GitHub token for creating"))).toBe(
        true,
      );
      const env = readFileSync(path.join(workspaceDir, ".env"), "utf8");
      expect(env).toContain("GITHUB_TOKEN=ghp_replacement");
      expect(env).not.toContain("gho_rejected");
    });

    test("a wizard-saved token can be rotated with --env-file", async () => {
      // The legacy `.env` template carries a commented token placeholder, which
      // the parser ignores. Saving must leave exactly one assignment, or the
      // rotation rewrites that line while an older appended value still wins.
      writeFileSync(
        path.join(workspaceDir, ".env"),
        "# GITHUB_TOKEN=your-github-token-here\nMARKDOWN_TASKS_DIR=tasks\n",
        { mode: 0o600 },
      );
      const result = await runWorkerInit(
        deps([], {
          githubCliToken: () => ({ token: "gho_old", account: "octocat" }),
          githubTokenProbe: async () => {},
          prompt: async (question: string) => {
            if (question.startsWith("Ready-tasks")) return "status=todo";
            if (question.startsWith("Use your GitHub CLI")) return "";
            return "n";
          },
        }),
      );
      expect(result.ok).toBe(true);
      const saved = readFileSync(path.join(workspaceDir, ".env"), "utf8");
      expect(saved.match(/^GITHUB_TOKEN=/gm)).toHaveLength(1);
      expect(parseEnvFileContent(saved).GITHUB_TOKEN).toBe("gho_old");

      const envFile = path.join(tempDir, "rotate.env");
      writeFileSync(envFile, "GITHUB_TOKEN=ghp_rotated\nMARKDOWN_TASKS_DIR=tasks\n", {
        mode: 0o600,
      });
      const rotated = await runNonInteractiveWorkerInit(
        {
          tracker: "markdown",
          taskQuery: "status=todo",
          envFile,
          json: true,
          yes: true,
          repoFromCwd: false,
        },
        {
          cwd: tempDir,
          workspaceDir,
          processEnv: {},
          probe: async () => {},
          probeTimeoutMs: 2_000,
          githubCliToken: () => null,
          doctor: {
            dryRunQuery: async () => 1,
            checkRepoAccess: async () => ({ ok: true, detail: "readable" }),
            checkEntitlement: async () => ({ valid: true, source: "license-key", message: "ok" }),
            checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "ok" }),
            checkSandbox: async () => ({ id: "sandbox", label: "Agent sandbox", status: "ok" }),
            checkGitIdentity: async () => ({ id: "git-identity", label: "Git", status: "ok" }),
            isPortInUse: async () => false,
            workerStatus: () => ({ status: "stopped" }),
          },
        },
      );
      expect(rotated.result).toBe("success");
      const finalEnv = readFileSync(path.join(workspaceDir, ".env"), "utf8");
      expect(finalEnv.match(/^GITHUB_TOKEN=/gm)).toHaveLength(1);
      expect(parseEnvFileContent(finalEnv).GITHUB_TOKEN).toBe("ghp_rotated");
    });
  });

  describe("default devintern-label query", () => {
    const DEFAULT_GITHUB_QUERY = "is:open label:devintern";

    function labelStub(exists: boolean) {
      const calls = { exists: 0, create: 0 };
      return {
        calls,
        factory: () => ({
          exists: async () => {
            calls.exists++;
            return exists;
          },
          create: async () => {
            calls.create++;
          },
        }),
      };
    }

    test("Enter picks the tracker's default query, dry-run validated", async () => {
      const queries: string[] = [];
      const result = await runWorkerInit(
        // The GitHub tracker asks for its token before the query.
        deps(["ghp_test", ""], {
          ensureTracker: async () => "github",
          githubTokenProbe: async () => {},
          dryRunQuery: async (q) => {
            queries.push(q);
            return 0;
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(queries).toEqual([DEFAULT_GITHUB_QUERY]);
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).toBe(DEFAULT_GITHUB_QUERY);
      const output = logs.join("\n");
      expect(output).toContain("Press Enter to pick up open tickets labeled devintern");
      // 0 matches with the default query: say how to label a ticket.
      expect(output).toContain("No open ticket is labeled devintern yet");
    });

    test("a typed query overrides the default and skips the label offer", async () => {
      const label = labelStub(false);
      const result = await runWorkerInit(
        deps(["is:open assignee:@me"], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 0,
          devinternLabelOps: label.factory,
        }),
      );
      expect(result.ok).toBe(true);
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).toBe("is:open assignee:@me");
      expect(label.calls).toEqual({ exists: 0, create: 0 });
      expect(logs.join("\n")).not.toContain("No open ticket is labeled devintern");
    });

    test("a re-run keeps the saved query as the Enter default", async () => {
      writeFileSync(
        path.join(workspaceDir, "workspace.toml"),
        '[defaults]\ntracker = "github"\ntask_query = "is:open label:ready"\n',
      );
      const result = await runWorkerInit(deps([""], { ensureTracker: async () => "github" }));
      expect(result.ok).toBe(true);
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).toBe("is:open label:ready");
    });

    test("does not offer the label until the query passes its dry run", async () => {
      const label = labelStub(false);
      const result = await runWorkerInit(
        deps(["", "n"], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => {
            throw new Error("syntax error");
          },
          devinternLabelOps: label.factory,
        }),
      );
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).toContain("Query failed");
      expect(label.calls).toEqual({ exists: 0, create: 0 });
    });

    test("asks before creating a missing label, and creates it on yes", async () => {
      const label = labelStub(false);
      const questions: string[] = [];
      const answers = ["", "y"];
      const result = await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          devinternLabelOps: label.factory,
          prompt: async (question: string) => {
            questions.push(question);
            return question.startsWith(RECOMMENDED_QUESTION) ? "y" : (answers.shift() ?? "n");
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions).toContain("Create the devintern label in GitHub? [Y/n]: ");
      expect(label.calls).toEqual({ exists: 1, create: 1 });
      expect(logs.join("\n")).toContain("Created the devintern label in GitHub");
    });

    test("never creates the label when the user declines or it already exists", async () => {
      const declined = labelStub(false);
      const answers = ["", "n"];
      await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          devinternLabelOps: declined.factory,
          prompt: async (question: string) =>
            question.startsWith(RECOMMENDED_QUESTION) ? "y" : (answers.shift() ?? "n"),
        }),
      );
      expect(declined.calls).toEqual({ exists: 1, create: 0 });

      const present = labelStub(true);
      const questions: string[] = [];
      const presentAnswers = [""];
      await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          devinternLabelOps: present.factory,
          prompt: async (question: string) => {
            questions.push(question);
            return question.startsWith(RECOMMENDED_QUESTION)
              ? "y"
              : (presentAnswers.shift() ?? "n");
          },
        }),
      );
      expect(present.calls).toEqual({ exists: 1, create: 0 });
      expect(questions.some((q) => q.startsWith("Create the devintern label"))).toBe(false);
    });

    test("markdown offers status=todo as the Enter default", async () => {
      const questions: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          prompt: async (question: string) => {
            questions.push(question);
            if (question.startsWith(RECOMMENDED_QUESTION)) return "y";
            return question.startsWith("Ready-tasks query") ? "" : "n";
          },
        }),
      );
      expect(result.ok).toBe(true);
      const output = logs.join("\n");
      expect(output).toContain("Press Enter to use status=todo");
      expect(output).not.toContain("labeled devintern");
      expect(questions.some((q) => q === "Ready-tasks query [status=todo]: ")).toBe(true);
    });
  });

  describe("labels a custom query names", () => {
    const LABEL_QUESTION = '⚠️  Label "redy" does not exist in acme/app.';

    /** Label ops where only `existing` labels exist; records lookups and creations. */
    function repoLabels(existing: string[]) {
      const calls = { exists: [] as string[], create: [] as string[] };
      return {
        calls,
        factory: () => ({
          location: "acme/app",
          exists: async (name = "devintern") => {
            calls.exists.push(name);
            return existing.includes(name);
          },
          create: async (name = "devintern") => {
            calls.create.push(name);
          },
        }),
      };
    }

    function scripted(answers: string[], questions: string[]) {
      return async (question: string) => {
        questions.push(question);
        return question.startsWith(RECOMMENDED_QUESTION) ? "y" : (answers.shift() ?? "n");
      };
    }

    test("f re-prompts for the query, and the corrected one is saved", async () => {
      const labels = repoLabels(["ready"]);
      const questions: string[] = [];
      const queries: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async (q) => {
            queries.push(q);
            return 0;
          },
          devinternLabelOps: labels.factory,
          prompt: scripted(["is:open label:redy", "f", "is:open label:ready"], questions),
        }),
      );
      expect(result.ok).toBe(true);
      expect(queries).toEqual(["is:open label:redy", "is:open label:ready"]);
      expect(questions.filter((q) => q.startsWith(LABEL_QUESTION))).toEqual([
        `${LABEL_QUESTION} Fix the query, create the label, or continue? [f/c/k]: `,
      ]);
      expect(labels.calls.create).toEqual([]);
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).toBe("is:open label:ready");
      // The generic 0-match hint still shows after the dry run.
      expect(logs.join("\n")).toContain("0 matches is fine");
    });

    test("three deliberate fixes do not exhaust the query budget", async () => {
      const labels = repoLabels(["ready"]);
      const questions: string[] = [];
      const queries: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async (q) => {
            queries.push(q);
            return 0;
          },
          devinternLabelOps: labels.factory,
          prompt: scripted(
            [
              "is:open label:redy",
              "f",
              "is:open label:redy",
              "f",
              "is:open label:redy",
              "f",
              "is:open label:ready",
            ],
            questions,
          ),
        }),
      );
      expect(result.ok).toBe(true);
      expect(queries).toHaveLength(4);
      expect(queries.at(-1)).toBe("is:open label:ready");
      expect(labels.calls.create).toEqual([]);
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).toBe("is:open label:ready");
    });

    test("the fifth fix exhausts the query budget and stops setup", async () => {
      const labels = repoLabels(["ready"]);
      const questions: string[] = [];
      const run = runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 0,
          devinternLabelOps: labels.factory,
          prompt: scripted(
            [
              "is:open label:redy",
              "f",
              "is:open label:redy",
              "f",
              "is:open label:redy",
              "f",
              "is:open label:redy",
              "f",
              "is:open label:redy",
              "f",
              // Would answer the extra "Edit the query?" prompt if the budget
              // error were misread as a failed dry run.
              "n",
            ],
            questions,
          ),
        }),
      );
      const error = await run.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(PromptAttemptsExceededError);
      expect((error as Error).message).toContain("after 5 corrections");
      // The budget error stops setup instead of being read as a failed query.
      expect(questions.filter((q) => q.startsWith("Edit the query and try again?"))).toEqual([]);
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).not.toBe("is:open label:redy");
    });

    test("c creates the missing labels and keeps the query", async () => {
      const labels = repoLabels([]);
      const result = await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 0,
          devinternLabelOps: labels.factory,
          prompt: scripted(['is:open label:"good first",docs', "c"], []),
        }),
      );
      expect(result.ok).toBe(true);
      expect(labels.calls.create).toEqual(["good first", "docs"]);
      expect(logs.join("\n")).toContain('Created the label "good first" in acme/app');
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).toBe('is:open label:"good first",docs');
    });

    test("k keeps the query without creating anything", async () => {
      const labels = repoLabels([]);
      const result = await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 0,
          devinternLabelOps: labels.factory,
          prompt: scripted(["is:open label:redy", "k"], []),
        }),
      );
      expect(result.ok).toBe(true);
      expect(labels.calls.create).toEqual([]);
      expect(logs.join("\n")).toContain("Keeping the query");
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).toBe("is:open label:redy");
    });

    test("three invalid label choices stop setup without writing the query", async () => {
      const labels = repoLabels([]);
      const questions: string[] = [];
      const run = runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 0,
          devinternLabelOps: labels.factory,
          prompt: scripted(["is:open label:redy", "z", "z", "z"], questions),
        }),
      );
      const error = await run.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(PromptAttemptsExceededError);
      expect((error as Error).message).toContain("No valid label choice after 3 attempts");
      expect(questions.filter((q) => q.includes("[f/c/k]"))).toHaveLength(3);
      expect(labels.calls.create).toEqual([]);
      const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
      expect(config.defaults.taskQuery).not.toBe("is:open label:redy");
    });

    test("no lookup without a label term, and none for existing labels or -label:", async () => {
      const labels = repoLabels(["bug"]);
      const questions: string[] = [];
      await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 1,
          devinternLabelOps: labels.factory,
          prompt: scripted(["is:open assignee:@me"], questions),
        }),
      );
      expect(labels.calls.exists).toEqual([]);

      await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 1,
          devinternLabelOps: labels.factory,
          prompt: scripted(["is:open label:bug -label:wontfix"], questions),
        }),
      );
      expect(labels.calls.exists).toEqual(["bug"]);
      expect(questions.some((q) => q.includes("[f/c/k]"))).toBe(false);
    });

    test("the default query's devintern label is only offered once", async () => {
      const labels = repoLabels([]);
      const questions: string[] = [];
      await runWorkerInit(
        deps([], {
          ensureTracker: async () => "github",
          dryRunQuery: async () => 0,
          devinternLabelOps: labels.factory,
          prompt: scripted(["", "n"], questions),
        }),
      );
      expect(labels.calls.exists).toEqual(["devintern"]);
      expect(questions.some((q) => q.includes("[f/c/k]"))).toBe(false);
    });
  });

  test("configures task hours and pull-request maintenance policy", async () => {
    const answers = ["y", "scheduled", "1d", "y", "09:00-17:00", "Asia/Ho_Chi_Minh"];
    await configureWorkerOperatingPolicy({
      workspaceDir,
      prompt: async () => answers.shift() ?? "",
      log: (message) => logs.push(message),
    });

    const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
    expect(config.workspace.ciFailureFix).toBe(true);
    expect(config.workspace.conflictResolution).toBe("scheduled");
    expect(config.workspace.conflictSchedule?.interval).toBe("1d");
    expect(config.worker.schedule?.active.map((window) => window.spec)).toEqual(["09:00-17:00"]);
    expect(config.worker.schedule?.timezone).toBe("Asia/Ho_Chi_Minh");
  });

  test("three invalid conflict-handling answers stop before writing the policy", async () => {
    const configPath = path.join(workspaceDir, "workspace.toml");
    const before = readFileSync(configPath, "utf8");
    const answers = ["n", "bogus", "bogus", "bogus"];
    const questions: string[] = [];
    const run = configureWorkerOperatingPolicy({
      workspaceDir,
      prompt: async (question) => {
        questions.push(question);
        return answers.shift() ?? "";
      },
      log: (message) => logs.push(message),
    });
    const error = await run.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PromptAttemptsExceededError);
    expect((error as Error).message).toContain("No valid conflict handling after 3 attempts");
    expect(questions.filter((q) => q.startsWith("Conflict handling"))).toHaveLength(3);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  test("three invalid conflict schedules stop before writing the policy", async () => {
    const configPath = path.join(workspaceDir, "workspace.toml");
    const before = readFileSync(configPath, "utf8");
    const answers = ["n", "scheduled", "bogus", "bogus", "bogus"];
    const questions: string[] = [];
    const run = configureWorkerOperatingPolicy({
      workspaceDir,
      prompt: async (question) => {
        questions.push(question);
        return answers.shift() ?? "";
      },
      log: (message) => logs.push(message),
    });
    const error = await run.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PromptAttemptsExceededError);
    expect((error as Error).message).toContain("No valid conflict schedule after 3 attempts");
    expect(questions.filter((q) => q.startsWith("Conflict-resolution schedule"))).toHaveLength(3);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  test("three invalid active-window answers stop before writing the policy", async () => {
    const configPath = path.join(workspaceDir, "workspace.toml");
    const before = readFileSync(configPath, "utf8");
    const answers = ["n", "auto", "y", "bogus", "bogus", "bogus"];
    const questions: string[] = [];
    const run = configureWorkerOperatingPolicy({
      workspaceDir,
      prompt: async (question) => {
        questions.push(question);
        return answers.shift() ?? "";
      },
      log: (message) => logs.push(message),
    });
    const error = await run.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PromptAttemptsExceededError);
    expect((error as Error).message).toContain("No valid active windows after 3 attempts");
    expect(questions.filter((q) => q.startsWith("Active windows"))).toHaveLength(3);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  test("three invalid timezones stop before writing the policy", async () => {
    const configPath = path.join(workspaceDir, "workspace.toml");
    const before = readFileSync(configPath, "utf8");
    const answers = ["n", "auto", "y", "09:00-17:00", "Not/AZone", "Not/AZone", "Not/AZone"];
    const questions: string[] = [];
    const run = configureWorkerOperatingPolicy({
      workspaceDir,
      prompt: async (question) => {
        questions.push(question);
        return answers.shift() ?? "";
      },
      log: (message) => logs.push(message),
    });
    const error = await run.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PromptAttemptsExceededError);
    expect((error as Error).message).toContain("No valid timezone after 3 attempts");
    expect(questions.filter((q) => q.startsWith("Timezone"))).toHaveLength(3);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  test("failing dry run offers a retry then accepts the corrected query", async () => {
    let calls = 0;
    const result = await runWorkerInit(
      deps(["bad query", "y", "status=todo"], {
        dryRunQuery: async (q) => {
          calls++;
          if (q === "bad query") throw new Error("syntax error");
          return 1;
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(calls).toBe(2);
    const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
    expect(config.defaults.taskQuery).toBe("status=todo");
  });

  test("a missing markdown tasks folder points at the folder, not the query", async () => {
    const questions: string[] = [];
    const missing = path.join(tempDir, "gone");
    const queued = ["status=todo"];
    const result = await runWorkerInit(
      deps([], {
        dryRunQuery: async () => {
          throw new Error(`Markdown tasks directory not found: ${missing}`);
        },
        prompt: async (question: string) => {
          questions.push(question);
          if (question.startsWith(RECOMMENDED_QUESTION)) throw new Error(`asked: ${question}`);
          return queued.shift() ?? "n";
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(questions.filter((q) => q.startsWith("Edit the query"))).toEqual([]);
    expect(logs).toContain(`❌ The markdown tasks folder ${missing} does not exist.`);
    expect(logs.join("\n")).not.toContain("Query failed against");
    const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
    expect(config.defaults.taskQuery).toBe("status=todo");
  });

  test("the fifth failing dry-run correction stops setup instead of keeping the query", async () => {
    const questions: string[] = [];
    let dryRuns = 0;
    const run = runWorkerInit(
      deps([], {
        dryRunQuery: async () => {
          dryRuns += 1;
          throw new Error("syntax error");
        },
        prompt: async (question: string) => {
          questions.push(question);
          if (question.startsWith(RECOMMENDED_QUESTION)) throw new Error(`asked: ${question}`);
          if (question.startsWith("Ready-tasks")) return `bad-${dryRuns + 1}`;
          // "Edit the query and try again?" — keep correcting until the bound.
          return "y";
        },
      }),
    );
    const error = await run.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PromptAttemptsExceededError);
    expect((error as Error).message).toContain("after 5 corrections");
    expect(dryRuns).toBe(5);
    expect(questions.filter((q) => q.startsWith("Edit the query and try again?"))).toHaveLength(5);
    const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
    expect(config.defaults.taskQuery ?? "").not.toContain("bad-");
  });

  test("license failure is reported but does not abort setup", async () => {
    const result = await runWorkerInit(
      deps(["status=todo"], {
        checkAutomationLicense: async () => "No automation license found.",
      }),
    );
    expect(result.ok).toBe(true);
    const all = logs.join("\n");
    // Signed out: the free Pilot leads; the paid license is the fallback.
    expect(all).toContain("The worker needs the 14-day free Worker Pilot, no card required");
    expect(all).not.toContain("No automation license found.");
    expect(all.indexOf("Worker Pilot")).toBeLessThan(all.indexOf("LICENSE_KEY"));
    expect(all.match(/devintern worker login/g)).toHaveLength(1);
  });

  test("a signed-in user without an entitlement sees the license check's reason", async () => {
    const questions: string[] = [];
    const result = await runWorkerInit(
      deps(["status=todo"], {
        checkAutomationLicense: async () => "Your Worker Pilot ended on 2026-11-01.",
        getUser: async () => ({ id: "u1", email: "me@example.com" }),
        prompt: async (question) => {
          questions.push(question);
          return question.startsWith("Ready-tasks") ? "status=todo" : "";
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(logs.join("\n")).toContain("Your Worker Pilot ended on 2026-11-01.");
    expect(questions.some((question) => question.includes("start the Worker Pilot"))).toBe(false);
  });

  test("skipping the Pilot sign-in is not followed by a relay sign-in question", async () => {
    const questions: string[] = [];
    let signIns = 0;
    const result = await runWorkerInit(
      deps([], {
        checkAutomationLicense: async () => "No automation license found.",
        getUser: async () => null,
        signIn: async () => {
          signIns += 1;
          throw new LoginSkippedError();
        },
        prompt: async (question) => {
          questions.push(question);
          return question.startsWith("Ready-tasks") ? "status=todo" : "";
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(signIns).toBe(1);
    expect(questions.some((question) => /sign in|relay/i.test(question))).toBe(false);
    const all = logs.join("\n");
    expect(all).toContain("⏭️  Sign-in skipped.");
    expect(all).not.toContain("Relay needs sign-in");
    expect(all.match(/devintern worker login /g)).toHaveLength(1);
  });

  test("offers workspace-scoped sign-in for a free Worker Pilot", async () => {
    const checked: string[] = [];
    const signedIn: string[] = [];
    const result = await runWorkerInit(
      deps(["status=todo", "n"], {
        checkAutomationLicense: async (dir) => {
          checked.push(dir);
          return checked.length === 1 ? "No automation license found." : null;
        },
        signIn: async (_projectRoot, workspace) => {
          signedIn.push(workspace ?? "");
          return { id: "user-1", email: "pilot@example.com" };
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(checked).toEqual([workspaceDir, workspaceDir]);
    expect(signedIn).toEqual([workspaceDir]);
    expect(logs.join("\n")).toContain("Free Worker Pilot available");
  });

  test("Ctrl+D during license sign-in stops setup instead of continuing", async () => {
    let checks = 0;
    const run = runWorkerInit(
      deps(["status=todo", "n"], {
        checkAutomationLicense: async () => {
          checks += 1;
          return "No automation license found.";
        },
        signIn: async () => {
          throw stdinClosedError();
        },
        getUser: async () => {
          throw new Error("relay step must not run after an abort");
        },
      }),
    );
    const error = await run.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(isPromptAbort(error)).toBe(true);
    expect(checks).toBe(1);
    expect(logs.join("\n")).not.toContain("Sign-in failed");
    expect(logs.join("\n")).not.toContain("License check errored");
  });

  test("Ctrl+D during relay sign-in stops setup instead of continuing", async () => {
    const run = runWorkerInit(
      deps(["status=todo", "n"], {
        getUser: async () => null,
        signIn: async () => {
          throw stdinClosedError();
        },
        connectRelay: async () => {
          throw new Error("connectRelay must not run after an abort");
        },
      }),
    );
    const error = await run.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(isPromptAbort(error)).toBe(true);
    expect(logs.join("\n")).not.toContain("Sign-in failed");
  });

  describe("one sign-in step (Worker Pilot, relay, GitHub App)", () => {
    const pairing = {
      id: "pair-1",
      installUrl: "https://github.com/apps/devintern-ai/installations/new?state=pair-1",
      pairingStatusUrl: "https://relay.devintern.test/v1/github/pairings/pair-1",
      expiresAt: Date.now() + 10 * 60_000,
      repos: ["acme/app"],
      relayUrl: "https://relay.devintern.test",
    };
    /** Relay connect stub: GitHub starts a pairing that waits for the App install. */
    const pendingGitHub = async (
      target: string,
      connectDeps: { noWait?: boolean; onOutcome?: (outcome: never) => void },
    ) => {
      if (target === "github") {
        expect(connectDeps.noWait).toBe(true);
        connectDeps.onOutcome?.({ kind: "pending", target: "github", pairing } as never);
      }
      return 0;
    };
    /** A complete-poll state whose verified GitHub repositories are `repos`. */
    const verifiedState = (repos: string[]) => ({
      relayUrl: pairing.relayUrl,
      customerId: "cust-1",
      connectedAt: new Date().toISOString(),
      registrations: [],
      githubRepositories: repos.map((repo, index) => ({
        repo,
        installationId: 1,
        repositoryId: index + 1,
      })),
    });
    const signInQuestions = (questions: string[]) =>
      questions.filter((question) => /sign in|relay/i.test(question));

    test("starts the sign-in without a question, then pairs the relay", async () => {
      const questions: string[] = [];
      const paired: string[] = [];
      let signIns = 0;
      const result = await runWorkerInit(
        deps([], {
          checkAutomationLicense: async () => (paired.length > 0 ? null : "No license."),
          getUser: async () => null,
          signIn: async () => {
            signIns += 1;
            return { id: "u1", email: "pilot@example.com" };
          },
          connectRelay: async ({ workspaceDir: dir }) => {
            paired.push(dir);
            return true;
          },
          prompt: async (question) => {
            questions.push(question);
            if (question.startsWith("Ready-tasks")) return "status=todo";
            return question.startsWith(RECOMMENDED_QUESTION) ? "" : "n";
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(signInQuestions(questions)).toEqual([]);
      expect(signIns).toBe(1);
      expect(paired).toEqual([workspaceDir]);
      const all = logs.join("\n");
      expect(all).toContain(
        "5️⃣  Sign in with GitHub to start your 14-day Worker Pilot (also connects instant events)",
      );
      expect(all).toContain("Relay pairing stored");
      expect(all).not.toContain("7️⃣");
    });

    test("signed-in and LICENSE_KEY users are not asked to sign in", async () => {
      for (const setup of ["signed-in", "license-key"] as const) {
        logs = [];
        const questions: string[] = [];
        if (setup === "license-key") process.env.LICENSE_KEY = "lic_test";
        else delete process.env.LICENSE_KEY;
        const result = await runWorkerInit(
          deps([], {
            checkAutomationLicense: async () => null,
            getUser: async () => (setup === "signed-in" ? { id: "u1", email: "me@x.test" } : null),
            connectRelay: async () => true,
            prompt: async (question) => {
              questions.push(question);
              if (question.startsWith("Ready-tasks")) return "status=todo";
              return question.startsWith(RECOMMENDED_QUESTION) ? "" : "n";
            },
          }),
        );
        expect(result.ok).toBe(true);
        expect(signInQuestions(questions)).toEqual([]);
        expect(logs.join("\n")).toContain(
          setup === "signed-in" ? "Relay pairing stored" : "Relay needs sign-in; skipped",
        );
      }
    });

    test("a license that is already OK is not followed by a Pilot sign-in", async () => {
      const questions: string[] = [];
      let signIns = 0;
      const result = await runWorkerInit(
        deps([], {
          checkAutomationLicense: async () => null,
          getUser: async () => null,
          signIn: async () => {
            signIns += 1;
            return { id: "u1", email: "me@x.test" };
          },
          connectRelay: async () => true,
          prompt: async (question) => {
            questions.push(question);
            if (question.startsWith("Ready-tasks")) return "status=todo";
            return question.startsWith(RECOMMENDED_QUESTION) ? "" : "n";
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(signInQuestions(questions)).toEqual([]);
      expect(signIns).toBe(0);
      expect(logs.join("\n")).toContain("✅ Automation license OK.");
    });

    test("the wizard forgets an earlier `worker init --start` request", async () => {
      saveWorkerStartIntent(workspaceDir, { requestedAt: new Date().toISOString(), relay: true });
      const result = await runWorkerInit(
        deps([], {
          checkAutomationLicense: async () => null,
          getUser: async () => null,
          connectRelay: async () => true,
          prompt: async (question) => {
            if (question.startsWith("Ready-tasks")) return "status=todo";
            return question.startsWith(RECOMMENDED_QUESTION) ? "" : "n";
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(loadWorkerStartIntent(workspaceDir)).toBeNull();
    });

    test("Linear keeps the API key webhook flow and starts no OAuth authorization", async () => {
      const actions: unknown[] = [];
      const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: unknown };
        actions.push(body.action);
        return Response.json({ error: "unavailable" }, { status: 503 });
      }) as typeof fetch;
      const linear: Array<boolean | undefined> = [];
      await runWorkerInit(
        deps(["status=todo"], {
          ensureTracker: async () => "linear",
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: async (target, connectDeps) => {
            if (target !== "linear") return 0;
            linear.push(connectDeps?.linearApiKey);
            return connectRelayTarget(target, {
              ...connectDeps,
              env: {},
              relayUrl: "https://relay.devintern.test",
              fetchImpl,
              getAccessToken: async () => "session",
            });
          },
        }),
      );
      expect(linear).toEqual([true]);
      expect(actions).not.toContain("linear-oauth-start");
    });

    test.each([
      ["without --no-relay", false, ""],
      ["with --no-relay", true, " --no-relay"],
    ])("sign-in commands %s keep the relay choice", async (_name, noRelay, suffix) => {
      const signInCommand = `devintern worker login --workspace ${path.join(workspaceDir, "workspace.toml")} github${suffix}`;
      const checkAutomationLicense = async () => "No automation license found.";

      // Signed in, license check failed: the hint names the command.
      await runWorkerInit(
        deps(["status=todo"], {
          noRelay,
          checkAutomationLicense,
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          connectRelay: async () => true,
        }),
      );
      const all = logs.join("\n");
      expect(all).toContain("The worker will not start until this is done:");
      expect(all).toContain(`run \`${signInCommand}\` to begin your`);

      // Signed out: the sign-in prompt names it for a skipped sign-in.
      const skipCommands: string[] = [];
      await runWorkerInit(
        deps(["status=todo"], {
          noRelay,
          checkAutomationLicense,
          signIn: async (_projectRoot, _workspaceDir, skipCommand) => {
            skipCommands.push(skipCommand);
            throw new LoginSkippedError();
          },
        }),
      );
      expect(skipCommands).toEqual([signInCommand]);
    });

    test("--no-relay keeps the sign-in but does not pair", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          noRelay: true,
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          connectRelay: async () => {
            throw new Error("connectRelay must not run with --no-relay");
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).toContain("Instant events skipped (--no-relay)");
    });

    test("waits for the GitHub App installation and continues once it is verified", async () => {
      const opened: string[] = [];
      let polls = 0;
      const result = await runWorkerInit(
        deps(["status=todo"], {
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: pendingGitHub as never,
          githubAppWait: {
            openUrl: async (url) => {
              opened.push(url);
            },
            watchSkip: () => ({ skipped: new Promise(() => {}), stop: () => {} }),
            sleep: async () => {},
            poll: async () => {
              polls += 1;
              return polls < 2
                ? { kind: "pending" }
                : { kind: "complete", state: verifiedState(["acme/app"]) as never };
            },
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(opened).toEqual([pairing.installUrl]);
      expect(polls).toBe(2);
      const all = logs.join("\n");
      expect(all).toContain("Press Enter to skip");
      expect(all).toContain("DevIntern GitHub App installed and verified");
      expect(all).toContain("Relay pairing stored");
    });

    test("a poll that throws is retried until the App is installed", async () => {
      let polls = 0;
      const result = await runWorkerInit(
        deps(["status=todo"], {
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: pendingGitHub as never,
          githubAppWait: {
            openUrl: async () => {},
            watchSkip: () => ({ skipped: new Promise(() => {}), stop: () => {} }),
            sleep: async () => {},
            poll: async () => {
              polls += 1;
              if (polls === 1) throw new Error("fetch failed");
              return { kind: "complete", state: verifiedState(["acme/app"]) as never };
            },
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(polls).toBe(2);
      const all = logs.join("\n");
      expect(all).toContain("Could not check the pairing (fetch failed); retrying");
      expect(all).toContain("DevIntern GitHub App installed and verified");
      expect(all).not.toContain("Relay setup failed");
    });

    test("a complete pairing that granted another repository is not reported as installed", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: pendingGitHub as never,
          detectGithubRepo: async () => "acme/app",
          githubAppWait: {
            openUrl: async () => {},
            watchSkip: () => ({ skipped: new Promise(() => {}), stop: () => {} }),
            sleep: async () => {},
            poll: async () => ({ kind: "complete", state: verifiedState(["acme/other"]) as never }),
          },
        }),
      );
      expect(result.ok).toBe(true);
      const all = logs.join("\n");
      expect(all).not.toContain("installed and verified");
      expect(all).not.toContain("Relay pairing stored");
      expect(all).toContain("The App installation did not grant: acme/app");
      expect(all).toContain(
        "Add them to the App installation, then run `devintern worker connect github` again.",
      );
    });

    test("after a skipped App wait the other GitHub repositories are not paired", async () => {
      writeFileSync(
        path.join(workspaceDir, "workspace.toml"),
        '[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "other"\nremote = "git@github.com:acme/other.git"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
      );
      const githubConnects: string[] = [];
      const result = await runWorkerInit(
        deps(["status=todo"], {
          bootstrapWorkspace: async () => ({ workspaceDir, repoName: "app" }),
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: (async (
            target: string,
            connectDeps: { repo?: string; onOutcome?: (outcome: never) => void },
          ) => {
            if (target === "github") {
              githubConnects.push(connectDeps.repo ?? "");
              connectDeps.onOutcome?.({ kind: "pending", target: "github", pairing } as never);
            }
            return 0;
          }) as never,
          detectGithubRepo: async () => "acme/app",
          githubAppWait: {
            openUrl: async () => {},
            watchSkip: () => ({ skipped: Promise.resolve(), stop: () => {} }),
            sleep: () => new Promise(() => {}),
            poll: async () => ({ kind: "pending" }),
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(githubConnects).toEqual(["acme/other"]);
      expect(logs.join("\n")).toContain("Not pairing acme/app yet: finish acme/other first");
    });

    test("a private repository paired first does not hold back the public ones", async () => {
      writeFileSync(
        path.join(workspaceDir, "workspace.toml"),
        '[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "closed"\nremote = "git@github.com:acme/closed.git"\n\n[[repos]]\nname = "open"\nremote = "git@github.com:acme/open.git"\n',
      );
      const state = {
        relayUrl: "https://relay.test",
        customerId: "cus",
        connectedAt: new Date().toISOString(),
        registrations: [],
        relayToken: "drt_x",
        githubRepositories: [{ repo: "acme/open", installationId: 1, repositoryId: 2 }],
      };
      const githubConnects: string[] = [];
      const result = await runWorkerInit(
        deps(["status=todo"], {
          bootstrapWorkspace: async () => ({ workspaceDir, repoName: "closed" }),
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: (async (
            target: string,
            connectDeps: { repo?: string; onOutcome?: (outcome: never) => void },
          ) => {
            if (target !== "github") return 0;
            githubConnects.push(connectDeps.repo ?? "");
            if (connectDeps.repo === "acme/closed") {
              const waiting = { ...pairing, repos: ["acme/closed"] };
              connectDeps.onOutcome?.({ kind: "pending", pairing: waiting } as never);
            } else {
              saveRelayState(state, workspaceDir);
            }
            return 0;
          }) as never,
          detectGithubRepo: async () => "acme/closed",
          githubAppWait: {
            openUrl: async () => {},
            watchSkip: () => ({ skipped: new Promise(() => {}), stop: () => {} }),
            sleep: async () => {},
            poll: async () => ({
              kind: "complete",
              state: { ...state, githubRepositories: [] },
            }),
            privateRepos: async (missing) => missing,
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(githubConnects).toEqual(["acme/closed", "acme/open"]);
      const all = logs.join("\n");
      expect(all).toContain('"acme/closed" needs a Solo or Team license');
      expect(all).toContain("Relay pairing stored");
      expect(all).not.toContain("Not pairing");
      expect(all).not.toContain("did not grant");
      expect(all).not.toContain("No verified GitHub App pairing was recorded");
    });

    test("an expired GitHub App pairing points at a fresh connect, not --status", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: pendingGitHub as never,
          detectGithubRepo: async () => "acme/app",
          githubAppWait: {
            openUrl: async () => {},
            watchSkip: () => ({ skipped: new Promise(() => {}), stop: () => {} }),
            sleep: async () => {},
            poll: async () => ({ kind: "expired" }),
          },
        }),
      );
      expect(result.ok).toBe(true);
      const all = logs.join("\n");
      expect(all).toContain("The GitHub App pairing expired");
      // The recorded pairing is gone, so the App step sends a fresh connect.
      expect(all).toMatch(
        /No verified GitHub App pairing was recorded\.\n\s+Run `devintern worker connect github`:/,
      );
      expect(all).not.toContain(`Approve the App at ${pairing.installUrl}`);
    });

    test("Enter skips the GitHub App wait and the App step says how to finish", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          getUser: async () => ({ id: "u1", email: "me@x.test" }),
          runRelayConnect: pendingGitHub as never,
          detectGithubRepo: async () => "acme/app",
          githubAppWait: {
            openUrl: async () => {},
            watchSkip: () => ({ skipped: Promise.resolve(), stop: () => {} }),
            sleep: () => new Promise(() => {}),
            poll: async () => ({ kind: "pending" }),
          },
        }),
      );
      expect(result.ok).toBe(true);
      const all = logs.join("\n");
      expect(all).toContain("Skipped. Finish later");
      expect(all).toContain("devintern worker connect github --status");
      expect(all).toContain("Relay pairing is not finished yet");
      expect(all).not.toContain("Run: devintern worker connect github");
      // The App step follows the relay path with the printed install address.
      expect(all).toContain("Approve the App at");
      expect(all).not.toContain("advanced no-relay mode");
      // The closing summary routes back to the same pairing, not a re-run.
      expect(all).toContain(`Approve the App at ${pairing.installUrl}`);
      expect(all).not.toContain("then re-run `devintern worker init`");
    });
  });

  test("passes the workspace to the license check (DEV-126)", async () => {
    let observedWorkspaceDir: string | undefined;
    const result = await runWorkerInit(
      deps(["status=todo"], {
        checkAutomationLicense: async (selectedWorkspaceDir) => {
          observedWorkspaceDir = selectedWorkspaceDir;
          return null;
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(observedWorkspaceDir).toBe(workspaceDir);
  });

  test("validates and adds an opt-in Sentry monitor with a protected token file", async () => {
    writeFileSync(
      path.join(workspaceDir, "workspace.toml"),
      '[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "other"\nremote = "git@github.com:acme/other.git"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
    );
    const validations: Array<{
      authToken: string;
      organization: string;
      project: string;
      baseUrl: string;
      query?: string;
    }> = [];
    const result = await runWorkerInit(
      deps(["status=todo", "y", "", "acme", "api", "environment:production", "sntrys_test"], {
        bootstrapWorkspace: async () => ({ workspaceDir, repoName: "app" }),
        validateSentry: async (options) => {
          validations.push(options);
          return 4;
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(validations).toEqual([
      {
        authToken: "sntrys_test",
        organization: "acme",
        project: "api",
        baseUrl: "https://sentry.io",
        query: "environment:production",
      },
    ]);
    const config = loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml"));
    expect(config.errorMonitors).toMatchObject([
      {
        id: "sentry-api",
        repo: "app",
        organization: "acme",
        project: "api",
        query: "environment:production",
        envFile: "env/sentry-api.env",
      },
    ]);
    const envPath = path.join(workspaceDir, "env", "sentry-api.env");
    expect(readFileSync(envPath, "utf8")).toBe("SENTRY_AUTH_TOKEN=sntrys_test\n");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).toContain("4 unresolved issue(s)");
  });

  test("does not persist Sentry configuration when validation fails", async () => {
    const result = await runWorkerInit(
      deps(["status=todo", "y", "", "acme", "api", "", "bad-token"], {
        validateSentry: async () => {
          throw new Error("Sentry rejected the auth token (HTTP 401)");
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(loadWorkspaceConfig(path.join(workspaceDir, "workspace.toml")).errorMonitors).toEqual(
      [],
    );
    expect(logs.join("\n")).toContain("Sentry setup skipped");
    expect(logs.join("\n")).toContain("No monitor or credential file was written");
  });

  test("refuses trackers without polling support", async () => {
    const result = await runWorkerInit(deps([], { ensureTracker: async () => "not-a-tracker" }));
    expect(result.ok).toBe(false);
    expect(logs.join("\n")).toContain("does not support worker polling");
  });

  test("emits started and failed events when tracker setup does not finish", async () => {
    const recorded = stubAnalytics();
    const result = await runWorkerInit(deps([], { ensureTracker: async () => null }));
    expect(result.ok).toBe(false);
    await Promise.resolve();
    expect(recorded.map((e) => e.event)).toEqual(["worker_init_started", "worker_init_failed"]);
    expect(recorded[1]?.properties).toMatchObject({ reason: "tracker_setup_incomplete" });
  });

  test("emits worker_init_failed with tracker_not_pollable for an unknown tracker", async () => {
    const recorded = stubAnalytics();
    const result = await runWorkerInit(deps([], { ensureTracker: async () => "not-a-tracker" }));
    expect(result.ok).toBe(false);
    await Promise.resolve();
    expect(recorded.map((e) => e.event)).toEqual(["worker_init_started", "worker_init_failed"]);
    expect(recorded[1]?.properties).toMatchObject({ reason: "tracker_not_pollable" });
  });

  test("emits worker_init_failed with workspace_error when the workspace write fails", async () => {
    const recorded = stubAnalytics();
    const result = await runWorkerInit(
      deps([], { bootstrapWorkspace: async () => ({ error: "cannot write workspace" }) }),
    );
    expect(result.ok).toBe(false);
    await Promise.resolve();
    expect(recorded.map((e) => e.event)).toEqual([
      "worker_init_started",
      "setup_step",
      "worker_init_failed",
    ]);
    expect(recorded[2]?.properties).toMatchObject({ reason: "workspace_error" });
  });

  test("emits started and completed events with per-step outcomes", async () => {
    const recorded = stubAnalytics();
    const result = await runWorkerInit(deps(["status=todo"]));
    expect(result.ok).toBe(true);
    await Promise.resolve();
    expect(recorded.map((e) => e.event)).toEqual([
      "worker_init_started",
      "setup_step",
      "setup_step", // sign-in started
      "setup_step", // sign-in skipped
      "setup_step",
      "worker_init_completed",
    ]);
    expect(recorded[5]?.properties).toMatchObject({
      tracker: "markdown",
      relay_connect: "skipped",
      service_install: "declined",
      github_app: "unavailable",
    });
  });

  test("connects signed-in users and stores relay state in the workspace", async () => {
    const calls: Array<{ workspaceDir: string; trackerType: string }> = [];
    const result = await runWorkerInit(
      deps(["status=todo", "n", "", "n"], {
        getUser: async () => ({ id: "user-1", email: "dev@example.com" }),
        connectRelay: async ({ workspaceDir: dir, trackerType }) => {
          calls.push({ workspaceDir: dir, trackerType });
          return true;
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(calls).toEqual([{ workspaceDir, trackerType: "markdown" }]);
    expect(logs.join("\n")).toContain("Relay pairing stored");
  });

  test("default relay onboarding connects GitHub and GitLab workspace repositories", async () => {
    writeFileSync(
      path.join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "markdown"

[[repos]]
name = "github-app"
remote = "git@github.com:acme/app.git"

[[repos]]
name = "gitlab-app"
remote = "git@gitlab.com:acme/platform.git"
[repos.env]
GITLAB_WEBHOOK_ADMIN_TOKEN = "admin"
`,
    );
    const calls: Array<{ target: string; repo?: string; projectPath?: string }> = [];

    const result = await runWorkerInit(
      deps(["status=todo", "n", "", "n"], {
        getUser: async () => ({ id: "user-1", email: "dev@example.com" }),
        runRelayConnect: async (target, connectDeps) => {
          calls.push({
            target,
            repo: connectDeps.repo,
            projectPath: connectDeps.gitlabProject?.projectPath,
          });
          return 0;
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      { target: "github", repo: "acme/app", projectPath: undefined },
      { target: "gitlab", repo: undefined, projectPath: "acme/platform" },
    ]);
    expect(logs.join("\n")).toContain("Relay pairing stored");
  });

  test("GitLab projects left to polling do not count as a stored pairing", async () => {
    writeFileSync(
      path.join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "markdown"

[[repos]]
name = "gitlab-app"
remote = "git@gitlab.com:acme/platform.git"
[repos.env]
GITLAB_WEBHOOK_ADMIN_TOKEN = "admin"
`,
    );

    const result = await runWorkerInit(
      deps(["status=todo", "n", "", "n"], {
        getUser: async () => ({ id: "user-1", email: "dev@example.com" }),
        runRelayConnect: async (_target, connectDeps) => {
          connectDeps.onLeftOut?.();
          return 0;
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(logs.join("\n")).toContain("GitLab projects use polling");
    expect(logs.join("\n")).not.toContain("Relay pairing stored");
    expect(logs.join("\n")).not.toContain("Some relay sources did not connect");
  });

  describe("GitHub App step", () => {
    const relayDeps = {
      getUser: async () => ({ id: "user-1", email: "dev@example.com" }),
      connectRelay: async () => true,
    };
    const savedAppEnv = {
      appId: process.env.GITHUB_APP_ID,
      keyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH,
      keyBase64: process.env.GITHUB_APP_PRIVATE_KEY_BASE64,
    };

    beforeEach(() => {
      delete process.env.GITHUB_APP_ID;
      delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
      delete process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
    });

    afterEach(() => {
      if (savedAppEnv.appId === undefined) delete process.env.GITHUB_APP_ID;
      else process.env.GITHUB_APP_ID = savedAppEnv.appId;
      if (savedAppEnv.keyPath === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
      else process.env.GITHUB_APP_PRIVATE_KEY_PATH = savedAppEnv.keyPath;
      if (savedAppEnv.keyBase64 === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
      else process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = savedAppEnv.keyBase64;
    });

    test("skips silently when no GitHub remote is detected", async () => {
      const result = await runWorkerInit(deps(["status=todo", "n"]));
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).toContain("No GitHub remote detected; skipping the GitHub App step");
      expect(loadGitHubAppRecord(workspaceDir)).toBeNull();
    });

    test("an unverified repository points to the relay pairing command", async () => {
      const result = await runWorkerInit(
        deps(["status=todo", "n", "", "n"], {
          ...relayDeps,
          detectGithubRepo: async () => "acme/web",
        }),
      );
      expect(result.ok).toBe(true);
      const all = logs.join("\n");
      expect(all).toContain("No verified GitHub App pairing was recorded");
      expect(all).toContain("devintern worker connect github");
      expect(all).toContain("GitHub App events are not enabled:");
      expect(loadGitHubAppRecord(workspaceDir)).toBeNull();
    });

    test("does not trust a legacy press-Enter marker without verified GitHub ids", async () => {
      saveGitHubAppRecord({ repo: "acme/web", enabled: true }, workspaceDir);
      const result = await runWorkerInit(
        deps(["status=todo", "n", "", "n"], {
          ...relayDeps,
          detectGithubRepo: async () => "acme/web",
        }),
      );
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).toContain("No verified GitHub App pairing was recorded");
    });

    test("recognizes a verified relay pairing without another confirmation prompt", async () => {
      saveGitHubAppRecord(
        {
          repo: "acme/web",
          enabled: true,
          connectedAt: "2026-08-01T00:00:00.000Z",
          installationId: 7001,
          repositoryId: 9001,
        },
        workspaceDir,
      );
      const result = await runWorkerInit(
        deps(["status=todo", "n", "", "n"], {
          ...relayDeps,
          detectGithubRepo: async () => "acme/web",
        }),
      );
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).toContain("GitHub App already verified for acme/web");
      expect(logs.join("\n")).not.toContain("GitHub App events are not enabled:");
    });

    test("custom App credentials are recognized only on the no-relay path", async () => {
      process.env.GITHUB_APP_ID = "123456";
      process.env.GITHUB_APP_PRIVATE_KEY_PATH = "/tmp/key.pem";
      const result = await runWorkerInit(
        deps(["status=todo", "n", "n"], {
          noRelay: true,
          detectGithubRepo: async () => "acme/web",
        }),
      );
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).toContain("advanced no-relay mode");
      expect(logs.join("\n")).toContain(
        "Customer-owned GitHub App credentials found in the environment",
      );
    });
  });

  test("declining writes the Linux definition into the workspace with manual steps", async () => {
    const files = new Map<string, string>();
    const result = await runWorkerInit(
      deps(["status=todo", "n", "n", "n"], {
        platform: "linux",
        execPath: "/usr/local/bin/devintern",
        runtimePath: "/opt/bun/bin/bun",
        environmentPath: "/opt/bun/bin:/usr/bin",
        writeFile: (file, content) => files.set(file, content),
      }),
    );
    expect(result.ok).toBe(true);
    const unit = files.get(path.join(workspaceDir, "devintern-worker.service"));
    expect(unit).toContain("WorkingDirectory=" + workspaceDir);
    expect(unit).toContain("ExecStart=/opt/bun/bin/bun /usr/local/bin/devintern worker");
    expect(unit).toContain('Environment="PATH=/opt/bun/bin:/usr/bin"');
    expect(unit).toContain("WantedBy=default.target");
    const all = logs.join("\n");
    expect(all).toContain("systemctl --user enable --now devintern-worker");
    expect(all).toContain("loginctl enable-linger");
  });

  test("declining writes the macOS definition into the workspace with manual steps", async () => {
    const files = new Map<string, string>();
    const result = await runWorkerInit(
      deps(["status=todo", "n", "n", "n"], {
        platform: "darwin",
        execPath: "/usr/local/bin/devintern",
        writeFile: (file, content) => files.set(file, content),
      }),
    );
    expect(result.ok).toBe(true);
    const plist = files.get(path.join(workspaceDir, "com.devintern.worker.plist"));
    expect(plist).toContain("<string>/usr/local/bin/devintern</string>");
    expect(plist).toContain(`<string>${workspaceDir}</string>`);
    expect(logs.join("\n")).toContain("launchctl bootstrap gui/$(id -u)");
  });

  test("unknown platforms keep terminal guidance and write nothing", async () => {
    const result = await runWorkerInit(deps(["status=todo", "n"], { platform: "win32" }));
    expect(result.ok).toBe(true);
    expect(logs.join("\n")).toContain("No generated service definition for win32");
  });

  test("--no-service skips the offer without prompting or writing files", async () => {
    const run = async (command: string) => {
      throw new Error(`unexpected command: ${command}`);
    };
    const result = await runWorkerInit(
      deps(["status=todo", "n"], { platform: "linux", noService: true, run }),
    );
    expect(result.ok).toBe(true);
    expect(logs.join("\n")).toContain("--no-service");
    expect(logs.join("\n")).not.toContain("Install and start the background service");
  });

  test("accepting installs and starts the systemd user unit on Linux", async () => {
    const commands: string[][] = [];
    let enabled = false;
    const result = await runWorkerInit(
      deps(["status=todo", "n", ""], {
        platform: "linux",
        execPath: "/usr/local/bin/devintern",
        runtimePath: "/opt/bun/bin/bun",
        environmentPath: "/opt/bun/bin:/usr/bin",
        homedir: tempDir,
        run: async (command, args) => {
          commands.push([command, ...args]);
          if (args.includes("is-active")) {
            return { status: enabled ? 0 : 3, stdout: enabled ? "active" : "inactive", stderr: "" };
          }
          if (args.includes("is-enabled")) {
            return {
              status: enabled ? 0 : 1,
              stdout: enabled ? "enabled" : "disabled",
              stderr: "",
            };
          }
          if (args.includes("enable")) {
            enabled = true;
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    );
    expect(result.ok).toBe(true);
    const unitPath = path.join(tempDir, ".config", "systemd", "user", "devintern-worker.service");
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain(`WorkingDirectory=${workspaceDir}`);
    expect(unit).toContain("ExecStart=/opt/bun/bin/bun /usr/local/bin/devintern worker");
    expect(unit).not.toContain("StandardOutput=");
    expect(commands).toContainEqual(["systemctl", "--user", "daemon-reload"]);
    expect(commands).toContainEqual(["systemctl", "--user", "enable", "--now", "devintern-worker"]);
    const all = logs.join("\n");
    expect(all).toContain("devintern-worker service installed; waiting for the worker to start");
    expect(all).toContain("✅ The worker is running (pid 4242).");
    expect(all).toContain("http://localhost:4400");
    // Lingering names the user: without one, loginctl needs a login session.
    expect(commands).toContainEqual(["loginctl", "enable-linger", loginName()]);
    expect(all).toContain("User lingering is on");
    expect(all).toContain("already running as your user service");
  });

  test("an automatic install failure cleans up and falls back to manual steps", async () => {
    const result = await runWorkerInit(
      deps(["status=todo", "n", ""], {
        platform: "linux",
        execPath: "/usr/local/bin/devintern",
        homedir: tempDir,
        run: async (_command, args) =>
          args.includes("daemon-reload")
            ? {
                status: 1,
                stdout: "",
                stderr: "System has not been booted with systemd as init system (PID 1).",
              }
            : { status: 3, stdout: "inactive", stderr: "" },
      }),
    );
    expect(result.ok).toBe(true);
    const unitPath = path.join(tempDir, ".config", "systemd", "user", "devintern-worker.service");
    expect(existsSync(unitPath)).toBe(false);
    const all = logs.join("\n");
    expect(all).toContain("System has not been booted with systemd");
    expect(all).toContain("Nothing was left half-installed");
    expect(all).toContain("systemctl --user enable --now devintern-worker");
  });

  test("an installed service is offered an update and restarted instead", async () => {
    const unitDir = path.join(tempDir, ".config", "systemd", "user");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      path.join(unitDir, "devintern-worker.service"),
      "# Managed by devintern worker init\n[Service]\nWorkingDirectory=/old\n",
      "utf8",
    );
    const commands: string[][] = [];
    const result = await runWorkerInit(
      deps(["status=todo", "n", ""], {
        platform: "linux",
        execPath: "/usr/local/bin/devintern",
        homedir: tempDir,
        run: async (command, args) => {
          commands.push([command, ...args]);
          if (args.includes("is-enabled")) {
            return { status: 0, stdout: "enabled", stderr: "" };
          }
          return { status: 0, stdout: "active", stderr: "" };
        },
      }),
    );
    expect(result.ok).toBe(true);
    const unit = readFileSync(path.join(unitDir, "devintern-worker.service"), "utf8");
    expect(unit).toContain(`WorkingDirectory=${workspaceDir}`);
    expect(commands).toContainEqual(["systemctl", "--user", "restart", "devintern-worker"]);
    expect(commands).not.toContainEqual([
      "systemctl",
      "--user",
      "enable",
      "--now",
      "devintern-worker",
    ]);
    const all = logs.join("\n");
    expect(all).toContain("devintern-worker service updated and restarted");
    expect(all).not.toContain("service installed;");
  });

  test("a custom installed service is preserved and gets manual comparison steps", async () => {
    const unitDir = path.join(tempDir, ".config", "systemd", "user");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      path.join(unitDir, "devintern-worker.service"),
      "[Service]\nWorkingDirectory=/old\n",
      "utf8",
    );
    const commands: string[][] = [];
    const result = await runWorkerInit(
      deps(["status=todo", "n", "n"], {
        platform: "linux",
        execPath: "/usr/local/bin/devintern",
        homedir: tempDir,
        run: async (command, args) => {
          commands.push([command, ...args]);
          return { status: 0, stdout: "active", stderr: "" };
        },
      }),
    );
    expect(result.ok).toBe(true);
    // Only the read-only detection ran; no install or restart commands fired.
    expect(commands.every((c) => c.includes("is-active"))).toBe(true);
    expect(readFileSync(path.join(unitDir, "devintern-worker.service"), "utf8")).toContain(
      "WorkingDirectory=/old",
    );
    expect(logs.join("\n")).toContain("custom settings and will not be overwritten");
    expect(logs.join("\n")).toContain("already running as your user service");
    expect(logs.join("\n")).toContain("systemctl --user enable --now devintern-worker");
  });

  describe("sample first task once the worker runs", () => {
    /** A custom unit the wizard keeps and reports running (no install commands). */
    function runningServiceDeps(
      answerSample: string,
      firstTask: NonNullable<Parameters<typeof runWorkerInit>[0]>["firstTask"],
    ) {
      const unitDir = path.join(tempDir, ".config", "systemd", "user");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(path.join(unitDir, "devintern-worker.service"), "[Service]\n", "utf8");
      const base = deps(["status=todo", "n", "n"], {
        platform: "linux",
        homedir: tempDir,
        run: async () => ({ status: 0, stdout: "active", stderr: "" }),
        firstTask,
      });
      const questions: string[] = [];
      return {
        questions,
        deps: {
          ...base,
          prompt: async (question: string) => {
            questions.push(question);
            return question.includes("so you can watch the first run")
              ? answerSample
              : base.prompt(question);
          },
        },
      };
    }

    test("declining creates nothing", async () => {
      let created = 0;
      const { deps: wizardDeps, questions } = runningServiceDeps("n", {
        sampleTicketOps: () => ({
          location: "tasks",
          noun: "task file",
          create: async () => {
            created++;
            return { key: "x" };
          },
        }),
        findRun: () => {
          throw new Error("must not wait after declining");
        },
      });
      const result = await runWorkerInit(wizardDeps);
      expect(result.ok).toBe(true);
      expect(questions.some((q) => q.includes("Write a sample task file to tasks"))).toBe(true);
      expect(created).toBe(0);
      expect(logs.join("\n")).toContain("No sample created.");
    });

    test("accepting creates the sample and shows its run starting", async () => {
      const { deps: wizardDeps } = runningServiceDeps("y", {
        sampleTicketOps: () => ({
          location: "tasks",
          noun: "task file",
          create: async (match) => {
            expect(match.fields).toEqual({ status: "todo" });
            return { key: "devintern-sample-first-task" };
          },
        }),
        findRun: () => ({ id: 9, status: "in_progress" }),
      });
      await runWorkerInit(wizardDeps);
      expect(logs.join("\n")).toContain("The worker started devintern-sample-first-task (run #9).");
    });

    test("not offered when tasks already match the query", async () => {
      const { deps: wizardDeps, questions } = runningServiceDeps("y", {
        sampleTicketOps: () => {
          throw new Error("must not offer a sample");
        },
      });
      await runWorkerInit({
        ...wizardDeps,
        collectReadiness: async () => [
          { id: "query", label: "Task query", status: "ok", matches: 2 },
        ],
      });
      expect(questions.some((q) => q.includes("so you can watch the first run"))).toBe(false);
      expect(logs.join("\n")).toContain("2 tasks match your query; the worker picks them up.");
    });

    test.each([
      { matches: 0, sample: true },
      { matches: 2, sample: false },
      { matches: undefined, sample: true },
    ])("next steps with $matches matches list the sample: $sample", async ({ matches, sample }) => {
      await runWorkerInit(
        deps(["status=todo", "n", "n", "n"], {
          noService: true,
          collectReadiness: async () => [
            { id: "query", label: "Task query", status: "ok", matches },
          ],
        }),
      );
      const output = logs.join("\n");
      expect(output.includes("try a sample task:")).toBe(sample);
      expect(output.includes("2 tasks match your query; the worker starts on them")).toBe(!sample);
    });

    test("not offered when the worker is not running", async () => {
      const result = await runWorkerInit(
        deps(["status=todo", "n", "n", "n"], {
          noService: true,
          firstTask: {
            sampleTicketOps: () => {
              throw new Error("must not offer a sample");
            },
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).not.toContain("so you can watch the first run");
    });
  });

  test("accepting installs and bootstraps the launchd agent on macOS", async () => {
    const commands: string[][] = [];
    const plistPath = path.join(tempDir, "Library", "LaunchAgents", "com.devintern.worker.plist");
    const result = await runWorkerInit(
      deps(["status=todo", "n", ""], {
        platform: "darwin",
        execPath: "/usr/local/bin/devintern",
        homedir: tempDir,
        uid: 501,
        run: async (command, args) => {
          commands.push([command, ...args]);
          // launchd reports the label as absent until the agent file exists.
          if (args[0] === "print" && !existsSync(plistPath)) {
            return { status: 1, stdout: "", stderr: "Could not find service" };
          }
          return {
            status: 0,
            stdout: args[0] === "print" ? "state = running" : "",
            stderr: "",
          };
        },
      }),
    );
    expect(result.ok).toBe(true);
    const plist = readFileSync(plistPath, "utf8");
    expect(plist).toContain("<string>/usr/local/bin/devintern</string>");
    expect(plist).toContain(`<string>${workspaceDir}</string>`);
    expect(commands).toEqual([
      ["launchctl", "print", "gui/501/com.devintern.worker"],
      ["launchctl", "bootstrap", "gui/501", plistPath],
    ]);
    expect(logs.join("\n")).toContain("devintern-worker service installed; waiting");
    expect(logs.join("\n")).toContain("✅ The worker is running");
  });

  describe("honest service step", () => {
    /** systemd fake: enable flips is-active/is-enabled; loginctl is scriptable. */
    function systemdRun(commands: string[][], loginctl?: (args: string[]) => RunResult) {
      let enabled = false;
      return async (command: string, args: string[]): Promise<RunResult> => {
        commands.push([command, ...args]);
        if (command === "loginctl" && loginctl) return loginctl(args);
        if (args.includes("is-active") || args.includes("is-enabled")) {
          return { status: enabled ? 0 : 3, stdout: "", stderr: "" };
        }
        if (args.includes("enable")) enabled = true;
        return { status: 0, stdout: "", stderr: "" };
      };
    }
    type RunResult = { status: number; stdout: string; stderr: string };

    test("readiness blockers keep the service from being installed", async () => {
      const commands: string[][] = [];
      const questions: string[] = [];
      const answers = ["status=todo"];
      const result = await runWorkerInit(
        deps([], {
          prompt: async (question) => {
            questions.push(question);
            return answers.shift() ?? "n";
          },
          run: systemdRun(commands),
          collectReadiness: async () => [
            {
              id: "entitlement",
              label: "Automation entitlement",
              status: "action",
              detail: "Not started",
              hint: "Run `devintern worker login github`",
            },
          ],
        }),
      );
      expect(result).toEqual({ ok: true, ready: false, signInOnly: true });
      expect(questions.some((question) => question.includes("background service"))).toBe(false);
      expect(commands.some((command) => command.includes("enable"))).toBe(false);
      const all = logs.join("\n");
      // The service is the last numbered step, not a step of its own.
      expect(all).not.toContain("Background service");
      expect(all).toMatch(
        /2\. Start the worker as a background service: `\S+ devintern worker service install`/,
      );
    });

    test("a failed check keeps the service step, after the readiness block", async () => {
      const commands: string[][] = [];
      await runWorkerInit(
        deps(["status=todo"], {
          run: systemdRun(commands),
          collectReadiness: async () => [
            { id: "config", label: "Workspace config", status: "fail", hint: "Fix it" },
          ],
        }),
      );
      const all = logs.join("\n");
      expect(all.indexOf("Readiness (the same checks")).toBeLessThan(
        all.indexOf("Background service"),
      );
      expect(all).toContain("Not installed yet: the worker would not start");
      expect(commands.some((command) => command.includes("enable"))).toBe(false);
    });

    test("a worker that fails to start is reported, not called running", async () => {
      const commands: string[][] = [];
      const result = await runWorkerInit(
        deps(["status=todo", "n", ""], {
          execPath: "/usr/local/bin/devintern",
          run: systemdRun(commands),
          verifyServiceStart: async () => ({
            state: "failed" as const,
            reason: "License check failed: Run `devintern worker login` to start your Pilot",
            permanent: true,
            logLines: ["❌ License check failed"],
          }),
        }),
      );
      expect(result.ok).toBe(true);
      const all = logs.join("\n");
      expect(all).toContain("❌ The worker did not start: License check failed");
      expect(all).toContain("The service will not retry on its own");
      expect(all).toContain("devintern worker service restart");
      expect(all).not.toContain("The worker is running");
      expect(all).not.toContain("already running as your user service");
      expect(all).not.toContain("🎉");
    });

    test("a lingering failure names the root command and the consequence", async () => {
      const commands: string[][] = [];
      const user = loginName();
      await runWorkerInit(
        deps(["status=todo", "n", ""], {
          run: systemdRun(commands, (args) =>
            args[0] === "show-user"
              ? { status: 0, stdout: "no\n", stderr: "" }
              : { status: 1, stdout: "", stderr: "Access denied" },
          ),
        }),
      );
      expect(commands).toContainEqual([
        "loginctl",
        "show-user",
        user,
        "--property=Linger",
        "--value",
      ]);
      const all = logs.join("\n");
      expect(all).toContain(`could not enable lingering for ${user} (Access denied)`);
      expect(all).toContain("stops when you log out and does not start at boot");
      expect(all).toContain(`sudo loginctl enable-linger ${user}`);
    });
  });

  describe("onboarding recovery and closing summary", () => {
    const configPath = () => path.join(workspaceDir, "workspace.toml");
    const jiraTemplate =
      '[defaults]\ntracker = "jira"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n';

    test("a new workspace records the chosen tracker before the query prompt", async () => {
      writeFileSync(configPath(), jiraTemplate);
      const run = runWorkerInit(
        deps([], {
          bootstrapWorkspace: async () => ({ workspaceDir, created: true }),
          prompt: async (question) => {
            if (question.startsWith("Ready-tasks query")) throw stdinClosedError();
            return "n";
          },
        }),
      );
      const error = await run.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(isPromptAbort(error)).toBe(true);
      expect(loadWorkspaceConfig(configPath()).defaults.tracker).toBe("markdown");
    });

    test("a re-run finishes a workspace an earlier run left without a query", async () => {
      writeFileSync(configPath(), jiraTemplate);
      const result = await runWorkerInit(
        deps(["status=todo"], {
          bootstrapWorkspace: async () => ({ workspaceDir, created: false }),
        }),
      );
      expect(result.ok).toBe(true);
      const config = loadWorkspaceConfig(configPath());
      expect(config.defaults.tracker).toBe("markdown");
      expect(config.defaults.taskQuery).toBe("status=todo");
      expect(logs.join("\n")).toContain("Finishing an earlier setup");
    });

    test("a configured workspace with another tracker is still refused", async () => {
      writeFileSync(
        configPath(),
        jiraTemplate.replace('tracker = "jira"', 'tracker = "jira"\ntask_query = "project = APP"'),
      );
      const result = await runWorkerInit(
        deps(["status=todo"], {
          bootstrapWorkspace: async () => ({ workspaceDir, created: false }),
        }),
      );
      expect(result.ok).toBe(false);
      expect(logs.join("\n")).toContain("This workspace uses jira");
      expect(loadWorkspaceConfig(configPath()).defaults.tracker).toBe("jira");
    });

    test("a re-run offers the saved query and Enter keeps it", async () => {
      writeFileSync(
        configPath(),
        '[defaults]\ntracker = "markdown"\ntask_query = "status=ready"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
      );
      const questions: string[] = [];
      const answers = [""];
      const result = await runWorkerInit(
        deps([], {
          prompt: async (question) => {
            questions.push(question);
            return answers.shift() ?? "n";
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions).toContain("Ready-tasks query [status=ready]: ");
      expect(loadWorkspaceConfig(configPath()).defaults.taskQuery).toBe("status=ready");
    });

    test("yes/no prompts re-ask on an unknown answer instead of guessing", async () => {
      const result = await runWorkerInit(
        deps(["status=todo", "sure", "y", "", "acme", "api", "", "tok"], {
          bootstrapWorkspace: async () => ({ workspaceDir, repoName: "app" }),
          validateSentry: async () => 0,
        }),
      );
      expect(result.ok).toBe(true);
      expect(logs.join("\n")).toContain("Enter y or n.");
      expect(loadWorkspaceConfig(configPath()).errorMonitors).toHaveLength(1);
    });

    test("the Sentry token is read with the hidden-input prompt", async () => {
      const secretQuestions: string[] = [];
      const result = await runWorkerInit(
        deps(["status=todo", "y", "", "acme", "api", ""], {
          bootstrapWorkspace: async () => ({ workspaceDir, repoName: "app" }),
          validateSentry: async () => 0,
          promptSecret: async (question) => {
            secretQuestions.push(question);
            return "sntrys_hidden";
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(secretQuestions).toEqual(["Sentry auth token (input hidden): "]);
    });

    test("no service offer without a systemd user session; foreground guidance instead", async () => {
      const questions: string[] = [];
      const answers = ["status=todo"];
      const result = await runWorkerInit(
        deps([], {
          prompt: async (question) => {
            questions.push(question);
            return answers.shift() ?? "n";
          },
          checkServiceManager: async () => ({
            available: false as const,
            reason: "systemctl is not installed",
          }),
          installService: async () => {
            throw new Error("must not install");
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(questions.some((question) => question.includes("background service"))).toBe(false);
      const all = logs.join("\n");
      expect(all).toContain(
        "A background service is not available here: systemctl is not installed.",
      );
      expect(all).toContain("Run the worker in the foreground instead: `devintern worker`");
      expect(existsSync(path.join(workspaceDir, "devintern-worker.service"))).toBe(false);
    });

    test("ends with the doctor checks and says not ready when one fails", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          collectReadiness: async () => [
            { id: "config", label: "Workspace config", status: "ok", detail: "1 repo" },
            {
              id: "harness",
              label: "Agent harness",
              status: "fail",
              detail: "claude not found",
              hint: "Install the agent CLI",
            },
          ],
        }),
      );
      expect(result).toEqual({ ok: true, ready: false, signInOnly: false });
      const all = logs.join("\n");
      expect(all).toContain("Readiness (the same checks as `devintern worker doctor`)");
      expect(all).toContain("❌ Agent harness — claude not found");
      expect(all).toContain("the worker is not ready yet");
      expect(all).toContain("1. Agent harness: Install the agent CLI");
      expect(all).not.toContain("🎉");
    });

    test("says ready only when every check passes", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          collectReadiness: async () => [
            { id: "config", label: "Workspace config", status: "ok", detail: "1 repo" },
          ],
        }),
      );
      expect(result).toEqual({ ok: true, ready: true, signInOnly: false });
      expect(logs.join("\n")).toContain("🎉 Worker setup complete — the worker is ready.");
    });

    test("a license problem alone is enough to say not ready", async () => {
      const result = await runWorkerInit(
        deps(["status=todo", "n", "n"], {
          checkAutomationLicense: async () => "No automation license found.",
        }),
      );
      expect(result.ready).toBe(false);
      const all = logs.join("\n");
      expect(all).toMatch(/1\. Sign in: run `devintern worker login --workspace \S+ github`/);
      expect(all).toContain("14-day free Worker Pilot, no card required");
      expect(all).not.toContain("🎉");
    });

    test("when signing in is the only step left, the closing line says so", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          collectReadiness: async () => [
            { id: "config", label: "Workspace config", status: "ok", detail: "1 repo" },
            {
              id: "entitlement",
              label: "Automation entitlement",
              status: "action",
              detail:
                "Not started: sign in to begin your 14-day free Worker Pilot, no card required",
              hint: "Run `devintern worker login github`",
            },
          ],
        }),
      );
      expect(result).toEqual({ ok: true, ready: false, signInOnly: true });
      const all = logs.join("\n");
      expect(all).toContain(
        "👉 Worker setup saved. One step left: sign in to begin your 14-day free Worker Pilot, no card required.",
      );
      expect(all).toMatch(/1\. Sign in: `devintern worker login --workspace \S+ github`/);
      expect(all).toContain("1 of 2 checks passed. Details: `devintern worker doctor");
      expect(all).not.toContain("Workspace config — 1 repo");
      expect(all).not.toContain("Automation entitlement");
      expect(all).not.toContain("not ready yet");
    });

    const signInCheck: ReadinessCheck = {
      id: "entitlement",
      label: "Automation entitlement",
      status: "action",
      detail: "Not started",
      hint: "Run `devintern worker login github`",
    };

    test("warnings and failures stay in full next to the folded checks", async () => {
      const result = await runWorkerInit(
        deps(["status=todo"], {
          collectReadiness: async () => [
            { id: "config", label: "Workspace config", status: "ok", detail: "1 repo" },
            signInCheck,
            {
              id: "dashboard-port",
              label: "Dashboard port",
              status: "warn",
              detail: "4400 is in use",
              hint: "Stop the process holding the port",
            },
            {
              id: "harness",
              label: "Agent harness",
              status: "fail",
              detail: "claude not found",
              hint: "Install the agent CLI",
            },
          ],
        }),
      );
      expect(result).toEqual({ ok: true, ready: false, signInOnly: false });
      const all = logs.join("\n");
      expect(all).toContain("1 of 4 checks passed.");
      expect(all).toMatch(
        /Dashboard port — 4400 is in use\n\s+💡 Stop the process holding the port/,
      );
      expect(all).toMatch(/❌ Agent harness — claude not found\n\s+💡 Install the agent CLI/);
      expect(all).toContain("the worker is not ready yet. Next steps:");
      expect(all).toContain("Agent harness: Install the agent CLI");
      expect(all).toContain("Check again with `devintern worker doctor`");
    });

    test("--no-relay keeps the customer-owned App guidance and signs in without the relay", async () => {
      const guidance = /customer-owned GitHub App|air-gapped|advanced no-relay mode/;
      const run = async (noRelay: boolean) => {
        logs = [];
        await runWorkerInit(
          deps(["status=todo"], {
            noRelay,
            checkAutomationLicense: async () => "No automation license found.",
            signIn: async () => {
              throw new LoginSkippedError();
            },
            detectGithubRepo: async () => "acme/web",
            collectReadiness: async () => [signInCheck],
          }),
        );
        return logs.join("\n");
      };
      expect(await run(false)).not.toMatch(guidance);
      const without = await run(true);
      expect(without).toMatch(guidance);
      expect(without).toMatch(/1\. Sign in: `devintern worker login \S+ \S+ github --no-relay`/);
    });
  });

  test("finds tracker config from a repository subdirectory", async () => {
    mkdirSync(path.join(tempDir, ".git"));
    const subdir = path.join(tempDir, "packages", "app");
    mkdirSync(subdir, { recursive: true });
    const result = await runWorkerInit(
      deps(["status=todo"], {
        cwd: subdir,
        ensureTracker: undefined,
      }),
    );
    expect(result.ok).toBe(true);
  });

  describe("tracker from [defaults].tracker (non-interactive init output)", () => {
    const savedGithubToken = process.env.GITHUB_TOKEN;
    const savedGithubRepo = process.env.GITHUB_REPO;

    const log = (m: string) => logs.push(m);

    beforeEach(() => {
      // No legacy checkout .env and no TASK_TRACKER anywhere.
      rmSync(path.join(tempDir, ".devintern-code"), { recursive: true, force: true });
      delete process.env.TASK_TRACKER;
      delete process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_REPO;
      writeFileSync(
        path.join(workspaceDir, "workspace.toml"),
        '[defaults]\ntracker = "github"\ntask_query = "label:ready"\n',
      );
    });

    afterEach(() => {
      if (savedGithubToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedGithubToken;
      if (savedGithubRepo === undefined) delete process.env.GITHUB_REPO;
      else process.env.GITHUB_REPO = savedGithubRepo;
    });

    test("reuses the tracker when credentials are present", async () => {
      writeFileSync(
        path.join(workspaceDir, ".env"),
        "GITHUB_TOKEN=ghp_test\nGITHUB_REPO=acme/app\n",
      );
      const tracker = await defaultEnsureTracker(
        tempDir,
        async () => "n",
        async () => "",
        log,
        { githubCliToken: () => null },
      );
      expect(tracker).toBe("github");
      const all = logs.join("\n");
      expect(all).toContain("Using github from");
      expect(all).not.toContain("No tracker config yet");
    });

    test("asks as before when credentials are missing", async () => {
      writeFileSync(path.join(workspaceDir, ".env"), "GITHUB_TOKEN=ghp_test\n");
      const stop = async (): Promise<string> => {
        throw new Error("tracker prompt reached");
      };
      await expect(
        defaultEnsureTracker(tempDir, stop, stop, log, { githubCliToken: () => null }),
      ).rejects.toThrow("tracker prompt reached");
      const all = logs.join("\n");
      expect(all).toContain("No tracker config yet");
      expect(all).not.toContain("Using github from");
    });

    test("persists a shell-only GITHUB_TOKEN to the workspace .env", async () => {
      process.env.GITHUB_TOKEN = "ghp_shell_only";
      process.env.GITHUB_REPO = "acme/app";
      const result = await runWorkerInit(
        deps([], {
          ensureTracker: undefined,
          githubCliToken: () => null,
          prompt: async (question: string) => (question.startsWith("Ready-tasks") ? "" : "n"),
        }),
      );
      expect(result.ok).toBe(true);
      expect(readFileSync(path.join(workspaceDir, ".env"), "utf8")).toContain(
        "GITHUB_TOKEN=ghp_shell_only",
      );
    });

    test("offers the signed-in gh token when an existing workspace lost its GITHUB_TOKEN", async () => {
      // TASK_TRACKER in the shared .env makes the tracker step return early,
      // so it never sees the missing token.
      writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=github\n", { mode: 0o600 });
      const questions: string[] = [];
      const result = await runWorkerInit(
        deps([], {
          ensureTracker: undefined,
          githubCliToken: () => ({ token: "gho_available", account: "octocat" }),
          githubTokenProbe: async () => {},
          prompt: async (question: string) => {
            questions.push(question);
            if (question.startsWith("Ready-tasks") || question.startsWith("Use your GitHub CLI")) {
              return "";
            }
            return "n";
          },
        }),
      );
      expect(result.ok).toBe(true);
      expect(
        questions.some((question) =>
          question.startsWith("Use your GitHub CLI token (account octocat"),
        ),
      ).toBe(true);
      expect(
        questions.some((question) => question.startsWith("GitHub personal access token")),
      ).toBe(false);
      expect(readFileSync(path.join(workspaceDir, ".env"), "utf8")).toContain(
        "GITHUB_TOKEN=gho_available",
      );
    });
  });
});

test("worker setup copies an existing project session without replacing workspace sign-in", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-session-copy-"));
  try {
    const project = path.join(root, "project");
    const workspace = path.join(root, "workspace");
    mkdirSync(path.join(project, ".devintern-code"), { recursive: true });
    writeFileSync(path.join(project, ".devintern-code", ".auth-session.json"), "project-session");
    expect(copyProjectSessionToWorkspace(project, workspace)).toBe(true);
    const target = path.join(workspace, "state", "code", ".auth-session.json");
    expect(readFileSync(target, "utf8")).toBe("project-session");
    expect(statSync(target).mode & 0o777).toBe(0o600);
    writeFileSync(target, "workspace-session");
    expect(copyProjectSessionToWorkspace(project, workspace)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("workspace-session");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("workerAuthSessionPath (DEV-126)", () => {
  test("resolves to the workspace's code state directory", () => {
    const workspaceDir = path.join(tmpdir(), "worker-auth-ws");
    expect(workerAuthSessionPath("/imported/repo", workspaceDir)).toBe(
      path.join(workspaceDir, "state", "code", ".auth-session.json"),
    );
  });

  test("falls back to the project config dir before the workspace exists", () => {
    expect(workerAuthSessionPath("/imported/repo")).toBe(
      path.join("/imported/repo", ".devintern-code", ".auth-session.json"),
    );
  });
});
