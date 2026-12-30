/**
 * "Connect with Atlassian" in `devintern worker init`: the wizard's OAuth
 * choice for Jira Cloud (the connect itself is mocked), the API token paths
 * for Jira Cloud, Data Center and relays without Jira sign-in, and the
 * `--non-interactive` path that leaves a `jira_authorize` step. Nothing here
 * talks to Atlassian or the hosted relay.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { saveJiraOAuthCredential } from "@devintern/task-trackers";

import { runWorkerInit } from "../src/lib/init/worker-init";
import {
  initExitCode,
  runNonInteractiveWorkerInit,
} from "../src/lib/init/worker-init-noninteractive";
import type { NonInteractiveInitDeps } from "../src/lib/init/worker-init-noninteractive";
import { renderNonInteractiveReport } from "../src/lib/init/worker-init-noninteractive-text";
import type { WorkerInitDeps } from "../src/lib/init/worker-init-run";
import { buildWorkerDoctorReport } from "../src/lib/observability/readiness-json";
import { collectWorkerDoctorChecks } from "../src/lib/observability/worker-readiness";
import type { WorkerDoctorDeps } from "../src/lib/observability/worker-readiness";
import { workspaceConfigPath } from "../src/lib/workspace/paths";
import {
  JIRA_UNAVAILABLE_MODES,
  startMockJiraCapabilitiesRelay,
} from "./helpers/mock-jira-capabilities-relay";
import type { JiraCapabilityMode } from "./helpers/mock-jira-capabilities-relay";

const CONNECT_CHOICE = "Enter 1 or 2 [1]: ";
const REAUTHORIZE = "Authorize Jira again? [Y/n]: ";
const ENV_KEYS = [
  "DEVINTERN_WORKSPACE_DIR",
  "TASK_TRACKER",
  "JIRA_BASE_URL",
  "JIRA_EMAIL",
  "JIRA_API_TOKEN",
  "JIRA_DEFAULT_PROJECT_KEY",
  "GITHUB_TOKEN",
  "LICENSE_KEY",
  "WORKER_RELAY_URL",
];
const NOT_AVAILABLE = "Jira sign-in isn't available on this relay yet";
const CLOUD_URL = "https://acme.atlassian.net";

let root: string;
let workspaceDir: string;
let repoDir: string;
let relay: ReturnType<typeof startMockJiraCapabilitiesRelay>;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "worker-init-jira-"));
  workspaceDir = path.join(root, "workspace");
  repoDir = path.join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  execSync("git init -q -b main && git remote add origin git@github.com:acme/app.git", {
    cwd: repoDir,
  });
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
  useRelay("available");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  relay.stop();
  rmSync(root, { recursive: true, force: true });
});

function useRelay(mode: JiraCapabilityMode): void {
  relay?.stop();
  relay = startMockJiraCapabilitiesRelay(mode);
  process.env.WORKER_RELAY_URL = relay.url;
}

const relayEnv = () => ({ WORKER_RELAY_URL: relay.url, GITHUB_TOKEN: "ghp_test" });

/** The wizard's own credential check calls Jira: answer it locally, pass the relay through. */
async function withJiraApi<T>(run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input, init) =>
    String(input).startsWith(relay.url)
      ? originalFetch(input, init)
      : Promise.resolve(Response.json({ accountId: "acct" }))) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function connectStoredCredential(
  options: { team?: string; needsReauth?: boolean } = {},
): Promise<void> {
  return saveJiraOAuthCredential(
    {
      version: 1,
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: Date.now() + 24 * 3600_000,
      cloudId: "cloud-acme",
      siteUrl: CLOUD_URL,
      siteName: "Acme",
      accountId: "acct-1",
      accountName: "DevIntern Bot",
      scopes: ["read:jira-work"],
      clientId: "client",
      needsReauth: options.needsReauth,
    },
    { workspaceDir, team: options.team },
  );
}

describe("worker init wizard with Jira", () => {
  const logs: string[] = [];
  let questions: string[];
  let connects: Array<{ jiraSite?: string; jiraOAuthOnly?: boolean }>;

  beforeEach(() => {
    logs.length = 0;
    questions = [];
    connects = [];
  });

  /** Picks Jira, gives `url` as the site, and answers `choices` at the connect question. */
  function wizard(
    url: string,
    choices: string[],
    overrides: Partial<WorkerInitDeps> = {},
  ): WorkerInitDeps {
    const answer = async (question: string) => {
      questions.push(question);
      if (question.startsWith("Enter a number")) return "jira";
      if (question.startsWith("JIRA instance URL")) return url;
      if (question === CONNECT_CHOICE) return choices.shift() ?? "";
      if (question.startsWith("JIRA account email")) return "me@acme.test";
      if (question.startsWith("JIRA API token")) return "pasted-token";
      if (question.startsWith("Default JIRA project key")) return "PROJ";
      return "";
    };
    return {
      cwd: repoDir,
      prompt: answer,
      promptSecret: answer,
      log: (message) => logs.push(message),
      githubCliToken: () => null,
      trackerProbe: async () => {},
      bootstrapWorkspace: async () => {
        mkdirSync(workspaceDir, { recursive: true });
        const configPath = workspaceConfigPath(workspaceDir);
        const created = !existsSync(configPath);
        if (created) writeFileSync(configPath, '[defaults]\ntracker = "jira"\n');
        return { workspaceDir, created };
      },
      getUser: async () => ({ id: "u1", email: "me@acme.test" }),
      checkAutomationLicense: async () => null,
      detectGithubRepo: async () => null,
      noService: true,
      runRelayConnect: async (target, deps) => {
        if (target !== "jira") return 0;
        connects.push({ jiraSite: deps.jiraSite, jiraOAuthOnly: deps.jiraOAuthOnly });
        await connectStoredCredential();
        return 0;
      },
      ...overrides,
    };
  }

  const workspaceEnv = () => readFileSync(path.join(workspaceDir, ".env"), "utf8");
  // The relay step afterwards registers the API-token webhook; only OAuth connects count here.
  const oauthConnects = () => connects.filter((call) => call.jiraOAuthOnly);
  const askedForToken = () => questions.filter((q) => q.startsWith("JIRA API token"));

  test("Jira Cloud offers Connect with Atlassian first and asks for no email or token", async () => {
    const result = await runWorkerInit(wizard(CLOUD_URL, [""]));

    expect(result.ok).toBe(true);
    const output = logs.join("\n");
    expect(output).toContain("1. Connect with Atlassian (recommended");
    expect(output).toContain("the Atlassian account that approves");
    expect(output).not.toContain("bot account");
    expect(output).toContain("2. Use an API token");
    // The URL given first is the site to connect; one OAuth connect, OAuth only.
    expect(connects).toEqual([{ jiraSite: CLOUD_URL, jiraOAuthOnly: true }]);
    expect(askedForToken()).toEqual([]);
    expect(questions.some((q) => q.startsWith("JIRA account email"))).toBe(false);
    expect(workspaceEnv()).toContain("JIRA_DEFAULT_PROJECT_KEY=PROJ");
    expect(workspaceEnv()).not.toMatch(/^JIRA_(API_TOKEN|EMAIL|BASE_URL)=/m);
  });

  test("Jira Cloud with the API token choice saves the token and starts no connect", async () => {
    await withJiraApi(() => runWorkerInit(wizard(CLOUD_URL, ["2"])));
    expect(oauthConnects()).toEqual([]);
    expect(workspaceEnv()).toContain(`JIRA_BASE_URL=${CLOUD_URL}`);
    expect(workspaceEnv()).toContain("JIRA_EMAIL=me@acme.test");
    expect(workspaceEnv()).toContain("JIRA_API_TOKEN=pasted-token");
    // The site URL is asked once, not again with the token questions.
    expect(questions.filter((q) => q.startsWith("JIRA instance URL"))).toHaveLength(1);
  });

  test("a non-Cloud site goes straight to the API token", async () => {
    await withJiraApi(() => runWorkerInit(wizard("https://jira.corp.example", [])));
    expect(questions).not.toContain(CONNECT_CHOICE);
    expect(logs.join("\n")).toContain("Jira Data Center and Server are not supported");
    expect(oauthConnects()).toEqual([]);
    expect(workspaceEnv()).toContain("JIRA_BASE_URL=https://jira.corp.example");
    expect(workspaceEnv()).toContain("JIRA_API_TOKEN=pasted-token");
  });

  test.each(JIRA_UNAVAILABLE_MODES)(
    "a %s relay goes straight to the API token without offering OAuth",
    async (mode) => {
      useRelay(mode);
      await withJiraApi(() => runWorkerInit(wizard(CLOUD_URL, [])));
      expect(questions).not.toContain(CONNECT_CHOICE);
      expect(logs.filter((line) => line.includes(NOT_AVAILABLE))).toHaveLength(1);
      expect(workspaceEnv()).toContain("JIRA_API_TOKEN=pasted-token");
      expect(oauthConnects()).toEqual([]);
    },
    15_000,
  );

  test("--no-relay goes straight to the API token", async () => {
    await withJiraApi(() => runWorkerInit(wizard(CLOUD_URL, [], { noRelay: true })));
    expect(questions).not.toContain(CONNECT_CHOICE);
    expect(workspaceEnv()).toContain("JIRA_API_TOKEN=pasted-token");
    expect(oauthConnects()).toEqual([]);
  });

  test("a connect that does not finish asks again", async () => {
    let attempts = 0;
    await runWorkerInit(
      wizard(CLOUD_URL, ["1", "1"], {
        runRelayConnect: async (target) => {
          if (target !== "jira") return 0;
          if (++attempts === 1) return 1;
          await connectStoredCredential();
          return 0;
        },
      }),
    );
    expect(attempts).toBe(2);
    expect(questions.filter((q) => q === CONNECT_CHOICE)).toHaveLength(2);
    expect(logs.join("\n")).toContain("Jira is not connected yet.");
  });

  test("skipping the sign-in saves the setup with the site and asks once", async () => {
    let waits = 0;
    const signedOut: Partial<WorkerInitDeps> = {
      getUser: async () => null,
      signIn: async () => {
        waits++;
        return null;
      },
      githubSignIn: {},
      checkAutomationLicense: async () => "not signed in",
      dryRunQuery: async () => {
        throw new Error("the query must not run");
      },
    };
    const menus = () => logs.filter((line) => line.includes("connect to Jira?"));
    const result = await runWorkerInit(wizard(CLOUD_URL, [], signedOut));

    expect(result.ok).toBe(true);
    expect(menus()).toHaveLength(1);
    expect(waits).toBe(1);
    expect(oauthConnects()).toEqual([]);
    expect(logs.join("\n")).toContain("Jira is not connected yet; connect it after setup.");
    expect(readFileSync(workspaceConfigPath(workspaceDir), "utf8")).toContain("task_query = ");
    expect(workspaceEnv()).toContain(`JIRA_BASE_URL=${CLOUD_URL}`);
    expect(workspaceEnv()).toContain("JIRA_DEFAULT_PROJECT_KEY=PROJ");

    // The next run offers the connection again, with the saved site on Enter.
    logs.length = 0;
    questions = [];
    expect((await runWorkerInit(wizard("", [], signedOut))).ok).toBe(true);
    expect(menus()).toHaveLength(1);
    expect(questions.filter((q) => q.startsWith("JIRA instance URL"))).toEqual([
      `JIRA instance URL (without trailing slash) [${CLOUD_URL}]: `,
    ]);
    expect(workspaceEnv().match(/^JIRA_BASE_URL=/gm)).toHaveLength(1);
  });

  test("a stored connection is used without a question, and a revoked one is authorized again", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=jira\n");
    await connectStoredCredential({ needsReauth: true });
    await runWorkerInit(wizard(CLOUD_URL, []));
    expect(questions).not.toContain(CONNECT_CHOICE);
    expect(askedForToken()).toEqual([]);
    expect(questions).toContain(REAUTHORIZE);
    expect(connects).toEqual([{ jiraSite: CLOUD_URL, jiraOAuthOnly: true }]);
  });

  test("a revoked connection with --no-relay says what to do", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=jira\n");
    await connectStoredCredential({ needsReauth: true });
    await runWorkerInit(wizard(CLOUD_URL, [], { noRelay: true }));
    expect(askedForToken()).toEqual([]);
    expect(questions).not.toContain(REAUTHORIZE);
    const output = logs.join("\n");
    expect(output).toContain("devintern worker connect jira");
    expect(output).toContain(path.join(workspaceDir, "credentials", "jira.json"));
  });

  test("a saved Jira setup without a credential offers to connect", async () => {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, ".env"), "TASK_TRACKER=jira\n");
    await runWorkerInit(wizard(CLOUD_URL, [""]));
    expect(questions).toContain(CONNECT_CHOICE);
    expect(connects).toHaveLength(1);
  });
});

describe("worker init --non-interactive with Jira and no API token", () => {
  function doctorStubs(): WorkerDoctorDeps {
    return {
      dryRunQuery: async () => 2,
      checkRepoAccess: async () => ({ ok: true }),
      checkEntitlement: async () => ({ valid: true, source: "license-key", message: "ok" }),
      checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "ok" }),
      checkSandbox: async () => ({ id: "sandbox", label: "Agent sandbox", status: "ok" }),
      checkGitIdentity: async () => ({ id: "git-identity", label: "Git", status: "ok" }),
      isPortInUse: async () => false,
      workerStatus: () => ({ status: "stopped" }),
    };
  }

  function init(
    env: Record<string, string> = {},
    deps: Partial<NonInteractiveInitDeps> = {},
    args: { noRelay?: boolean } = {},
  ) {
    return runNonInteractiveWorkerInit(
      {
        tracker: "jira",
        taskQuery: "project = PROJ",
        repoFromCwd: true,
        json: true,
        yes: true,
        ...args,
      },
      {
        cwd: repoDir,
        workspaceDir,
        processEnv: { ...relayEnv(), ...env },
        probe: async () => {
          throw new Error("no token to probe");
        },
        githubCliToken: () => null,
        checkServiceManager: async () => ({ available: true }),
        doctor: doctorStubs(),
        ...deps,
      },
    );
  }

  test("saves the setup and returns action_required with jira_authorize", async () => {
    const report = await init();

    expect(report.result).toBe("action_required");
    expect(initExitCode(report.result)).toBe(2);
    expect(report.persisted).toBe(true);
    expect(report.checks.find((check) => check.name === "credentials")?.status).toBe("action");
    const step = report.nextSteps.find((s) => s.id === "jira_authorize");
    expect(step?.command).toStartWith("devintern worker connect jira --no-wait --json");
    expect(step?.command).toContain("--workspace");
    expect(report.nextSteps.map((s) => s.id)).not.toContain("try-first-task");
    expect(renderNonInteractiveReport(report).at(-1)).toContain("connect Jira");

    const doctor = buildWorkerDoctorReport(
      await collectWorkerDoctorChecks(
        { workspacePath: workspaceConfigPath(workspaceDir) },
        { processEnv: relayEnv(), ...doctorStubs() },
      ),
      { workspaceDir, offline: false, env: {} },
    );
    expect(doctor).toMatchObject({
      result: "action_required",
      setup: "action_required",
      summary: "only connecting Jira is left; nothing is broken.",
    });
    expect(doctor.nextSteps.map((s) => s.id)).toEqual(["jira_authorize"]);
    const query = report.checks.find((check) => check.name === "query");
    expect(query?.message).toBe("jira ([defaults]): not run (Jira is not connected yet)");
    expect(query?.hint).toContain("after connecting Jira (`devintern worker connect jira");
  });

  test("a Jira Cloud URL alone still waits for the connection", async () => {
    const report = await init({ JIRA_BASE_URL: CLOUD_URL });
    expect(report.result).toBe("action_required");
    expect(report.nextSteps.map((s) => s.id)).toContain("jira_authorize");
  });

  test("a Data Center URL requires the API token variables and saves nothing", async () => {
    const report = await init({ JIRA_BASE_URL: "https://jira.corp.example" });
    expect(report.result).toBe("failure");
    expect(report.persisted).toBe(false);
    expect(JSON.stringify(report)).toContain("JIRA_API_TOKEN");
    expect(report.nextSteps.map((s) => s.id)).not.toContain("jira_authorize");
  });

  test("--no-relay requires the API token variables and saves nothing", async () => {
    const report = await init({}, {}, { noRelay: true });
    expect(report.result).toBe("failure");
    expect(report.persisted).toBe(false);
    expect(JSON.stringify(report)).toContain("JIRA_API_TOKEN");
  });

  test("--no-relay accepts a stored OAuth connection", async () => {
    await connectStoredCredential();
    const report = await init(
      { GITHUB_TOKEN: "ghp_test" },
      { doctor: { ...doctorStubs(), probeCredentials: async () => {} } },
      { noRelay: true },
    );
    expect(report.result).toBe("success");
  });

  test.each(JIRA_UNAVAILABLE_MODES)(
    "a %s relay requires the API token variables and saves nothing",
    async (mode) => {
      useRelay(mode);
      const report = await init();
      expect(report.result).toBe("failure");
      expect(report.persisted).toBe(false);
      expect(JSON.stringify(report)).toContain("JIRA_API_TOKEN");
      expect(report.nextSteps.map((s) => s.id)).not.toContain("jira_authorize");
    },
    15_000,
  );

  test("an API token setup never asks the relay about OAuth", async () => {
    const report = await init(
      {
        JIRA_BASE_URL: CLOUD_URL,
        JIRA_EMAIL: "me@acme.test",
        JIRA_API_TOKEN: "t",
        // Without it the doctor asks the relay about "Sign in with GitHub".
        GITHUB_TOKEN: "ghp_test",
      },
      { probe: async () => {}, doctor: { ...doctorStubs(), probeCredentials: async () => {} } },
    );
    expect(report.result).toBe("success");
    expect(relay.requests).toEqual([]);
  });
});
