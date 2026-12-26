/** The automation suggestions that close `devintern worker init`. */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { setOpportunityStatus } from "../src/lib/advisor/opportunities";
import { describeSchedule } from "../src/lib/automation/schedule-text";
import { promptInterruptedError } from "../src/lib/cli/prompt-abort";
import { runWorkerInit } from "../src/lib/init/worker-init";
import { runNonInteractiveWorkerInit } from "../src/lib/init/worker-init-noninteractive";
import {
  ANALYTICS_CONFIG_DIR_ENV,
  setAnalyticsCaptureForTests,
} from "../src/lib/observability/analytics";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import { workspaceDbPath, workspaceStateDir } from "../src/lib/workspace/paths";
import { githubRepository, githubRun, times } from "./advisor-host-responses";

type Deps = NonNullable<Parameters<typeof runWorkerInit>[0]>;
interface Recorded {
  event: string;
  properties?: Record<string, unknown>;
}

const HEADING = "💡 Automations that fit app (optional):";
const QUESTION = "Add it? Enter 1 to add it, or press Enter for none: ";

const savedEnv = { ...process.env };
let root: string;
let checkout: string;
let workspaceDir: string;
let logs: string[];
let questions: string[];
let recorded: Recorded[];
let requests: string[];
let respond: (url: string) => Promise<Response>;
let fetchSpy: { mockRestore(): void };

const put = (path: string, content = "x\n") => {
  mkdirSync(join(checkout, path, ".."), { recursive: true });
  writeFileSync(join(checkout, path), content);
};
const configPath = () => join(workspaceDir, "workspace.toml");
const automations = () => loadWorkspaceConfig(configPath()).automations.map(({ id }) => id);
const promptPath = (id: string) => join(workspaceDir, "prompts", `${id}.md`);
const events = (name: string) =>
  recorded.filter(({ event }) => event === name).map(({ properties }) => properties);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "worker-init-suggestions-"));
  checkout = join(root, "checkout");
  workspaceDir = join(root, "workspace");
  mkdirSync(checkout);
  mkdirSync(workspaceDir);
  execSync("git init -q -b main && git remote add origin https://github.com/acme/app.git", {
    cwd: checkout,
  });
  writeFileSync(
    configPath(),
    '[defaults]\ntracker = "markdown"\n' +
      '\n[[repos]]\nname = "app"\nremote = "https://github.com/acme/app.git"\n' +
      '\n[[repos]]\nname = "other"\nremote = "https://github.com/acme/other.git"\n',
  );
  for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_APP_ID", "LICENSE_KEY"]) {
    delete process.env[key];
  }
  delete process.env.DEVINTERN_TELEMETRY_DISABLED;
  // Only git: the developer's own `gh` must not be asked.
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(Bun.which("git") ?? "git", join(bin, "git"));
  Object.assign(process.env, {
    PATH: bin,
    TASK_TRACKER: "markdown",
    DEVINTERN_WORKSPACE_DIR: workspaceDir,
    POSTHOG_API_KEY: "phc_test",
    [ANALYTICS_CONFIG_DIR_ENV]: root,
  });
  logs = [];
  questions = [];
  recorded = [];
  requests = [];
  setAnalyticsCaptureForTests({ capture: (payload) => recorded.push(payload) });
  respond = async () => Response.json({ message: "Not Found" }, { status: 404 });
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string) => {
    requests.push(String(input));
    return respond(String(input));
  }) as unknown as typeof fetch);
});

afterEach(() => {
  fetchSpy.mockRestore();
  setAnalyticsCaptureForTests(undefined);
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

/** The wizard with every other question on its default; `choose` answers the suggestions. */
async function wizard(choose: () => string | Promise<string> = () => "", overrides: Deps = {}) {
  logs = [];
  questions = [];
  const result = await runWorkerInit({
    cwd: checkout,
    log: (message) => logs.push(message),
    prompt: async (question) => {
      questions.push(question.trim());
      if (question.startsWith("Ready-tasks query")) return "status=todo";
      return /Add it\?|Which ones/.test(question) ? choose() : "";
    },
    ensureTracker: async () => "markdown",
    bootstrapWorkspace: async () => ({ workspaceDir, repoName: "app" }),
    githubCliToken: () => null,
    detectGithubRepo: async () => null,
    noService: true,
    getUser: async () => null,
    signIn: async () => null,
    suggestions: {},
    ...overrides,
  });
  return { result, output: logs.join("\n") };
}

describe("wizard", () => {
  test("shows the evidence, the schedule and the later command; Enter writes nothing", async () => {
    put("bun.lock");
    const { result, output } = await wizard();
    expect(result).toMatchObject({ ok: true, ready: true });
    expect(output).toContain(HEADING);
    expect(output).toContain(
      "   1. Keep app's dependencies free of known vulnerabilities (dependency-security)\n" +
        "      app has a bun.lock and no Dependabot or Renovate configuration.\n" +
        "      Runs Mondays at 08:00.\n",
    );
    expect(output).toMatch(
      /To add one later:\n {3}devintern automations add dependency-security --repo app --workspace \S+/,
    );
    expect(questions.at(-1)).toBe(QUESTION.trim());
    expect(automations()).toEqual([]);
    expect(existsSync(promptPath("dependency-security"))).toBe(false);
    expect(events("setup_pack_added")).toEqual([]);

    // Enter is not a dismissal.
    expect((await wizard()).output).toContain(HEADING);
  });

  test("adds the chosen packs, and does not offer those again", async () => {
    put("bun.lock");
    times(5, (index) => put(`docs/page-${index}.md`));
    const { output } = await wizard(() => "2, 1 2");
    expect(automations().sort()).toEqual(["dependency-security", "docs-drift"]);
    expect(existsSync(promptPath("docs-drift"))).toBe(true);
    expect(output).toContain(`✅ Added docs-drift to ${configPath()}`);
    const entries = loadWorkspaceConfig(configPath()).automations;
    expect(entries.map(({ repo }) => repo)).toEqual(["app", "app"]);

    const again = await wizard();
    expect(again.output).not.toContain("💡");
    expect(questions).not.toContain(QUESTION.trim());
  });

  test("a dismissed one is not offered again", async () => {
    put("bun.lock");
    mkdirSync(workspaceStateDir(workspaceDir), { recursive: true });
    const dbPath = workspaceDbPath(workspaceDir);
    new Database(dbPath).close();
    const target = { dbPath, workspaceDir, checkouts: new Map([["app", checkout]]) };
    const key = "pack:dependency-security:app";
    expect(setOpportunityStatus(target, key, { status: "dismissed" }).ok).toBe(true);
    expect((await wizard()).output).not.toContain("💡");
  });

  test("without signals it prints exactly what it prints without the step", async () => {
    await wizard(); // Later runs offer the saved query.
    const without = await wizard(undefined, { suggestions: undefined });
    const asked = questions;
    const { output } = await wizard();
    expect(output).toBe(without.output);
    expect(questions).toEqual(asked);
    expect(events("setup_suggestions_shown")).toEqual([]);
  });

  test("only this repository is suggested for", async () => {
    const other = join(workspaceDir, "worktrees", "other", "base");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "bun.lock"), "x\n");
    expect((await wizard()).output).not.toContain("💡");
  });

  test("a manual-only repository gets none", async () => {
    put("bun.lock");
    const text = readFileSync(configPath(), "utf8");
    writeFileSync(configPath(), text.replace('name = "app"', 'name = "app"\nmanual_only = true'));
    expect((await wizard()).output).not.toContain("💡");
  });

  test("none while something is left to do before the worker can start", async () => {
    put("bun.lock");
    const { result, output } = await wizard(undefined, {
      checkAutomationLicense: async () => "No automation license found.",
    });
    expect(result.ready).toBe(false);
    expect(output).not.toContain("💡");
  });

  test("a failed install prints the reason and the retry command, and setup still succeeds", async () => {
    put("bun.lock");
    const { result, output } = await wizard(() => {
      mkdirSync(join(workspaceDir, "prompts"), { recursive: true });
      writeFileSync(promptPath("dependency-security"), "Mine.\n");
      return "1";
    });
    expect(result).toMatchObject({ ok: true, ready: true });
    expect(output).toContain("⚠️  Could not add dependency-security: Prompt file");
    expect(output).toContain("Try again with: devintern automations add dependency-security");
    expect(automations()).toEqual([]);
    expect(events("setup_pack_added")).toEqual([]);
  });

  test("an answer that is no number is asked again", async () => {
    put("bun.lock");
    const answers = ["yes", "2", "1"];
    const { output } = await wizard(() => answers.shift() ?? "");
    expect(output).toContain("Enter 1, or press Enter.");
    expect(automations()).toEqual(["dependency-security"]);
  });
});

describe("try mode", () => {
  const tryRun = (worker: "y" | "n") =>
    wizard(undefined, {
      ensureTracker: undefined,
      tryMode: {
        scan: async () => {
          throw new Error("no agent");
        },
        runForeground: async () => 0,
        isAutomated: () => false,
        isTty: () => true,
      },
      prompt: async (question) => {
        questions.push(question.trim());
        if (/background/.test(question)) return worker;
        return "";
      },
    });

  beforeEach(() => {
    delete process.env.TASK_TRACKER;
    delete process.env.MARKDOWN_TASKS_DIR;
    put("bun.lock");
  });

  test("continuing to the worker ends with the suggestions", async () => {
    expect((await tryRun("y")).output).toContain(HEADING);
  });

  test("stopping after the first task shows none", async () => {
    const { output } = await tryRun("n");
    expect(output).toContain("Setup stops here");
    expect(output).not.toContain("💡");
  });
});

describe("code host lookup", () => {
  beforeEach(() => {
    process.env.GITHUB_TOKEN = "ghp_test";
  });

  test("suggests from live CI runs", async () => {
    respond = async (url) => {
      const runs = times(5, (index) => ({
        ...githubRun(index, "failure"),
        created_at: new Date().toISOString(),
      }));
      if (url.includes("/actions/runs")) return Response.json({ workflow_runs: runs });
      if (url.endsWith("/repos/acme/app")) return Response.json(githubRepository);
      return Response.json([]);
    };
    const { output } = await wizard();
    expect(output).toContain("(ci-red-fixer)");
    expect(output).toContain("Runs every day at 07:00.");
    expect(requests.every((url) => url.includes("/repos/acme/app"))).toBe(true);
  });

  test("a host that never answers costs the time limit and prints nothing", async () => {
    put("bun.lock");
    respond = () => new Promise(() => {});
    const spies = (["log", "warn", "error"] as const).map((method) => spyOn(console, method));
    try {
      const startedAt = Date.now();
      const { output } = await wizard(undefined, { suggestions: { lookupTimeoutMs: 200 } });
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(requests.length).toBeGreaterThan(0);
      // What the files show is still offered.
      expect(output).toContain("(dependency-security)");
      expect(output).not.toMatch(/timed out|abort|could not/i);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("unusable App credentials are not reported here", async () => {
    delete process.env.GITHUB_TOKEN;
    process.env.GITHUB_APP_ID = "1";
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = join(root, "missing.pem");
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await wizard();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("analytics", () => {
  test("one event for what was shown and one per pack added, with pack ids and counts only", async () => {
    put("bun.lock");
    times(5, (index) => put(`docs/page-${index}.md`));
    await wizard(() => "1 2");
    const { setup_id, cli_version, os } = events("worker_init_completed")[0] ?? {};
    const envelope = { setup_id, cli_version, os };
    expect(setup_id).toBeString();
    expect(events("setup_suggestions_shown")).toEqual([
      { ...envelope, pack_ids: "dependency-security,docs-drift", pack_count: 2 },
    ]);
    expect(events("setup_pack_added")).toEqual([
      { ...envelope, pack_id: "dependency-security" },
      { ...envelope, pack_id: "docs-drift" },
    ]);
    expect(JSON.stringify(recorded)).not.toMatch(/acme|bun\.lock|checkout/);
  });

  test("Ctrl+C at the question is a finished setup, not an abandoned one", async () => {
    put("bun.lock");
    const { result, output } = await wizard(async () => {
      throw promptInterruptedError();
    });
    expect(result).toMatchObject({ ok: true, ready: true });
    expect(output).toContain("No automation added.");
    expect(output).not.toContain("Setup paused");
    expect(events("worker_init_completed")).toHaveLength(1);
    expect(events("setup_abandoned")).toEqual([]);
  });

  test("the opt-out covers them", async () => {
    process.env.DEVINTERN_TELEMETRY_DISABLED = "1";
    put("bun.lock");
    await wizard(() => "1");
    expect(automations()).toEqual(["dependency-security"]);
    expect(recorded).toEqual([]);
  });
});

test("--non-interactive lists them as optional next steps and installs nothing", async () => {
  put("bun.lock");
  const ok = (id: string) => async () => ({ id, label: id, status: "ok" as const });
  const run = (entitled: boolean) =>
    runNonInteractiveWorkerInit(
      { tracker: "markdown", taskQuery: "*", repoFromCwd: true, json: true, yes: true },
      {
        cwd: checkout,
        workspaceDir,
        processEnv: { MARKDOWN_TASKS_DIR: join(root, "tasks"), GITHUB_TOKEN: "ghp_test" },
        probe: async () => {},
        githubCliToken: () => null,
        githubOAuthSupport: async () => "no",
        checkServiceManager: async () => ({ available: true }),
        suggestions: {},
        doctor: {
          dryRunQuery: async () => 1,
          checkRepoAccess: async () => ({ ok: true, detail: "readable" }),
          checkEntitlement: async () => ({
            valid: entitled,
            source: "license-key",
            message: entitled ? "ok" : "not entitled",
          }),
          checkHarness: ok("harness"),
          checkSandbox: ok("sandbox"),
          checkGitIdentity: ok("git-identity"),
          isPortInUse: async () => false,
          workerStatus: () => ({ status: "stopped" }),
        },
      },
    );
  const report = await run(true);
  expect(report.result, JSON.stringify(report)).toBe("success");
  expect(report.nextSteps.at(-1)).toEqual({
    id: "add-automation",
    message:
      "Optional: Keep app's dependencies free of known vulnerabilities. " +
      "app has a bun.lock and no Dependabot or Renovate configuration. Runs Mondays at 08:00; " +
      "needs gh signed in on the worker host",
    command: `devintern automations add dependency-security --repo app --workspace ${configPath()}`,
  });
  expect(automations()).toEqual([]);

  const failed = await run(false);
  expect(failed.result).toBe("failure");
  expect(failed.nextSteps.map(({ id }) => id)).not.toContain("add-automation");
});

test("describeSchedule words plain daily and weekly crons and keeps the others", () => {
  expect(describeSchedule({ cron: "5 7 * * *" })).toBe("every day at 07:05");
  expect(describeSchedule({ cron: "0 8 * * 1" })).toBe("Mondays at 08:00");
  expect(describeSchedule({ cron: "0 8 * * 1#1" })).toBe("cron 0 8 * * 1#1");
  expect(describeSchedule({ interval: "6h" })).toBe("every 6h");
});
