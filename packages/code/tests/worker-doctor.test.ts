import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  getLinearAccessToken,
  githubTokenGrantHint,
  githubTokenWriteHint,
  LinearTokenError,
  saveGitHubOAuthCredential,
  saveLinearOAuthCredential,
} from "@devintern/task-trackers";
import type { LinearOAuthCredential } from "@devintern/task-trackers";

import { authUnreachable } from "../src/lib/relay/oauth-relay-common";
import { authSessionPath, saveRelayState } from "../src/lib/relay/state";
import { workspaceFlagFor } from "../src/lib/account/worker-pilot";
import { repoFailureWording } from "../src/lib/observability/repo-access-failure";
import { workspaceConfigPath } from "../src/lib/workspace/paths";
import type { ReadinessCheck } from "../src/lib/observability/readiness";
import { buildWorkerDoctorReport, setupStateFor } from "../src/lib/observability/readiness-json";
import { renderReadinessReport } from "../src/lib/observability/readiness";
import {
  collectWorkerDoctorChecks,
  createDefaultRepoAccessCheck,
  defaultCheckSandbox,
  entitlementCheck,
  gitFailureCause,
  gitLsRemote,
  gitProbeEnv,
  workerDoctorClosingLine,
} from "../src/lib/observability/worker-readiness";
import type { WorkerDoctorDeps } from "../src/lib/observability/worker-readiness";
import { workspaceHasGitHubAccess } from "../src/lib/init/worker-init-activation";

const JIRA_ONLY_ENV = [
  "JIRA_BASE_URL=https://acme.atlassian.net",
  "JIRA_EMAIL=bot@acme.com",
  "JIRA_API_TOKEN=secret",
].join("\n");
// The fixture's repository is on GitHub, so it needs a PR credential to be ready.
const JIRA_ENV = `${JIRA_ONLY_ENV}\nGITHUB_TOKEN=ghp_doctor_fixture`;

const TEAMS_CONFIG = `
[defaults]
tracker = "jira"

[[teams]]
name = "platform"
tracker = "jira"
task_query = "project = PLAT AND status = Ready"
repo = "backend"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[automations]]
id = "daily"
enabled = true
interval = "1h"
prompt = "triage"
`;

const ok = (id: string): ReadinessCheck => ({ id, label: id, status: "ok" });

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "worker-doctor-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function writeWorkspace(toml: string, env?: string): string {
  const configPath = join(workspaceDir, "workspace.toml");
  writeFileSync(configPath, toml);
  if (env !== undefined) writeFileSync(join(workspaceDir, ".env"), env);
  return configPath;
}

/** Deps with every probe stubbed to pass; tests override the one under test. */
function passingDeps(overrides: Partial<WorkerDoctorDeps> = {}): WorkerDoctorDeps {
  return {
    processEnv: {},
    probeCredentials: async () => {},
    dryRunQuery: async () => 3,
    checkRepoAccess: async () => ({ ok: true }),
    checkEntitlement: async () => ({ valid: true, source: "entitlement", message: "" }),
    checkHarness: async () => ok("harness"),
    checkSandbox: async () => ok("sandbox"),
    checkGitIdentity: async () => ok("git-identity"),
    isPortInUse: async () => false,
    workerStatus: () => ({ status: "stopped" }),
    ...overrides,
  };
}

function byId(checks: ReadinessCheck[], id: string): ReadinessCheck[] {
  return checks.filter((check) => check.id === id);
}

/** Every non-ok check must carry a 💡 hint. */
function expectHintsOnProblems(checks: ReadinessCheck[]): void {
  for (const check of checks) {
    if (check.status !== "ok") expect(check.hint).toBeTruthy();
  }
  const lines = renderReadinessReport(checks).lines;
  const problems = checks.filter((check) => check.status !== "ok").length;
  expect(lines.filter((line) => line.includes("💡")).length).toBe(problems);
}

describe("collectWorkerDoctorChecks", () => {
  test("valid workspace passes with a repo/team/automation summary", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    const [config] = byId(checks, "workspace-config");
    expect(config?.status).toBe("ok");
    expect(config?.detail).toContain("1 repo, 1 team, 1 automation");
    expect(renderReadinessReport(checks).hasFailures).toBe(false);
    expect(checks.every((check) => check.status === "ok")).toBe(true);
  });

  test("GitHub Issues in another repo than the worker's repos is an ok info row", async () => {
    const workspacePath = writeWorkspace(
      '[defaults]\ntracker = "github"\ntask_query = "is:open"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
      "GITHUB_TOKEN=ghp_x\nGITHUB_REPO=acme/no-access-issues\n",
    );
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    const [notice] = byId(checks, "tracker-repo");
    expect(notice?.status).toBe("ok");
    expect(notice?.detail).toContain("Tickets come from acme/no-access-issues, PRs go to acme/app");
    expect(renderReadinessReport(checks).hasFailures).toBe(false);
  });

  test("no tracker-repo row when GITHUB_REPO is one of the worker's repos", async () => {
    const workspacePath = writeWorkspace(
      '[defaults]\ntracker = "github"\ntask_query = "is:open"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
      "GITHUB_TOKEN=ghp_x\nGITHUB_REPO=acme/app\n",
    );
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    expect(byId(checks, "tracker-repo")).toEqual([]);
  });

  test("invalid workspace.toml lists every parse problem as a failing check", async () => {
    const workspacePath = writeWorkspace(`
[defaults]
tracker = "jira"
poll_interval = -5

[[repos]]
name = "backend"
`);
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    const configChecks = byId(checks, "workspace-config");
    expect(configChecks.length).toBeGreaterThanOrEqual(2);
    expect(configChecks.every((check) => check.status === "fail")).toBe(true);
    expect(configChecks.some((check) => check.detail?.includes("poll_interval"))).toBe(true);
    expect(configChecks.some((check) => check.detail?.includes("remote"))).toBe(true);
    expect(renderReadinessReport(checks).hasFailures).toBe(true);
    expectHintsOnProblems(checks);
  });

  test("TOML syntax errors are reported as a failing check", async () => {
    const workspacePath = writeWorkspace("[defaults\ntracker = ");
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    const [config] = byId(checks, "workspace-config");
    expect(config?.status).toBe("fail");
    expect(config?.detail).toContain("Failed to parse");
  });

  test("missing --workspace path fails naming the path", async () => {
    const workspacePath = join(workspaceDir, "nope", "workspace.toml");
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    const [config] = byId(checks, "workspace-config");
    expect(config?.status).toBe("fail");
    expect(config?.detail).toContain(workspacePath);
    expect(config?.detail).not.toContain("    at ");
    // Config-independent checks still run.
    expect(byId(checks, "entitlement")).toHaveLength(1);
    expect(byId(checks, "sandbox")).toHaveLength(1);
  });

  test("unreadable --workspace path fails naming the path", async () => {
    if (process.getuid?.() === 0) return; // root can read anything
    const workspacePath = writeWorkspace(TEAMS_CONFIG);
    chmodSync(workspacePath, 0o000);
    try {
      const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
      const [config] = byId(checks, "workspace-config");
      expect(config?.status).toBe("fail");
      expect(config?.detail).toContain(`cannot read ${workspacePath}`);
    } finally {
      chmodSync(workspacePath, 0o600);
    }
  });

  test("team missing tracker variables fails by team and variable name", async () => {
    const workspacePath = writeWorkspace(
      TEAMS_CONFIG,
      "JIRA_BASE_URL=https://acme.atlassian.net\nJIRA_EMAIL=bot@acme.com\n",
    );
    let queried = false;
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        // Present in process.env only: team clients never read it.
        processEnv: { JIRA_API_TOKEN: "from-shell" },
        dryRunQuery: async () => {
          queried = true;
          return 1;
        },
      }),
    );
    const [credentials] = byId(checks, "credentials");
    expect(credentials?.status).toBe("fail");
    expect(credentials?.detail).toContain('team "platform"');
    expect(credentials?.detail).toContain("JIRA_API_TOKEN");
    expect(credentials?.hint).toContain("platform");
    expect(byId(checks, "query")[0]?.status).toBe("fail");
    expect(queried).toBe(false);
    expectHintsOnProblems(checks);
  });

  test.each([
    ["workspace .env", JIRA_ENV, "", ""],
    ["team env_file", "", 'env_file = "platform.env"', ""],
    [
      "inline [teams.env]",
      "",
      "",
      `[teams.env]
JIRA_BASE_URL = "https://acme.atlassian.net"
JIRA_EMAIL = "bot@acme.com"
JIRA_API_TOKEN = "secret"`,
    ],
  ])("credentials from %s pass without process.env", async (_label, env, envFile, inline) => {
    writeFileSync(join(workspaceDir, "platform.env"), JIRA_ENV);
    const toml = TEAMS_CONFIG.replace(
      'repo = "backend"',
      `repo = "backend"\n${envFile}\n${inline}`,
    );
    const workspacePath = writeWorkspace(toml, env);
    const seen: Array<Record<string, string | undefined>> = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        dryRunQuery: async (_tracker, queryEnv) => {
          seen.push(queryEnv);
          return 0;
        },
      }),
    );
    expect(byId(checks, "credentials")[0]?.status).toBe("ok");
    expect(seen[0]?.JIRA_API_TOKEN).toBe("secret");
  });

  test("dry-runs each team separately and reports per-team match counts", async () => {
    const toml = `${TEAMS_CONFIG}
[[teams]]
name = "mobile"
tracker = "jira"
task_query = "project = MOB"
repo = "backend"
`;
    const workspacePath = writeWorkspace(toml, JIRA_ENV);
    const queries: string[] = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        dryRunQuery: async (_tracker, _env, query) => {
          queries.push(query);
          return query.includes("PLAT") ? 3 : 1;
        },
      }),
    );
    expect(queries).toEqual(["project = PLAT AND status = Ready", "project = MOB"]);
    expect(byId(checks, "query").map((check) => check.detail)).toEqual([
      'jira (team "platform"): 3 tasks match',
      'jira (team "mobile"): 1 task matches',
    ]);
  });

  test("a failing query names the team and API error; later checks still run", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        dryRunQuery: async () => {
          throw new Error("JQL: The value 'Ready' does not exist for the field 'status'.");
        },
      }),
    );
    const [query] = byId(checks, "query");
    expect(query?.status).toBe("fail");
    expect(query?.detail).toContain('team "platform"');
    expect(query?.detail).toContain("does not exist for the field 'status'");
    expect(query?.hint).toContain("platform");
    expect(byId(checks, "repo")).toHaveLength(1);
    expect(byId(checks, "entitlement")).toHaveLength(1);
    expect(byId(checks, "dashboard-port")).toHaveLength(1);
    expect(renderReadinessReport(checks).hasFailures).toBe(true);
  });

  test("a rejected tracker credential fails the credentials check and skips the query", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    let queried = false;
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        probeCredentials: async () => {
          throw new Error("JIRA API Error: 401 Unauthorized");
        },
        dryRunQuery: async () => {
          queried = true;
          return 1;
        },
      }),
    );
    const [credentials] = byId(checks, "credentials");
    expect(credentials?.status).toBe("fail");
    expect(credentials?.detail).toContain("401");
    expect(byId(checks, "query")[0]?.status).toBe("fail");
    expect(queried).toBe(false);
  });

  describe("Linear OAuth relay failures name the sign-in, not a retry", () => {
    const LINEAR_CONFIG = '[defaults]\ntracker = "linear"\ntask_query = "assignee = me"\n';

    function oauthCredential(
      overrides: Partial<LinearOAuthCredential> = {},
    ): LinearOAuthCredential {
      return {
        version: 1,
        accessToken: "access-1",
        refreshToken: "refresh-1",
        expiresAt: Date.now() - 1000,
        organizationId: "org-1",
        organizationName: "Acme",
        appUserId: "app-user-1",
        scopes: ["read", "write"],
        clientId: "client-1",
        ...overrides,
      };
    }

    /** The error the real refresh path produces when its relay refresh fails. */
    async function refreshFailure(error: Error): Promise<Error> {
      await saveLinearOAuthCredential(oauthCredential(), { workspaceDir });
      try {
        await getLinearAccessToken({
          workspaceDir,
          refreshTokens: async () => {
            throw error;
          },
        });
      } catch (thrown) {
        return thrown as Error;
      }
      throw new Error("the refresh should have failed");
    }

    async function credentialRow(error: Error): Promise<ReadinessCheck | undefined> {
      const workspacePath = writeWorkspace(LINEAR_CONFIG);
      const thrown = await refreshFailure(error);
      const checks = await collectWorkerDoctorChecks(
        { workspacePath },
        passingDeps({
          probeCredentials: async () => {
            throw thrown;
          },
        }),
      );
      return byId(checks, "credentials")[0];
    }

    test("no DevIntern session or relay pairing points at `worker login`", async () => {
      const row = await credentialRow(
        new LinearTokenError(
          503,
          "relay_unavailable",
          "Linear OAuth tokens are refreshed through the DevIntern relay",
        ),
      );
      expect(row?.status).toBe("fail");
      expect(row?.hint).toContain("devintern worker login");
      expect(row?.hint).not.toContain("Check that Linear is reachable");
      expect(row?.nextStep?.id).toBe("linear-relay-login");
      expect(row?.nextStep?.message).toContain("devintern worker login");
      expect(row?.nextStep?.message).not.toContain("did not finish");
    });

    test("a relay that refuses the DevIntern session points at `worker login`", async () => {
      const row = await credentialRow(new LinearTokenError(401, "unauthorized"));
      expect(row?.hint).toContain("devintern worker login");
      expect(row?.hint).not.toContain("Check that Linear is reachable");
      expect(row?.nextStep?.id).toBe("linear-relay-login");
    });

    test("an unreachable sign-in server asks for a retry, not a sign-in", async () => {
      const row = await credentialRow(
        new LinearTokenError(...authUnreachable("Linear", "getaddrinfo EAI_AGAIN")),
      );
      expect(row?.status).toBe("fail");
      expect(row?.detail).toContain("sign-in server is unreachable");
      expect(row?.hint).toContain("network connection");
      expect(row?.hint).not.toContain("worker login");
      expect(row?.nextStep?.id).toBe("retry-credentials");
      expect(row?.nextStep?.message).not.toContain("worker login");
    });

    test("a genuine Linear/network probe failure still asks for a retry", async () => {
      const row = await credentialRow(new Error("fetch failed"));
      expect(row?.hint).toContain("Check that Linear is reachable");
      expect(row?.nextStep?.id).toBe("retry-credentials");
    });
  });

  describe("GitHub token problems name the cause, not missing variables", () => {
    const GITHUB_DEFAULTS = '[defaults]\ntracker = "github"\ntask_query = "label:devintern"\n';
    const GITHUB_ENV = "GITHUB_TOKEN=ghp_bad\nGITHUB_REPO=acme/app\n";

    async function credentialRow(message: string) {
      const workspacePath = writeWorkspace(GITHUB_DEFAULTS, GITHUB_ENV);
      const checks = await collectWorkerDoctorChecks(
        { workspacePath },
        passingDeps({
          probeCredentials: async () => {
            throw new Error(message);
          },
        }),
      );
      return { checks, credentials: byId(checks, "credentials")[0] };
    }

    test("an invalid token says so and how to create a new one", async () => {
      const { checks, credentials } = await credentialRow(
        'GitHub API error (401) checking acme/app: {"message":"Bad credentials"}',
      );
      expect(credentials?.detail).toContain("the token is invalid, expired, or revoked");
      expect(credentials?.hint).not.toContain("missing variables");
      expect(credentials?.hint).toContain("https://github.com/settings/personal-access-tokens/new");
      expect(credentials?.hint).toContain("https://github.com/settings/tokens/new?scopes=repo");
      expect(credentials?.hint).toContain(`replace GITHUB_TOKEN in ${join(workspaceDir, ".env")}`);
      const query = byId(checks, "query")[0];
      expect(query?.detail).toContain("tracker credential check failed");
      expect(query?.hint).not.toContain("missing variables");
    });

    test("a token without the repository names the repository and the fix", async () => {
      const { checks, credentials } = await credentialRow(
        "GitHub token cannot access acme/app (HTTP 404): check GITHUB_REPO and that the token is granted this repository",
      );
      expect(credentials?.detail).toContain("GITHUB_TOKEN has no access to acme/app");
      expect(credentials?.hint).not.toContain("missing variables");
      expect(credentials?.hint).toContain("add it under Repository access");
      // The non-interactive fix step carries the same wording.
      const report = buildWorkerDoctorReport(checks, {
        workspaceDir,
        offline: false,
        env: {},
        home: workspaceDir,
      });
      const fix = report.nextSteps.find((step) => step.id === "fix-credentials");
      expect(fix?.message).toContain("GITHUB_TOKEN has no access to acme/app");
      expect(fix?.message).toContain("add it under Repository access");
    });

    test("a missing token still says to add the missing variable", async () => {
      const workspacePath = writeWorkspace(GITHUB_DEFAULTS, "GITHUB_REPO=acme/app\n");
      const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
      const credentials = byId(checks, "credentials")[0];
      expect(credentials?.detail).toContain("missing GITHUB_TOKEN");
      expect(credentials?.hint).toContain("Add the missing variables");
    });
  });

  test("a repository the token cannot see hints the grant, and fix-repo-access repeats it once", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, `${JIRA_ENV}\nGITHUB_TOKEN=ghp_test\n`);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkRepoAccess: async () => ({
          ok: false,
          reason: "GitHub API 404 for acme/backend (missing or not visible to GITHUB_TOKEN)",
        }),
      }),
    );
    const repo = byId(checks, "repo")[0];
    expect(repo?.hint).toContain('Check the remote URL for "backend"');
    expect(repo?.hint).toContain("Give GITHUB_TOKEN access to acme/backend");
    const report = buildWorkerDoctorReport(checks, {
      workspaceDir,
      offline: false,
      env: {},
      home: workspaceDir,
    });
    const fix = report.nextSteps.find((step) => step.id === "fix-repo-access");
    expect(fix?.message.split("Contents, Pull requests, and Issues").length).toBe(2);
  });

  test("an invalid token in the repository check says how to create a new one", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, `${JIRA_ENV}\nGITHUB_TOKEN=ghp_bad\n`);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkRepoAccess: async () => ({ ok: false, reason: "GitHub API 401 for acme/backend" }),
      }),
    );
    const repo = byId(checks, "repo")[0];
    expect(repo?.hint).toContain("Create a new token");
    expect(repo?.hint).toContain("replace GITHUB_TOKEN");
  });

  test("--offline skips the credential probe", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath, offline: true },
      passingDeps({
        probeCredentials: async () => {
          throw new Error("must not be called");
        },
      }),
    );
    expect(byId(checks, "credentials")[0]?.status).toBe("ok");
  });

  test("a missing Markdown tasks folder hints to create it, not to fix task_query", async () => {
    const tasksDir = join(workspaceDir, "missing-tasks");
    const workspacePath = writeWorkspace(
      '[defaults]\ntracker = "markdown"\ntask_query = "*"\n',
      `MARKDOWN_TASKS_DIR=${tasksDir}\n`,
    );
    const deps = passingDeps();
    delete deps.dryRunQuery; // the real Markdown client
    const checks = await collectWorkerDoctorChecks({ workspacePath }, deps);
    const [query] = byId(checks, "query");
    expect(query?.status).toBe("fail");
    expect(query?.detail).toContain(`Markdown tasks directory not found: ${tasksDir}`);
    expect(query?.hint).toBe(
      `Create the folder ${tasksDir}, or set MARKDOWN_TASKS_DIR to an existing folder that holds the task files`,
    );
  });

  test("a hung query times out as a failing check", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({ probeTimeoutMs: 20, dryRunQuery: () => new Promise(() => {}) }),
    );
    expect(byId(checks, "query")[0]?.status).toBe("fail");
    expect(byId(checks, "query")[0]?.detail).toContain("timed out");
  });

  test("single-defaults mode layers process.env under the workspace .env", async () => {
    const workspacePath = writeWorkspace(
      `
[defaults]
tracker = "jira"
task_query = "project = X"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`,
      "JIRA_API_TOKEN=secret\n",
    );
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        processEnv: { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "bot@acme.com" },
      }),
    );
    expect(byId(checks, "credentials")[0]).toMatchObject({
      status: "ok",
      detail: "jira ([defaults])",
    });
    expect(byId(checks, "query")[0]?.detail).toBe("jira ([defaults]): 3 tasks match");
  });

  test("--offline skips network checks as warnings and makes no probe calls", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const fail = async (): Promise<never> => {
      throw new Error("network probe called under --offline");
    };
    const checks = await collectWorkerDoctorChecks(
      { workspacePath, offline: true },
      passingDeps({ dryRunQuery: fail, checkRepoAccess: fail, checkEntitlement: fail }),
    );
    for (const id of ["query", "repo", "entitlement"]) {
      const [check] = byId(checks, id);
      expect(check?.status).toBe("warn");
      expect(check?.detail).toContain("skipped (--offline)");
    }
    expect(renderReadinessReport(checks).hasFailures).toBe(false);
    expectHintsOnProblems(checks);
  });

  test("--offline still fails local problems such as missing credentials", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, "");
    const checks = await collectWorkerDoctorChecks({ workspacePath, offline: true }, passingDeps());
    expect(byId(checks, "credentials")[0]?.status).toBe("fail");
    expect(renderReadinessReport(checks).hasFailures).toBe(true);
  });

  test("an unreadable repository fails naming the [[repos]] entry", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, `${JIRA_ENV}\nGITHUB_TOKEN=ghp_test\n`);
    const seen: Array<string | undefined> = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkRepoAccess: async (_repo, env) => {
          seen.push(env.GITHUB_TOKEN);
          return { ok: false, reason: "GitHub API 404 for acme/backend" };
        },
      }),
    );
    const [repo] = byId(checks, "repo");
    expect(repo?.status).toBe("fail");
    expect(repo?.detail).toContain('[[repos]] "backend"');
    expect(repo?.detail).toContain("404");
    expect(repo?.hint).toContain("backend");
    expect(seen).toEqual(["ghp_test"]);
  });

  test("a thrown repository probe error fails and remaining checks run", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkRepoAccess: async () => {
          throw new Error("fetch failed: ETIMEDOUT");
        },
      }),
    );
    expect(byId(checks, "repo")[0]?.status).toBe("fail");
    expect(byId(checks, "repo")[0]?.detail).toContain("ETIMEDOUT");
    expect(byId(checks, "entitlement")[0]?.status).toBe("ok");
  });

  test.each([
    { valid: false, source: "none", message: "No automation license found." },
    { valid: false, source: "none", message: "Worker Pilot expired." },
  ])("invalid entitlement fails with its state: $message", async (license) => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({ checkEntitlement: async () => license }),
    );
    const [entitlement] = byId(checks, "entitlement");
    expect(entitlement?.status).toBe("fail");
    expect(entitlement?.detail).toBe(`none: ${license.message}`);
    expect(entitlement?.hint).toContain("devintern worker login");
  });

  test("an available Worker Pilot counts as entitled", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkEntitlement: async () => ({
          valid: true,
          source: "trial",
          message: "available",
          trialAvailable: true,
        }),
      }),
    );
    expect(byId(checks, "entitlement")[0]?.status).toBe("ok");
    expect(byId(checks, "entitlement")[0]?.detail).toBe(
      "Worker Pilot available; it starts when the worker starts",
    );
  });

  test("nobody signed in is an action, not a failure, and the closing line says one step is left", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkEntitlement: async () => ({
          valid: false,
          source: "none",
          message: "No automation license or Worker Pilot was found.",
          signInRequired: true,
        }),
      }),
    );
    const [entitlement] = byId(checks, "entitlement");
    expect(entitlement).toMatchObject({
      status: "action",
      detail: "Not started: sign in to begin your 14-day free Worker Pilot, no card required",
    });
    // A non-default workspace: the command names it. The interactive form
    // leads (it asks for the method); the headless form names one.
    expect(entitlement?.hint).toStartWith(
      `Sign in to start your free 14-day Worker Pilot: \`devintern worker login --workspace ${workspacePath}\``,
    );
    expect(entitlement?.hint).toContain(
      `\`devintern worker login --workspace ${workspacePath} github --no-wait\``,
    );
    const report = renderReadinessReport(checks);
    expect(report).toMatchObject({ hasFailures: false, hasActions: true });
    expect(report.lines).toContain(
      "👉 Automation entitlement — Not started: sign in to begin your 14-day free Worker Pilot, no card required",
    );
    expect(workerDoctorClosingLine(checks, report)).toStartWith(
      "👉 Setup is fine; one step left before the worker can start. Sign in to start your free 14-day Worker Pilot: `devintern worker login",
    );
  });

  test("a failure next to the sign-in action still fails", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkEntitlement: async () => ({
          valid: false,
          source: "none",
          message: "x",
          signInRequired: true,
        }),
        checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "fail" }),
      }),
    );
    const report = renderReadinessReport(checks);
    expect(report).toMatchObject({ hasFailures: true, hasActions: true });
    expect(workerDoctorClosingLine(checks, report)).toContain("Not ready");
  });

  test("an active Worker Pilot shows its end date", () => {
    const now = Date.parse("2026-11-26T12:00:00Z");
    const check = entitlementCheck(
      {
        valid: true,
        source: "trial",
        message: "active",
        trialEndsAt: "2026-12-10T12:00:00Z",
      },
      "devintern worker login",
      "hint",
      now,
    );
    expect(check).toMatchObject({
      status: "ok",
      detail: "Worker Pilot, active until 2026-12-10 (14 days left)",
    });
  });

  test.each(["srt", "smolvm"])(
    "AGENT_SANDBOX=%s fails with the removed-provider message",
    async (provider) => {
      const workspacePath = writeWorkspace(
        TEAMS_CONFIG,
        `${JIRA_ENV}\nAGENT_SANDBOX=${provider}\n`,
      );
      const checks = await collectWorkerDoctorChecks(
        { workspacePath },
        passingDeps({ checkSandbox: defaultCheckSandbox }),
      );
      const [sandbox] = byId(checks, "sandbox");
      expect(sandbox?.status).toBe("fail");
      expect(sandbox?.detail).toContain(`${provider}:`);
      expect(sandbox?.detail).toContain(`Sandbox provider "${provider}" has been removed`);
      expect(renderReadinessReport(checks).hasFailures).toBe(true);
    },
  );

  test("a running worker owns the busy dashboard port and gets an ok Worker row", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const dirs: string[] = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        isPortInUse: async () => true,
        workerStatus: (dir) => {
          dirs.push(dir);
          return { status: "running", pid: 1234, startedAt: "2026-11-22T10:00:00.000Z" };
        },
        dashboardServerPid: async () => 1234,
      }),
    );
    expect(dirs).toEqual([workspaceDir]);
    const [worker] = byId(checks, "worker");
    expect(worker?.status).toBe("ok");
    expect(worker?.detail).toBe("running (pid 1234, since 2026-11-22T10:00:00.000Z)");
    const [port] = byId(checks, "dashboard-port");
    expect(port?.status).toBe("ok");
    expect(port?.detail).toBe("127.0.0.1:4400 in use by the running worker");
    const report = renderReadinessReport(checks);
    expect(report.hasFailures).toBe(false);
    expect(report.hasWarnings).toBe(false);
    const closing = workerDoctorClosingLine(checks, report);
    expect(closing).toContain("already running");
    expect(closing).toContain("hot-reload");
    expect(closing).not.toContain("start it with");
    expect(closing).not.toContain("start the worker");
  });

  test.each([
    ["another process's dashboard", async () => 999],
    ["a non-dashboard listener", async () => undefined],
    [
      "a failing probe",
      async () => {
        throw new Error("boom");
      },
    ],
  ])("a running worker does not own a busy port held by %s", async (_name, dashboardServerPid) => {
    // Worker started on 4400; operator then edited dashboard_port (startup-only).
    const workspacePath = writeWorkspace(
      `[workspace]\ndashboard_port = 4555\n${TEAMS_CONFIG}`,
      JIRA_ENV,
    );
    const probed: number[] = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        isPortInUse: async () => true,
        workerStatus: () => ({ status: "running", pid: 1234 }),
        dashboardServerPid: async (port) => {
          probed.push(port);
          return dashboardServerPid();
        },
      }),
    );
    expect(probed).toEqual([4555]);
    const [port] = byId(checks, "dashboard-port");
    expect(port?.status).toBe("warn");
    expect(port?.detail).toContain("not the running worker (pid 1234)");
    expect(port?.hint).toContain("restart the worker");
    expect(renderReadinessReport(checks).hasWarnings).toBe(true);
  });

  test("the default ownership probe reads serverPid from a real dashboard", async () => {
    const { startDashboardServer } = await import("../src/dashboard-server");
    const server = startDashboardServer({
      port: 0,
      dbPath: join(workspaceDir, "queue.db"),
      workingDir: workspaceDir,
      workspaceDir,
      logDirs: [],
    });
    try {
      const run = (pid: number) =>
        collectWorkerDoctorChecks(
          {
            workspacePath: writeWorkspace(
              `[workspace]\ndashboard_port = ${server.port}\n${TEAMS_CONFIG}`,
              JIRA_ENV,
            ),
          },
          {
            ...passingDeps({ workerStatus: () => ({ status: "running", pid }) }),
            isPortInUse: undefined,
          },
        );
      // In-process dashboard: its pid is the worker's.
      const [owned] = byId(await run(process.pid), "dashboard-port");
      expect(owned?.status).toBe("ok");
      expect(owned?.detail).toContain("in use by the running worker");
      const [foreign] = byId(await run(process.pid + 1), "dashboard-port");
      expect(foreign?.status).toBe("warn");
    } finally {
      server.stop(true);
    }
  });

  test("an unverifiable worker (other PID namespace) warns and keeps the port row", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath, offline: true },
      passingDeps({
        isPortInUse: async () => true,
        workerStatus: () => ({ status: "unknown", pid: 7, reason: "pid-namespace" }),
      }),
    );
    const [worker] = byId(checks, "worker");
    expect(worker?.status).toBe("warn");
    expect(worker?.detail).toBe("unknown (cannot verify from this sandbox)");
    expect(worker?.hint).toContain("devintern worker status");
    const [port] = byId(checks, "dashboard-port");
    expect(port?.status).toBe("warn");
    expect(port?.detail).toContain("already in use");
    expectHintsOnProblems(checks);
    const report = renderReadinessReport(checks);
    expect(report.hasFailures).toBe(false);
    const closing = workerDoctorClosingLine(checks, report);
    expect(closing).toContain("could not tell whether a worker is already running");
    expect(closing).not.toContain("start it with");
    expect(closing).not.toContain("start the worker");
    expect(closing).not.toContain("stopped");
    // The `Setup:` line agrees with the closing line: no "start the worker".
    const { setup, summary } = setupStateFor(checks);
    expect(setup).toBe("ready");
    expect(summary).not.toContain("start the worker");
    expect(summary).toContain("could not be verified here");
    expect(summary).toContain("devintern worker status");
  });

  test.each([
    ["stopped", { status: "stopped" as const, pid: 99 }],
    ["no lock", { status: "unknown" as const }],
  ])("a %s worker adds no row and keeps the closing line", async (_name, status) => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({ workerStatus: () => status }),
    );
    expect(byId(checks, "worker")).toHaveLength(0);
    expect(workerDoctorClosingLine(checks, renderReadinessReport(checks))).toBe(
      "✅ Everything looks good — start the worker with `devintern worker`.",
    );
    const warned = [...checks, { id: "x", label: "x", status: "warn" as const, hint: "h" }];
    expect(workerDoctorClosingLine(warned, renderReadinessReport(warned))).toBe(
      "✅ Ready to run (with the warnings above) — start it with `devintern worker`.",
    );
  });

  test("a failing check wins over a running worker in the closing line", () => {
    const checks: ReadinessCheck[] = [
      { id: "worker", label: "Worker", status: "ok", detail: "running (pid 1)" },
      { id: "entitlement", label: "e", status: "fail", hint: "h" },
    ];
    expect(workerDoctorClosingLine(checks, renderReadinessReport(checks))).toContain("Not ready");
  });

  test("a busy dashboard port is a warning only", async () => {
    const workspacePath = writeWorkspace(
      `[workspace]\ndashboard_port = 4555\n${TEAMS_CONFIG}`,
      JIRA_ENV,
    );
    const ports: number[] = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        isPortInUse: async (port) => {
          ports.push(port);
          return true;
        },
      }),
    );
    expect(ports).toEqual([4555]);
    const [port] = byId(checks, "dashboard-port");
    expect(port?.status).toBe("warn");
    expect(port?.detail).toContain("4555");
    const report = renderReadinessReport(checks);
    expect(report.hasFailures).toBe(false);
    expect(report.hasWarnings).toBe(true);
    expectHintsOnProblems(checks);
  });

  test("zero repos, teams, and automations print zero counts and warn", async () => {
    const workspacePath = writeWorkspace(`[defaults]\ntracker = "jira"\n`);
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    expect(byId(checks, "workspace-config")[0]?.detail).toContain(
      "0 repos, 0 teams, 0 automations",
    );
    expect(byId(checks, "work-sources")[0]?.status).toBe("warn");
    expect(byId(checks, "work-sources")[0]?.detail).toContain("0 tracker queries");
    expect(renderReadinessReport(checks).hasFailures).toBe(false);
    expectHintsOnProblems(checks);
  });

  test("work sources count one tracker query in the singular", async () => {
    const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ENV);
    const checks = await collectWorkerDoctorChecks({ workspacePath }, passingDeps());
    expect(byId(checks, "work-sources")[0]?.detail).toContain("1 tracker query,");
  });

  describe("GitHub repository without a PR credential", () => {
    const reportFor = (checks: ReadinessCheck[]) =>
      buildWorkerDoctorReport(checks, {
        workspaceDir,
        offline: false,
        env: {},
        home: workspaceDir,
      });

    test("is an action with the consequence, and fix-credentials without relay OAuth", async () => {
      const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ONLY_ENV);
      const checks = await collectWorkerDoctorChecks(
        { workspacePath },
        passingDeps({
          processEnv: {},
          githubOAuthSupport: async () => "no",
        }),
      );
      expect(byId(checks, "credentials")[0]?.status).toBe("ok");
      const repo = byId(checks, "repo")[0];
      expect(repo?.status).toBe("action");
      expect(repo?.detail).toContain("branches push, pull requests cannot be opened");
      expect(repo?.detail).not.toMatch(/ghp_|gho_|ghu_/);
      expect(repo?.hint).toContain("GITHUB_TOKEN");
      expect(repo?.nextStep).toBeUndefined();
      const report = reportFor(checks);
      expect(report).toMatchObject({ result: "action_required", setup: "action_required" });
      const fix = report.nextSteps.find((step) => step.id === "fix-credentials");
      expect(fix?.command).toContain("--env-file");
      expect(fix?.message).toContain("branches push, pull requests cannot be opened");
    });

    test("offers the GitHub connect step when the relay supports sign-in", async () => {
      const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ONLY_ENV);
      const checks = await collectWorkerDoctorChecks(
        { workspacePath, noRelay: false },
        passingDeps({
          processEnv: {},
          githubOAuthSupport: async () => "yes",
        }),
      );
      const repo = byId(checks, "repo")[0];
      expect(repo?.status).toBe("action");
      expect(repo?.nextStep?.id).toBe("github_authorize");
      const report = reportFor(checks);
      expect(report).toMatchObject({ result: "action_required", setup: "action_required" });
      expect(report.nextSteps.map((step) => step.id)).toEqual(["github_authorize"]);
      expect(report.nextSteps[0]?.command).toContain(
        "devintern worker connect github --no-wait --json",
      );
    });

    test("--offline still reports the missing PR credential as an action", async () => {
      const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ONLY_ENV);
      const checks = await collectWorkerDoctorChecks(
        { workspacePath, offline: true },
        passingDeps({ processEnv: {} }),
      );
      const repo = byId(checks, "repo")[0];
      expect(repo?.status).toBe("action");
      expect(repo?.detail).toContain("skipped (--offline)");
      expect(repo?.detail).toContain("branches push, pull requests cannot be opened");
      expect(setupStateFor(checks).setup).toBe("action_required");
    });

    test.each([
      ["an explicit GITHUB_TOKEN", () => "GITHUB_TOKEN=ghp_configured\n"],
      [
        "a custom GitHub App",
        () => "GITHUB_APP_ID=12345\nGITHUB_APP_PRIVATE_KEY_PATH=/tmp/devintern-test-key.pem\n",
      ],
    ])("is unchanged with %s", async (_name, env) => {
      const workspacePath = writeWorkspace(TEAMS_CONFIG, `${JIRA_ONLY_ENV}\n${env()}`);
      const checks = await collectWorkerDoctorChecks(
        { workspacePath },
        passingDeps({ processEnv: {} }),
      );
      expect(byId(checks, "repo")[0]?.status).toBe("ok");
      expect(setupStateFor(checks).setup).toBe("ready");
    });

    test("is unchanged with a stored GitHub OAuth connection", async () => {
      await saveGitHubOAuthCredential(
        {
          version: 1,
          accessToken: "ghu_stored",
          clientId: "Iv1.test",
          login: "octocat",
          userId: 1,
        },
        { workspaceDir },
      );
      const workspacePath = writeWorkspace(TEAMS_CONFIG, JIRA_ONLY_ENV);
      const checks = await collectWorkerDoctorChecks(
        { workspacePath },
        passingDeps({ processEnv: {} }),
      );
      expect(byId(checks, "repo")[0]?.status).toBe("ok");
      expect(setupStateFor(checks).setup).toBe("ready");
    });

    test("the summary names every connection left, once each", () => {
      const row = { label: "x", status: "action" } as const;
      const github = { ...row, nextStep: { id: "github_authorize", message: "m", command: "c" } };
      const { summary } = setupStateFor([
        { ...row, id: "entitlement" },
        {
          ...row,
          id: "credentials",
          nextStep: { id: "jira_authorize", message: "m", command: "c" },
        },
        { ...github, id: "repo" },
        { ...github, id: "github-credential" },
      ]);
      expect(summary).toBe(
        "only signing in, connecting Jira, and connecting GitHub are left; nothing is broken.",
      );
    });

    test("the wizard finds a token that only a repo or team env layer has", () => {
      const saved = { ...process.env };
      for (const key of ["GITHUB_TOKEN", "GITHUB_APP_ID"]) delete process.env[key];
      try {
        const repo = '\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n';
        const defaults = '[defaults]\ntracker = "jira"\ntask_query = "q"\n';
        writeWorkspace(defaults + repo, JIRA_ONLY_ENV);
        expect(workspaceHasGitHubAccess(workspaceDir)).toBe(false);
        writeFileSync(join(workspaceDir, "app.env"), "GITHUB_TOKEN=ghp_repo\n", { mode: 0o600 });
        writeWorkspace(`${defaults}${repo}env_file = "app.env"\n`, JIRA_ONLY_ENV);
        expect(workspaceHasGitHubAccess(workspaceDir)).toBe(true);
        writeWorkspace(
          `${defaults}${repo}\n[[teams]]\nname = "web"\ntracker = "jira"\ntask_query = "q"\nrepo = "app"\nenv_file = "app.env"\n`,
          JIRA_ONLY_ENV,
        );
        expect(workspaceHasGitHubAccess(workspaceDir)).toBe(true);
      } finally {
        process.env = saved;
      }
    });

    test("non-GitHub remotes keep pass without a token", async () => {
      const workspacePath = writeWorkspace(
        TEAMS_CONFIG.replace(
          'remote = "git@github.com:acme/backend.git"',
          'remote = "git@gitlab.com:acme/backend.git"',
        ),
        JIRA_ONLY_ENV,
      );
      const checks = await collectWorkerDoctorChecks(
        { workspacePath },
        passingDeps({ processEnv: {} }),
      );
      expect(byId(checks, "repo")[0]?.status).toBe("ok");
      expect(setupStateFor(checks).setup).toBe("ready");
    });
  });
});

/** Hash every file under `dir` so the test can prove the doctor wrote nothing. */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const path = join(current, entry);
      if (statSync(path).isDirectory()) walk(path);
      else out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

describe("gitLsRemote SSH probe", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-doctor-ssh-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("runs ssh in BatchMode so a passphrase or host-key prompt cannot block", async () => {
    const argsFile = join(dir, "ssh-args");
    const fakeSsh = join(dir, "ssh");
    writeFileSync(fakeSsh, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nexit 255\n`);
    chmodSync(fakeSsh, 0o755);
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
    };
    delete env.GIT_SSH_COMMAND;
    delete env.GIT_SSH;

    const result = await gitLsRemote("git@github.com:acme/backend.git", env, 10_000);

    expect(result.ok).toBe(false);
    const args = readFileSync(argsFile, "utf8").split("\n");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("ConnectTimeout=10");
  });

  test("keeps a user-supplied GIT_SSH_COMMAND or GIT_SSH", () => {
    expect(gitProbeEnv({ GIT_SSH_COMMAND: "ssh -i key" }).GIT_SSH_COMMAND).toBe("ssh -i key");
    expect(gitProbeEnv({ GIT_SSH: "/usr/bin/plink" }).GIT_SSH_COMMAND).toBeUndefined();
    expect(gitProbeEnv({}).GIT_TERMINAL_PROMPT).toBe("0");
  });
});

describe("gitFailureCause", () => {
  const boilerplate =
    "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n";

  test("names a missing local path, not the trailing advice", () => {
    expect(
      gitFailureCause(
        `fatal: '/tmp/gone.git' does not appear to be a git repository\n${boilerplate}`,
      ),
    ).toBe("fatal: '/tmp/gone.git' does not appear to be a git repository");
  });

  test("names a GitHub repository that is not found", () => {
    expect(
      gitFailureCause(
        "remote: Repository not found.\nfatal: repository 'https://github.com/acme/gone.git/' not found\n",
      ),
    ).toBe("remote: Repository not found.");
  });

  test("names an ssh host-resolution failure", () => {
    expect(
      gitFailureCause(
        `ssh: Could not resolve hostname github.invalid: Name or service not known\n${boilerplate}`,
      ),
    ).toBe("ssh: Could not resolve hostname github.invalid: Name or service not known");
  });

  test("names a publickey denial", () => {
    expect(gitFailureCause(`git@github.com: Permission denied (publickey).\n${boilerplate}`)).toBe(
      "git@github.com: Permission denied (publickey).",
    );
  });

  test("strips URL userinfo", () => {
    const cause = gitFailureCause(
      "fatal: unable to access 'https://bot:ghs_secret123@github.com/acme/repo.git/': Could not resolve host: github.com\n",
    );
    expect(cause).toBe(
      "fatal: unable to access 'https://github.com/acme/repo.git/': Could not resolve host: github.com",
    );
    expect(cause).not.toContain("ghs_secret123");
  });

  test("falls back to the first non-empty line, and to nothing for empty stderr", () => {
    expect(gitFailureCause(boilerplate)).toBe("fatal: Could not read from remote repository.");
    expect(gitFailureCause("\n  something odd happened\nmore\n")).toBe("something odd happened");
    expect(gitFailureCause("")).toBeUndefined();
    expect(gitFailureCause(" \n\n")).toBeUndefined();
  });

  test("skips GitLab's empty remote: banner lines for the ERROR line", () => {
    const gitlab =
      "remote: \nremote: ========================================================================\nremote: \nremote: ERROR: The project you were looking for could not be found or you don't have permission to view it.\nremote: \nremote: ========================================================================\nremote: \n" +
      boilerplate;
    expect(gitFailureCause(gitlab)).toBe(
      "remote: ERROR: The project you were looking for could not be found or you don't have permission to view it.",
    );
    expect(gitFailureCause("remote: \nremote: -----\n")).toBeUndefined();
  });

  test("names a failed host key check instead of ssh's preamble", () => {
    expect(
      gitFailureCause(
        `No ED25519 host key is known for github.com and you have requested strict checking.\nHost key verification failed.\n${boilerplate}`,
      ),
    ).toBe("Host key verification failed.");
  });

  test("keeps the detail bounded", () => {
    const cause = gitFailureCause(`fatal: ${"x".repeat(500)}`);
    expect(cause?.length).toBeLessThanOrEqual(200);
    expect(cause).toContain("…");
  });

  test("keeps the reason after a long path", () => {
    const cause = gitFailureCause(
      `fatal: '/${"deep/".repeat(60)}gone.git' does not appear to be a git repository\n${boilerplate}`,
    );
    expect(cause?.length).toBeLessThanOrEqual(200);
    expect(cause).toStartWith("fatal: '/deep/");
    expect(cause).toEndWith("gone.git' does not appear to be a git repository");
  });
});

describe("default repository access check", () => {
  const repo = {
    name: "backend",
    remote: "https://github.com/acme/backend.git",
  } as Parameters<ReturnType<typeof createDefaultRepoAccessCheck>>[0];
  const env = { GITHUB_TOKEN: "fake-token" };
  const apiOk = async () => new Response("{}", { status: 200 });
  // Never the real dry-run push: it would reach github.com with a fake token.
  const pushOk = async () => ({ status: "ok" as const });

  const gitRefused = async () => ({
    ok: false as const,
    reason: "git ls-remote exited 128: remote: Write access to repository not granted.",
  });

  test("git refused with GITHUB_TOKEN: the token lacks Contents access", async () => {
    const check = createDefaultRepoAccessCheck(1_000, {
      fetch: apiOk,
      lsRemote: gitRefused,
      pushDryRun: pushOk,
      hasHelper: () => false,
    });
    const result = await check(repo, env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain(
      "can read acme/backend through the API, but git cannot clone it",
    );
    expect(result.reason).toContain("Write access to repository not granted");
    expect(result.reason).toContain("Git used GITHUB_TOKEN and was refused");
    expect(result.reason).toContain("Contents");
    expect(result.reason).not.toContain("gh auth setup-git");
  });

  test("git refused through the user's own helper: names the helper", async () => {
    const check = createDefaultRepoAccessCheck(1_000, {
      fetch: apiOk,
      lsRemote: gitRefused,
      pushDryRun: pushOk,
      hasHelper: () => true,
    });
    const result = await check(repo, env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("takes precedence over GITHUB_TOKEN");
  });

  test("passes when the API and git can read the repository and a dry-run push is accepted", async () => {
    const remotes: string[] = [];
    const check = createDefaultRepoAccessCheck(1_000, {
      fetch: apiOk,
      lsRemote: async (remote) => {
        remotes.push(remote);
        return { ok: true, detail: "remote reachable" };
      },
      pushDryRun: async (remote) => {
        remotes.push(`push ${remote}`);
        return { status: "ok" };
      },
      prProbe: async () => ({ status: "allowed" }),
    });
    expect(await check(repo, env)).toEqual({
      ok: true,
      detail: "GitHub acme/backend readable and writable (push verified, pull requests allowed)",
    });
    expect(remotes.sort()).toEqual([repo.remote, `push ${repo.remote}`]);
  });

  describe("pull-request probe", () => {
    const makeCheck = (prFetch: (url: string, init: RequestInit) => Promise<Response>) => {
      const bodies: string[] = [];
      const check = createDefaultRepoAccessCheck(1_000, {
        fetch: async (url, init) => {
          if (init.method === "POST") {
            bodies.push(String(init.body));
            return prFetch(url, init);
          }
          return apiOk();
        },
        lsRemote: async () => ({ ok: true, detail: "remote reachable" }),
        pushDryRun: async () => ({ status: "ok" }),
      });
      return { check, bodies };
    };

    test("403 credential denial fails naming the slug and the permission", async () => {
      const { check, bodies } = makeCheck(
        async () =>
          new Response(
            JSON.stringify({ message: "Resource not accessible by personal access token" }),
            { status: 403 },
          ),
      );
      const result = await check(repo, env);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toContain("can push to acme/backend but cannot open pull requests");
      expect(result.reason).toContain("Resource not accessible by personal access token");
      expect(result.reason).toContain("Pull requests: Read and write");
      expect(bodies.join()).not.toMatch(/head|base/);
    });

    test("422 means allowed", async () => {
      const { check } = makeCheck(async () => new Response("{}", { status: 422 }));
      expect(await check(repo, env)).toEqual({
        ok: true,
        detail: "GitHub acme/backend readable and writable (push verified, pull requests allowed)",
      });
    });

    test.each([
      ["rate limit", () => new Response('{"message":"API rate limit exceeded"}', { status: 403 })],
      ["5xx", () => new Response("{}", { status: 502 })],
      [
        "network error",
        () => {
          throw new Error("ECONNRESET");
        },
      ],
    ])("%s stays unknown and passes", async (_name, respond) => {
      const { check } = makeCheck(async () => respond());
      const result = await check(repo, env);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.detail).toContain("push verified");
      expect(result.detail).toContain("pull requests not verified");
    });
  });

  test("a token that can read but not push fails with the fix", async () => {
    const check = createDefaultRepoAccessCheck(1_000, {
      fetch: apiOk,
      lsRemote: async () => ({ ok: true, detail: "remote reachable" }),
      pushDryRun: async () => ({
        status: "denied",
        reason: "remote: Permission to acme/backend.git denied to someone.",
      }),
    });
    const result = await check(repo, env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain(
      "GITHUB_TOKEN can read acme/backend but cannot push branches or open pull requests",
    );
    expect(result.reason).toContain("Permission to acme/backend.git denied");
  });

  test("the API's permissions.push=false fails even when the dry run is inconclusive", async () => {
    const check = createDefaultRepoAccessCheck(1_000, {
      fetch: async () =>
        new Response(JSON.stringify({ permissions: { pull: true, push: false } }), {
          status: 200,
        }),
      lsRemote: async () => ({ ok: true, detail: "remote reachable" }),
      pushDryRun: async () => ({ status: "unknown", reason: "timed out after 1s" }),
    });
    const result = await check(repo, env);
    expect(result).toMatchObject({ ok: false });
  });

  test("an inconclusive dry run with push permission passes and says so", async () => {
    const check = createDefaultRepoAccessCheck(1_000, {
      fetch: async () =>
        new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 }),
      lsRemote: async () => ({ ok: true, detail: "remote reachable" }),
      pushDryRun: async () => ({ status: "unknown", reason: "timed out after 1s" }),
    });
    expect(await check(repo, env)).toEqual({
      ok: true,
      detail: "GitHub acme/backend readable; push not verified (timed out after 1s)",
    });
  });

  test("an API rejection is reported before the git result", async () => {
    const check = createDefaultRepoAccessCheck(1_000, {
      fetch: async () => new Response("{}", { status: 404 }),
      pushDryRun: pushOk,
      lsRemote: async () => ({ ok: true, detail: "remote reachable" }),
    });
    expect(await check(repo, env)).toEqual({
      ok: false,
      reason: "GitHub API 404 for acme/backend (missing or not visible to GITHUB_TOKEN)",
    });
  });
});

describe("repository access fixes by credential", () => {
  const PAT_URL = "https://github.com/settings/personal-access-tokens";
  const signIn = "the GitHub sign-in (DevIntern AI, octocat)";

  /** Doctor over the real repository probe, with its network calls stubbed. */
  async function diagnose(options: {
    ownerType?: "Organization" | "User";
    apiStatus?: number;
    pushDenied?: boolean;
    gitRefused?: boolean;
    gitReason?: string;
    remote?: string;
    helper?: boolean;
    env?: string;
  }) {
    await saveGitHubOAuthCredential(
      {
        version: 1,
        accessToken: "ghu_signin",
        clientId: "Iv1.test",
        login: "octocat",
        userId: 1,
      },
      { workspaceDir },
    );
    const workspacePath = writeWorkspace(
      TEAMS_CONFIG.replace("git@github.com:acme/backend.git", options.remote ?? "$&"),
      `${JIRA_ONLY_ENV}\n${options.env ?? ""}`,
    );
    const tokens: string[] = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({
        checkRepoAccess: createDefaultRepoAccessCheck(1_000, {
          fetch: async (_url, init) => {
            tokens.push(new Headers(init.headers).get("Authorization") ?? "");
            return Response.json(
              { owner: { type: options.ownerType ?? "Organization" } },
              { status: options.apiStatus ?? 200 },
            );
          },
          lsRemote: async () =>
            options.gitRefused
              ? { ok: false, reason: options.gitReason ?? "git ls-remote exited 128" }
              : { ok: true },
          hasHelper: () => options.helper ?? false,
          pushDryRun: async () =>
            options.pushDenied ? { status: "denied", reason: "remote: denied" } : { status: "ok" },
          prProbe: async () => ({
            status: "denied",
            reason: "Resource not accessible by integration",
          }),
        }),
      }),
    );
    const check = byId(checks, "repo")[0];
    const report = buildWorkerDoctorReport(checks, {
      workspaceDir,
      offline: false,
      env: {},
      home: workspaceDir,
    });
    const step = report.nextSteps.find((next) => next.id === "fix-repo-access");
    return { check, step, tokens };
  }

  test("sign-in token, PR denied on an organization repo: the organization's installations", async () => {
    const { check, step, tokens } = await diagnose({ ownerType: "Organization" });
    expect(tokens).toEqual(["Bearer ghu_signin"]);
    const url = "https://github.com/organizations/acme/settings/installations";
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain(
      `${signIn} can push to acme/backend but cannot open pull requests (GitHub: Resource not accessible by integration)`,
    );
    expect(check?.hint).toContain("An owner of acme must approve");
    expect(step).toMatchObject({ command: url, url });
    expect(`${check?.detail} ${step?.message}`).not.toContain("GITHUB_TOKEN");
    expect(step?.message).not.toContain("personal access token");
  });

  test("sign-in token, PR denied on a user repo: the user's installations", async () => {
    const { check, step } = await diagnose({ ownerType: "User" });
    const url = "https://github.com/settings/installations";
    expect(check?.hint).toContain(url);
    expect(step).toMatchObject({ command: url, url });
  });

  test.each([
    ["push denied", { pushDenied: true }, "cannot push branches or open pull requests"],
    [
      "git refused over HTTPS",
      { gitRefused: true, remote: "https://github.com/acme/backend.git" },
      "git cannot clone it",
    ],
  ])("sign-in token, %s: the organization's installations", async (_name, options, reason) => {
    const { check, step } = await diagnose(options);
    expect(check?.detail).toContain(signIn);
    expect(check?.detail).toContain(reason);
    expect(check?.detail).not.toContain("GITHUB_TOKEN");
    expect(step?.url).toBe("https://github.com/organizations/acme/settings/installations");
  });

  describe("git refused over SSH", () => {
    const TOKEN_ENV = "GITHUB_TOKEN=ghp_configured\n";
    const NO_KEY = "git ls-remote exited 128: git@github.com: Permission denied (publickey).";
    const USES_SSH =
      "This remote uses SSH, so git needs an SSH key and does not use the GitHub sign-in or GITHUB_TOKEN";
    const HTTPS_FIX =
      "change this repository's `remote` in workspace.toml to https://github.com/acme/backend.git";
    const MISSING_KEY = "Give the user that runs the worker an SSH key with access to acme/backend";

    /** Asserts what every SSH failure shares, and returns its hint. */
    async function sshHint(options: Parameters<typeof diagnose>[0]): Promise<string> {
      const { check, step } = await diagnose({ gitRefused: true, ...options });
      const who = options.env ? "GITHUB_TOKEN" : signIn;
      expect(check?.status).toBe("fail");
      expect(check?.detail).toEndWith(
        `: ${who} can read acme/backend through the API, but git cannot clone it (${options.gitReason})`,
      );
      const hint = check?.hint ?? "";
      expect(hint).toStartWith(USES_SSH);
      expect(hint).toContain(HTTPS_FIX);
      // The next step carries the same fix, with no token settings or App page added.
      expect(step?.message).toContain(hint);
      expect(step?.url).toBeUndefined();
      expect(step?.command).toStartWith("devintern worker doctor --json");
      const text = `${check?.detail} ${hint} ${step?.message}`;
      expect(text).not.toMatch(
        /gh auth login|credential helper|Contents|Read and write|personal.access.token|installation|StrictHostKeyChecking/i,
      );
      return hint;
    }

    test.each([
      ["sign-in, no helper", { helper: false }],
      ["sign-in, helper", { helper: true }],
      ["GITHUB_TOKEN, no helper", { helper: false, env: TOKEN_ENV }],
      ["GITHUB_TOKEN, helper", { helper: true, env: TOKEN_ENV }],
      ["ssh:// remote", { remote: "ssh://git@github.com/acme/backend.git" }],
    ])("no usable key, %s: asks for an SSH key", async (_name, options) => {
      const hint = await sshHint({ gitReason: NO_KEY, ...options });
      expect(hint).toContain(MISSING_KEY);
      expect(hint).toContain("`ssh -T git@github.com` tests it");
    });

    test.each([
      ["sign-in", {}],
      ["GITHUB_TOKEN", { env: TOKEN_ENV }],
    ])("untrusted host key, %s: says so, not that a key is missing", async (_name, options) => {
      const hint = await sshHint({
        gitReason: "git ls-remote exited 128: Host key verification failed.",
        ...options,
      });
      expect(hint).toContain("github.com's host key is not trusted yet");
      expect(hint).not.toContain(MISSING_KEY);
    });

    test.each([
      "git ls-remote timed out after 30s",
      "git ls-remote exited 128: ssh: connect to host github.com port 22: Connection timed out",
      "git ls-remote exited 128: ssh: Could not resolve hostname github.com: Name or service not known",
      "git ls-remote exited 128: Connection closed by 140.82.121.4 port 22",
    ])("connection failure (%s): points at reachability", async (gitReason) => {
      const hint = await sshHint({ gitReason });
      expect(hint).toContain("check that this host can reach github.com over SSH");
      expect(hint).not.toContain(MISSING_KEY);
    });
  });

  test("sign-in token, API 404: the App install page", async () => {
    const { check, step } = await diagnose({ apiStatus: 404 });
    const url = "https://github.com/apps/devintern-ai/installations/new";
    expect(check?.detail).toContain(`(missing or not visible to ${signIn})`);
    expect(check?.hint).toContain("not installed on acme/backend");
    expect(step).toMatchObject({ command: url, url });
  });

  test("sign-in token, another API failure: no token settings link", async () => {
    const { check, step } = await diagnose({ apiStatus: 401 });
    expect(check?.hint).toContain("devintern worker connect github --reauthorize");
    expect(step?.url).toBeUndefined();
    expect(step?.message).not.toContain("personal access token");
  });

  test.each([
    ["team", "payments", " --team payments"],
    ["workspace-wide", undefined, ""],
  ])(
    "sign-in token, API 401: reauthorizes the %s connection that was probed",
    async (_name, team, teamFlag) => {
      await saveGitHubOAuthCredential(
        { version: 1, accessToken: "ghu_probe", clientId: "Iv1.test", login: "bot", userId: 2 },
        { workspaceDir, ...(team ? { team } : {}) },
      );
      const wording = repoFailureWording("acme/backend", {
        DEVINTERN_WORKSPACE_DIR: workspaceDir,
        ...(team ? { DEVINTERN_WORKSPACE_TEAM: team } : {}),
      });
      const flags = `${teamFlag}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
      expect(flags).toContain(" --workspace ");
      expect(wording.apiRejected(401).signInFix?.hint).toBe(
        `Run \`devintern worker connect github --reauthorize${flags}\` to sign in again`,
      );
    },
  );

  test("explicit GITHUB_TOKEN, PR denied: write-access hint and the token settings link", async () => {
    const { check, step, tokens } = await diagnose({ env: "GITHUB_TOKEN=ghp_configured\n" });
    expect(tokens).toEqual(["Bearer ghp_configured"]);
    expect(check?.detail).toBe(
      '[[repos]] "backend" (git@github.com:acme/backend.git): ' +
        "GITHUB_TOKEN can push to acme/backend but cannot open pull requests (GitHub: Resource not accessible by integration). " +
        `Grant Pull requests: Read and write. ${githubTokenGrantHint("acme/backend")}`,
    );
    expect(check?.hint).toBe(githubTokenWriteHint());
    expect(check?.signInFix).toBeUndefined();
    expect(step).toMatchObject({ command: PAT_URL, url: PAT_URL });
  });
});

describe("gitLsRemote failure detail", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-doctor-lsremote-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a missing path remote reports the real cause", async () => {
    const result = await gitLsRemote(join(dir, "gone.git"), { ...process.env }, 10_000);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/^git ls-remote exited 128: /);
    expect(result.reason).toContain("does not appear to be a git repository");
    expect(result.reason).not.toContain("and the repository exists.");
  });

  test("a hung remote reports the timeout", async () => {
    const fakeSsh = join(dir, "ssh-hang");
    writeFileSync(fakeSsh, "#!/bin/sh\nexec sleep 5 </dev/null >/dev/null 2>&1\n");
    chmodSync(fakeSsh, 0o755);
    const result = await gitLsRemote(
      "git@github.com:acme/backend.git",
      { ...process.env, GIT_SSH_COMMAND: fakeSsh },
      300,
    );
    expect(result).toEqual({ ok: false, reason: "git ls-remote timed out after 0.3s" });
  });
});

describe("devintern worker doctor CLI", () => {
  const cliEnv = (extra: Record<string, string> = {}): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(JIRA_|AGENT_|LICENSE_KEY|DASHBOARD_PORT)/.test(key)) {
        env[key] = value;
      }
    }
    return {
      ...env,
      DEVINTERN_NO_UPDATE: "1",
      DEVINTERN_TELEMETRY_DISABLED: "1",
      // Any accidental network call fails fast instead of reaching the internet.
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ...extra,
    };
  };

  test("--offline exits 0 on a healthy workspace and changes no files", () => {
    const workspacePath = writeWorkspace(
      `[workspace]\ndashboard = false\n${TEAMS_CONFIG}`,
      `${JIRA_ENV}\nAGENT_SANDBOX=none\nAGENT_HARNESS=claude-code\nAGENT_CLI_PATH=/usr/bin/true\n`,
    );
    mkdirSync(join(workspaceDir, ".devintern-code"), { recursive: true });
    writeFileSync(join(workspaceDir, ".devintern-code", "queue.db"), "state");
    const before = snapshotTree(workspaceDir);
    const result = spawnSync(
      "bun",
      [
        join(import.meta.dir, "..", "src", "index.ts"),
        "worker",
        "doctor",
        "--workspace",
        workspacePath,
        "--offline",
      ],
      { cwd: workspaceDir, env: cliEnv(), encoding: "utf8", timeout: 60_000 },
    );
    expect(result.stdout).toContain("1 repo, 1 team, 1 automation");
    expect(result.stdout).toContain("skipped (--offline)");
    expect(result.status).toBe(0);
    expect(snapshotTree(workspaceDir)).toEqual(before);
  });

  test("a missing --workspace path exits 1 without a stack trace", () => {
    const missing = join(workspaceDir, "missing", "workspace.toml");
    const result = spawnSync(
      "bun",
      [
        join(import.meta.dir, "..", "src", "index.ts"),
        "worker",
        "doctor",
        "--workspace",
        missing,
        "--offline",
      ],
      // The harness check still runs; keep it off the developer's real agent CLI.
      {
        cwd: workspaceDir,
        env: cliEnv({ AGENT_CLI_PATH: "/usr/bin/true" }),
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`no workspace.toml at ${missing}`);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/\n\s+at .+:\d+:\d+/);
  });

  test.each([true, false])(
    "devintern doctor points to worker doctor only when a workspace exists (%s)",
    (withWorkspace) => {
      if (withWorkspace) writeWorkspace(TEAMS_CONFIG);
      const projectDir = mkdtempSync(join(tmpdir(), "worker-doctor-project-"));
      try {
        const result = spawnSync(
          "bun",
          [join(import.meta.dir, "..", "src", "index.ts"), "doctor"],
          {
            cwd: projectDir,
            env: cliEnv({ DEVINTERN_WORKSPACE_DIR: workspaceDir }),
            encoding: "utf8",
            timeout: 60_000,
          },
        );
        const pointer = result.stdout
          .split("\n")
          .filter((line) => line.includes("devintern worker doctor"));
        expect(pointer).toHaveLength(withWorkspace ? 1 : 0);
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );
});

describe("repository access with team credentials", () => {
  const remote = "https://github.com/acme/private.git";
  const team = (name: string, routing = 'repo = "backend"') => `
[[teams]]
name = "${name}"
tracker = "jira"
task_query = "project = ${name.toUpperCase()}"
env_file = "${name}.env"
${routing}
`;
  const config = (teams: string, extra = "") => `
[defaults]
tracker = "jira"
${teams}
[[repos]]
name = "backend"
remote = "${remote}"
${extra}
`;

  /** A private remote: only `GITHUB_TOKEN=team-token` can clone it. */
  async function run(
    toml: string,
    teamEnvs: Record<string, string>,
    support: "yes" | "no" = "yes",
  ) {
    for (const [name, text] of Object.entries(teamEnvs)) {
      writeFileSync(join(workspaceDir, `${name}.env`), `${JIRA_ENV}\n${text}\n`);
    }
    const probed: Array<string | undefined> = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath: writeWorkspace(toml, "") },
      passingDeps({
        githubOAuthSupport: async () => support,
        checkRepoAccess: async (_repo, env) => {
          probed.push(env.GITHUB_TOKEN);
          return env.GITHUB_TOKEN === "team-token"
            ? { ok: true }
            : {
                ok: false,
                reason:
                  "git ls-remote exited 128: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
              };
        },
      }),
    );
    return { probed, repos: byId(checks, "repo"), checks };
  }

  test("a token only in the team env_file is what the repository is probed with", async () => {
    const { probed, repos } = await run(config(team("platform")), {
      platform: "GITHUB_TOKEN=team-token",
    });
    expect(probed).toEqual(["team-token"]);
    expect(repos.map((check) => check.status)).toEqual(["ok"]);
  });

  test("a team whose runs cannot clone fails the repository, naming the team and the fix", async () => {
    // The routing team is not fixed to the repo, so ad-hoc and automation runs
    // borrow the single fixed platform team's credentials.
    const { probed, repos } = await run(config(team("platform") + team("mobile", "")), {
      platform: "GITHUB_TOKEN=team-token",
      mobile: "GITHUB_TOKEN=wrong-token",
    });
    expect(probed).toEqual(["team-token", "wrong-token"]);
    expect(repos).toHaveLength(1);
    expect(repos[0]?.status).toBe("fail");
    expect(repos[0]?.detail).toContain('runs for team "mobile"');
    expect(repos[0]?.hint).toContain('team "mobile"');
    expect(repos[0]?.hint).toContain("env_file");
  });

  test("an automation without a team env is probed without the team token", async () => {
    const twoTeams =
      config(team("platform") + team("mobile")) +
      `
[[automations]]
id = "nightly"
enabled = true
interval = "1h"
prompt = "triage"
repo = "backend"
open_pr = true
`;
    const { probed, repos } = await run(
      twoTeams,
      { platform: "GITHUB_TOKEN=team-token", mobile: "GITHUB_TOKEN=team-token" },
      "no",
    );
    expect(probed).toEqual(["team-token", undefined]);
    expect(repos.map((check) => check.status)).toEqual(["fail"]);
    expect(repos[0]?.detail).toContain("runs without a team");
  });

  test("teams that share one credential are probed once", async () => {
    const { probed, repos } = await run(config(team("platform") + team("mobile", "")), {
      platform: "GITHUB_TOKEN=team-token",
      mobile: "GITHUB_TOKEN=team-token",
    });
    expect(probed).toEqual(["team-token"]);
    expect(repos.map((check) => check.status)).toEqual(["ok"]);
  });

  test("a token only a routing team has is enough when nothing runs without a team", async () => {
    const { probed, repos, checks } = await run(config(team("platform", "")), {
      platform: "GITHUB_TOKEN=team-token",
    });
    expect(probed).toEqual(["team-token"]);
    expect(repos.map((check) => check.status)).toEqual(["ok"]);
    expect(checks.filter((check) => check.status === "action")).toEqual([]);
  });

  test("an open_pr = false automation still probes its no-team run env", async () => {
    const toml =
      config(team("platform", "")) +
      `
[[automations]]
id = "nightly"
enabled = true
interval = "1h"
prompt = "triage"
repo = "backend"
open_pr = false
`;
    const { probed, repos } = await run(toml, { platform: "GITHUB_TOKEN=team-token" }, "no");
    expect(probed).toEqual(["team-token", undefined]);
    expect(repos.map((check) => check.status)).toEqual(["fail"]);
    expect(repos[0]?.detail).toContain("runs without a team");
  });

  test("a team env_file token is probed for a non-GitHub (GitLab) remote too", async () => {
    const gitlab = `
[defaults]
tracker = "jira"
${team("platform")}
[[repos]]
name = "backend"
remote = "https://gitlab.com/acme/private.git"
`;
    writeFileSync(
      join(workspaceDir, "platform.env"),
      `${JIRA_ENV}\nGITLAB_CODE_HOST_TOKEN=team-token\n`,
    );
    const probed: Array<string | undefined> = [];
    const checks = await collectWorkerDoctorChecks(
      { workspacePath: writeWorkspace(gitlab, "") },
      passingDeps({
        githubOAuthSupport: async () => "no",
        checkRepoAccess: async (_repo, env) => {
          probed.push(env.GITLAB_CODE_HOST_TOKEN);
          return env.GITLAB_CODE_HOST_TOKEN === "team-token"
            ? { ok: true }
            : {
                ok: false,
                reason:
                  "git ls-remote exited 128: fatal: Authentication failed for 'https://gitlab.com/acme/private.git/'",
              };
        },
      }),
    );
    expect(probed).toEqual(["team-token"]);
    expect(byId(checks, "repo").map((check) => check.status)).toEqual(["ok"]);
  });
});

describe("a GitHub sign-in during a sign-in server outage", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("both credential rows ask to check the network, not to sign in", async () => {
    await saveGitHubOAuthCredential(
      {
        version: 1,
        accessToken: "ghu_expired",
        refreshToken: "ghr_stored",
        expiresAt: Date.now() - 1000,
        clientId: "Iv1.test",
        login: "octocat",
        userId: 1,
      },
      { workspaceDir },
    );
    saveRelayState(
      {
        relayUrl: "https://relay.test",
        customerId: "customer-1",
        connectedAt: "2026-01-01T00:00:00.000Z",
        registrations: [],
      },
      workspaceDir,
    );
    writeFileSync(
      authSessionPath(workspaceDir),
      JSON.stringify({
        accessToken: "session-access",
        refreshToken: "session-refresh",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        user: { id: "user-1", email: null, createdAt: null },
      }),
    );
    globalThis.fetch = (async () => {
      throw new TypeError("getaddrinfo EAI_AGAIN auth.test");
    }) as unknown as typeof fetch;
    const workspacePath = writeWorkspace(
      '[defaults]\ntracker = "github"\ntask_query = "is:open"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
      "GITHUB_REPO=acme/app\n",
    );

    const checks = await collectWorkerDoctorChecks(
      { workspacePath },
      passingDeps({ probeCredentials: undefined }),
    );

    const rows = checks.filter((check) => check.detail?.includes("sign-in server is unreachable"));
    expect(rows.map((row) => row.label).sort()).toEqual([
      "GitHub credential",
      "Tracker credentials",
    ]);
    for (const row of rows) {
      expect(row.hint).toContain("network connection");
      expect(row.hint).not.toContain("worker login");
    }
  });
});
