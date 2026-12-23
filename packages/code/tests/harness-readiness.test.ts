import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { ReadinessCheck } from "../src/lib/observability/readiness";
import { defaultCheckHarness, harnessEnvScopes } from "../src/lib/observability/harness-readiness";
import { buildWorkerDoctorReport } from "../src/lib/observability/readiness-json";
import { collectWorkerDoctorChecks } from "../src/lib/observability/worker-readiness";
import type { WorkerDoctorDeps } from "../src/lib/observability/worker-readiness";
import type { RepoConfig } from "../src/lib/workspace/config";

const ok = (id: string): ReadinessCheck => ({ id, label: id, status: "ok" });

const ONE_REPO = `
[defaults]
tracker = "jira"
task_query = "project = APP"

[[repos]]
name = "app"
remote = "git@github.com:acme/app.git"
env_file = "env/app.env"
`;

const JIRA_ENV = [
  "JIRA_BASE_URL=https://acme.atlassian.net",
  "JIRA_EMAIL=bot@acme.com",
  "JIRA_API_TOKEN=secret",
  "AGENT_HARNESS=claude-code",
].join("\n");

let workspaceDir: string;
let binDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "harness-readiness-"));
  binDir = mkdtempSync(join(tmpdir(), "harness-readiness-bin-"));
  mkdirSync(join(workspaceDir, "env"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

/** A stub agent executable at `binDir/<name>`. */
function fakeCli(name: string, mode = 0o755): string {
  const path = join(binDir, name);
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, mode);
  return path;
}

function writeWorkspace(options: { env?: string; repoEnv?: string } = {}): string {
  const configPath = join(workspaceDir, "workspace.toml");
  writeFileSync(configPath, ONE_REPO);
  writeFileSync(join(workspaceDir, ".env"), [JIRA_ENV, options.env ?? ""].join("\n"));
  if (options.repoEnv !== undefined) {
    writeFileSync(join(workspaceDir, "env", "app.env"), options.repoEnv);
  }
  return configPath;
}

/**
 * Doctor deps with every probe but the harness stubbed. The process env has
 * no CLI path and a PATH without any agent CLI, like the init process that
 * has not loaded the workspace `.env`.
 */
function doctorDeps(processEnv: Record<string, string | undefined>): WorkerDoctorDeps {
  return {
    processEnv,
    probeCredentials: async () => {},
    dryRunQuery: async () => 1,
    checkRepoAccess: async () => ({ ok: true }),
    checkEntitlement: async () => ({ valid: true, source: "entitlement", message: "" }),
    checkSandbox: async () => ok("sandbox"),
    checkGitIdentity: async () => ok("git-identity"),
    isPortInUse: async () => false,
    workerStatus: () => ({ status: "stopped" }),
  };
}

async function harnessRow(
  workspacePath: string,
  processEnv: Record<string, string | undefined> = { PATH: "/usr/bin:/bin" },
): Promise<ReadinessCheck | undefined> {
  const checks = await collectWorkerDoctorChecks({ workspacePath }, doctorDeps(processEnv));
  return checks.find((check) => check.id === "harness");
}

describe("worker doctor harness detection", () => {
  test("a CLI path set only in the workspace .env is installed", async () => {
    const cli = fakeCli("claude-custom");
    const workspacePath = writeWorkspace({ env: `CLAUDE_CODE_CLI_PATH=${cli}` });
    const row = await harnessRow(workspacePath);
    expect(row?.status).toBe("ok");
    expect(row?.detail).toBe("claude-code");
  });

  test("a CLI path set only in the repo env file is installed", async () => {
    const cli = fakeCli("claude-custom");
    const workspacePath = writeWorkspace({ repoEnv: `CLAUDE_CODE_CLI_PATH=${cli}\n` });
    const row = await harnessRow(workspacePath);
    expect(row?.status).toBe("ok");
    expect(row?.detail).toBe("claude-code");
  });

  test("a missing path in the workspace .env names the key, path, and file", async () => {
    const bogus = join(binDir, "no-such-claude");
    const workspacePath = writeWorkspace({ env: `CLAUDE_CODE_CLI_PATH=${bogus}` });
    const row = await harnessRow(workspacePath);
    expect(row?.status).toBe("fail");
    expect(row?.detail).toBe(
      `claude-code: CLAUDE_CODE_CLI_PATH=${bogus} (set in ${join(workspaceDir, ".env")}) does not exist`,
    );
    expect(row?.hint).toContain(join(workspaceDir, ".env"));
  });

  test("a non-executable path in the repo env file is reported against that file", async () => {
    const cli = fakeCli("claude-not-exec", 0o644);
    const repoEnvPath = join(workspaceDir, "env", "app.env");
    const workspacePath = writeWorkspace({ repoEnv: `CLAUDE_CODE_CLI_PATH=${cli}\n` });
    const row = await harnessRow(workspacePath);
    expect(row?.status).toBe("fail");
    expect(row?.detail).toBe(
      `claude-code: CLAUDE_CODE_CLI_PATH=${cli} (set in ${repoEnvPath}) is not executable`,
    );
  });

  test("the repo env file overrides a bad workspace path, like the task subprocess", async () => {
    const cli = fakeCli("claude-custom");
    const workspacePath = writeWorkspace({
      env: `CLAUDE_CODE_CLI_PATH=${join(binDir, "missing")}`,
      repoEnv: `CLAUDE_CODE_CLI_PATH=${cli}\n`,
    });
    const row = await harnessRow(workspacePath);
    expect(row?.status).toBe("ok");
  });

  const TEAM_TOML = `
[defaults]
tracker = "jira"

[[repos]]
name = "app"
remote = "git@github.com:acme/app.git"

[[teams]]
name = "platform"
tracker = "jira"
task_query = "project = APP"
repo = "app"
env_file = "env/platform.env"
`;

  function writeTeamWorkspace(teamEnv: string, extraToml = ""): string {
    const configPath = join(workspaceDir, "workspace.toml");
    writeFileSync(configPath, TEAM_TOML + extraToml);
    writeFileSync(join(workspaceDir, ".env"), JIRA_ENV);
    writeFileSync(join(workspaceDir, "env", "platform.env"), teamEnv);
    return configPath;
  }

  test("a CLI path set only in a team env_file is installed for that team's tasks", async () => {
    const cli = fakeCli("claude-custom");
    const row = await harnessRow(writeTeamWorkspace(`CLAUDE_CODE_CLI_PATH=${cli}\n`));
    expect(row?.status).toBe("ok");
    expect(row?.detail).toBe("claude-code");
  });

  test("a team env_file overriding a good path with a bad one fails against the team file", async () => {
    const cli = fakeCli("claude-custom");
    const bogus = join(binDir, "missing");
    const teamFile = join(workspaceDir, "env", "platform.env");
    writeFileSync(join(workspaceDir, "env", "app.env"), `CLAUDE_CODE_CLI_PATH=${cli}\n`);
    const configPath = writeTeamWorkspace(`CLAUDE_CODE_CLI_PATH=${bogus}\n`);
    writeFileSync(
      configPath,
      TEAM_TOML.replace(
        'remote = "git@github.com:acme/app.git"',
        'remote = "git@github.com:acme/app.git"\nenv_file = "env/app.env"',
      ),
    );
    const row = await harnessRow(configPath);
    expect(row?.status).toBe("fail");
    expect(row?.detail).toBe(
      `claude-code: CLAUDE_CODE_CLI_PATH=${bogus} (set in ${teamFile}) does not exist`,
    );
  });

  test("a repo with no fixed team is checked both plain and with a routed team's layers", async () => {
    const cli = fakeCli("claude-custom");
    const toml = TEAM_TOML.replace('repo = "app"\n', "");
    const configPath = writeTeamWorkspace(`CLAUDE_CODE_CLI_PATH=${cli}\n`);
    writeFileSync(configPath, toml);
    const row = await harnessRow(configPath);
    // Ad-hoc runs on "app" use the plain repo env, which has no CLI path.
    expect(row?.status).toBe("fail");
    expect(row?.detail).toStartWith('repo "app": ');
    expect(row?.detail).not.toContain('(team "platform")');
  });

  test("a primary configured only in the repo env is skipped by worker failover", async () => {
    const claude = fakeCli("claude-custom");
    fakeCli("codex");
    const workspacePath = writeWorkspace({
      env: "AGENT_HARNESS=claude-code,codex",
      repoEnv: `CLAUDE_CODE_CLI_PATH=${claude}\n`,
    });
    const row = await harnessRow(workspacePath, { PATH: `${binDir}:/usr/bin:/bin` });
    expect(row?.status).toBe("warn");
    expect(row?.detail).toStartWith('worker failover: Harness "claude-code" is not installed');
    expect(row?.hint).toContain("workspace .env");
  });

  test("a two-harness chain installed in the workspace env is ok", async () => {
    const claude = fakeCli("claude-custom");
    fakeCli("codex");
    const workspacePath = writeWorkspace({
      env: `AGENT_HARNESS=claude-code,codex\nCLAUDE_CODE_CLI_PATH=${claude}`,
    });
    const row = await harnessRow(workspacePath, { PATH: `${binDir}:/usr/bin:/bin` });
    expect(row?.status).toBe("ok");
    expect(row?.detail).toBe("claude-code, codex");
  });

  test("AGENT_CLI_PATH with a fallback entry warns: the pinned fallback runs that binary", async () => {
    const claude = fakeCli("claude-custom");
    fakeCli("codex");
    const workspacePath = writeWorkspace({
      env: `AGENT_HARNESS=claude-code,codex\nAGENT_CLI_PATH=${claude}`,
    });
    const row = await harnessRow(workspacePath, { PATH: `${binDir}:/usr/bin:/bin` });
    expect(row?.status).toBe("warn");
    expect(row?.detail).toBe(
      `codex: after failover the task runs AGENT_CLI_PATH=${claude} ` +
        `(set in ${join(workspaceDir, ".env")}) instead of its own CLI`,
    );
    expect(row?.hint).toContain("CLAUDE_CODE_CLI_PATH");
  });

  test("AGENT_CLI_PATH with a single-entry chain stays ok", async () => {
    const claude = fakeCli("claude-custom");
    const workspacePath = writeWorkspace({ env: `AGENT_CLI_PATH=${claude}` });
    const row = await harnessRow(workspacePath);
    expect(row?.status).toBe("ok");
    expect(row?.detail).toBe("claude-code");
  });

  test("an unreadable repo env_file is a fail row, not a crash (also --offline)", async () => {
    const repoEnvPath = join(workspaceDir, "env", "app.env");
    mkdirSync(repoEnvPath);
    const workspacePath = writeWorkspace();
    const checks = await collectWorkerDoctorChecks(
      { workspacePath, offline: true },
      doctorDeps({ PATH: "/usr/bin:/bin" }),
    );
    const row = checks.find((check) => check.id === "harness");
    expect(row?.status).toBe("fail");
    expect(row?.detail).toStartWith(`cannot read ${repoEnvPath}: `);
    expect(checks.some((check) => check.id === "sandbox")).toBe(true);
  });

  test("a CLI path left in this process but not in the spawn env does not count", async () => {
    const cli = fakeCli("claude-custom");
    const previous = process.env.CLAUDE_CODE_CLI_PATH;
    process.env.CLAUDE_CODE_CLI_PATH = cli;
    try {
      const workspacePath = writeWorkspace();
      const row = await harnessRow(workspacePath, { PATH: binDir });
      expect(row?.status).toBe("fail");
      expect(process.env.CLAUDE_CODE_CLI_PATH).toBe(cli);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_CLI_PATH;
      else process.env.CLAUDE_CODE_CLI_PATH = previous;
    }
  });
});

describe("defaultCheckHarness PATH detection", () => {
  test("finds the default CLI on PATH without any path override", async () => {
    fakeCli("claude");
    const env = { AGENT_HARNESS: "claude-code", PATH: `${binDir}:/usr/bin:/bin` };
    const row = await defaultCheckHarness(env);
    expect(row).toEqual({
      id: "harness",
      label: "Agent harness",
      status: "ok",
      detail: "claude-code",
    });
  });

  test("reports the resolver's not-installed message when nothing is on PATH", async () => {
    const env = { AGENT_HARNESS: "claude-code", PATH: binDir };
    const row = await defaultCheckHarness(env, harnessEnvScopes(env, workspaceDir));
    expect(row.status).toBe("fail");
    expect(row.detail).toContain('Harness "claude-code" is not installed (looked for "claude")');
  });

  test("reports the failing repo when repos disagree", async () => {
    const cli = fakeCli("claude-custom");
    const bogus = join(binDir, "missing");
    const repos = [
      { name: "good", remote: "r", env: { CLAUDE_CODE_CLI_PATH: cli } },
      { name: "bad", remote: "r", env: { CLAUDE_CODE_CLI_PATH: bogus } },
    ] as unknown as RepoConfig[];
    const env = { AGENT_HARNESS: "claude-code", PATH: binDir };
    const config = { repos, teams: [], routing: [] };
    const row = await defaultCheckHarness(env, harnessEnvScopes(env, workspaceDir, config));
    expect(row.status).toBe("fail");
    expect(row.detail).toStartWith(`repo "bad": claude-code: CLAUDE_CODE_CLI_PATH=${bogus}`);
    expect(row.detail).toContain('[repos.env] of "bad"');
  });
});

describe("defaultCheckHarness per-repository harness", () => {
  const repoWith = (harness: string) =>
    ({
      repos: [{ name: "app", env: { AGENT_HARNESS: harness } } as unknown as RepoConfig],
      teams: [],
      routing: [],
    }) as Parameters<typeof harnessEnvScopes>[2];

  const check = (harness: string) => {
    const env = { AGENT_HARNESS: "claude-code", PATH: `${binDir}:/usr/bin:/bin` };
    return defaultCheckHarness(env, harnessEnvScopes(env, workspaceDir, repoWith(harness)));
  };

  test("lists a repo whose harness differs from the worker default", async () => {
    fakeCli("claude");
    fakeCli("opencode");
    const row = await check("opencode");
    expect(row.status).toBe("ok");
    expect(row.detail).toBe('claude-code; repo "app" runs opencode (worker default: claude-code)');
  });

  test("flags an uninstalled repo harness", async () => {
    fakeCli("claude");
    const row = await check("opencode");
    expect(row.status).toBe("fail");
    expect(row.detail).toContain('Harness "opencode" is not installed');
    expect(row.hint).toContain('[repos.env] of "app"');
  });

  test("flags an unknown repo harness even with a usable fallback", async () => {
    fakeCli("claude");
    const row = await check("nope,claude-code");
    expect(row.status).toBe("fail");
    expect(row.detail).toContain('Unknown agent harness "nope"');
  });
});

describe("harness check: agent sign-in", () => {
  /** A `claude` stub answering `auth status`, logging one line per probe. */
  function claudeStub(body: string): string {
    const path = join(binDir, "claude");
    writeFileSync(path, `#!/bin/sh\necho probe >> "${join(binDir, "probes")}"\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }
  const SIGNED_OUT = `echo '{"loggedIn": false}'\nexit 1`;
  const env = (extra: Record<string, string> = {}) => ({
    AGENT_HARNESS: "claude-code",
    PATH: `${binDir}:/usr/bin:/bin`,
    ...extra,
  });
  const check = (values: Record<string, string>, loginHidden = false) =>
    defaultCheckHarness(values, undefined, { loginHidden });

  test("a signed-out primary agent is an action with the sign-in command", async () => {
    claudeStub(SIGNED_OUT);
    const result = await check(env());
    expect(result.status).toBe("action");
    expect(result.detail).toBe("claude-code: installed but not signed in");
    expect(result.hint).toContain("run `claude`, then `/login`");
    expect(result.hint).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(result.signedOut).toEqual({ name: "claude-code", displayName: "Claude Code" });
  });

  test("signed in, no clear answer, or a token in the environment all pass", async () => {
    claudeStub(`echo '{"loggedIn": true}'`);
    expect((await check(env())).status).toBe("ok");
    claudeStub("exit 0");
    expect((await check(env())).status).toBe("ok");
    claudeStub("echo 'unknown command' >&2\nexit 1");
    expect((await check(env())).status).toBe("ok");
    claudeStub(SIGNED_OUT);
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      expect((await check(env({ [key]: "x" }))).status).toBe("ok");
    }
  });

  test("OpenCode with no stored credentials passes: it can run without a login", async () => {
    fakeCli("opencode");
    for (const key of [{}, { AZURE_API_KEY: "x" }] as Record<string, string>[]) {
      const result = await check(env({ AGENT_HARNESS: "opencode", HOME: binDir, ...key }));
      expect(result.status).toBe("ok");
    }
  });

  test("Codex saying Not logged in passes only with a custom model provider", async () => {
    const codex = fakeCli("codex");
    writeFileSync(codex, "#!/bin/sh\necho 'Not logged in'\nexit 1\n");
    const codexHome = join(binDir, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    const status = async (config: string) => {
      writeFileSync(join(codexHome, "config.toml"), config);
      const values = env({ AGENT_HARNESS: "codex", CODEX_HOME: codexHome });
      return (await check(values)).status;
    };
    expect(await status('model_provider = "mine"')).toBe("ok");
    expect(await status('profile = "p"\n[profiles.p]\nmodel_provider = "mine"')).toBe("ok");
    expect(await status('model_provider = "openai"')).toBe("action");
    expect(await status('[profiles.unused]\nmodel_provider = "mine"')).toBe("action");
  });

  test("Codex signed out: CODEX_API_KEY counts as a login, OPENAI_API_KEY does not", async () => {
    const codex = fakeCli("codex");
    writeFileSync(codex, "#!/bin/sh\necho 'Not logged in'\nexit 1\n");
    const status = async (key: string) =>
      (await check(env({ AGENT_HARNESS: "codex", CODEX_HOME: binDir, [key]: "sk-x" }))).status;
    expect(await status("OPENAI_API_KEY")).toBe("action");
    expect(await status("CODEX_API_KEY")).toBe("ok");
  });

  test("a sandbox that may hide the login only warns", async () => {
    claudeStub(SIGNED_OUT);
    const result = await check(env(), true);
    expect(result.status).toBe("warn");
    expect(result.detail).toContain("cannot verify the sign-in from this sandbox");
    expect(result.signedOut).toBeUndefined();
  });

  test("a signed-out entry with a usable one in the chain only warns", async () => {
    claudeStub(SIGNED_OUT);
    const codex = fakeCli("codex");
    const chain = env({ AGENT_HARNESS: "claude-code,codex", CODEX_CLI_PATH: codex });
    const result = await check(chain);
    expect(result.status).toBe("warn");
    expect(result.detail).toContain("claude-code: not signed in");

    writeFileSync(codex, "#!/bin/sh\necho 'Not logged in'\nexit 1\n");
    expect((await check(chain)).status).toBe("action");
  });

  test("repo scopes use their own env, and each distinct probe runs once", async () => {
    claudeStub(SIGNED_OUT);
    const repo = (name: string, values: Record<string, string> = {}) =>
      ({ name, env: values }) as unknown as RepoConfig;
    const scoped = (repos: RepoConfig[]) =>
      defaultCheckHarness(
        env(),
        harnessEnvScopes(env(), workspaceDir, { repos, teams: [], routing: [] }),
        { loginHidden: false },
      );
    const probes = () => readFileSync(join(binDir, "probes"), "utf8").trim().split("\n").length;

    expect((await scoped([repo("a"), repo("b")])).status).toBe("action");
    expect(probes()).toBe(1);

    const mixed = await scoped([repo("a"), repo("b", { ANTHROPIC_API_KEY: "x" })]);
    expect(mixed.status).toBe("action");
    expect(mixed.detail).toStartWith('repo "a": ');
  });

  test("doctor reports action_required with a sign-in-agent step", async () => {
    claudeStub(SIGNED_OUT);
    const configPath = writeWorkspace({ env: `PATH=${binDir}:/usr/bin:/bin` });
    const collect = (workerStatus: WorkerDoctorDeps["workerStatus"], offline = false) =>
      collectWorkerDoctorChecks(
        { workspacePath: configPath, offline },
        {
          ...doctorDeps({ PATH: "/usr/bin:/bin" }),
          workerStatus,
          // Pin the sandbox detection: the test runner may itself be sandboxed.
          checkHarness: (values, scopes, signIn) =>
            defaultCheckHarness(values, scopes, { loginHidden: false, ...signIn }),
        },
      );

    const checks = await collect(() => ({ status: "stopped" }), true);
    const report = buildWorkerDoctorReport(checks, { workspaceDir, offline: true, env: {} });
    expect(report.checks.find((row) => row.name === "harness")?.status).toBe("action");
    expect(report.setup).toBe("action_required");
    expect(report.summary).toContain("signing in the agent");
    const step = report.nextSteps.find((next) => next.id === "sign-in-agent");
    expect(step?.command).toStartWith("devintern worker doctor --json");
    expect(report.nextSteps.map((next) => next.id)).not.toContain("service");

    const hidden = await collect(() => ({ status: "unknown", reason: "pid-namespace" }));
    expect(hidden.find((row) => row.id === "harness")?.status).toBe("warn");
  });
});
