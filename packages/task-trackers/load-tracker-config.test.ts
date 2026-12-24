import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_TRELLO_API_KEY,
  loadEnvFromConfigDir,
  loadTrackerConfig,
  parseGitHubRepo,
  parseTrackerConfigFromEnv,
  sanitizeDomain,
} from "./src/config/load-tracker-config.ts";

const TRACKER_ENV_KEYS = [
  "TASK_TRACKER",
  "MARKDOWN_TASKS_DIR",
  "JIRA_BASE_URL",
  "JIRA_EMAIL",
  "JIRA_API_TOKEN",
  "JIRA_DEFAULT_PROJECT_KEY",
  "LINEAR_API_KEY",
  "LINEAR_DEFAULT_TEAM_KEY",
  "TRELLO_API_KEY",
  "TRELLO_API_TOKEN",
  "TRELLO_DEFAULT_BOARD_ID",
  "TRELLO_DEFAULT_LIST_NAME",
  "AZURE_DEVOPS_ORG",
  "AZURE_DEVOPS_PAT",
  "AZURE_DEVOPS_PROJECT",
  "ASANA_API_TOKEN",
  "ASANA_DEFAULT_PROJECT_GID",
  "GITHUB_TOKEN",
  "GITHUB_REPO",
  "GITHUB_OWNER",
  "DEVINTERN_VERBOSE",
] as const;

type EnvSnapshot = Record<string, string | undefined>;

function snapshotEnv(): EnvSnapshot {
  const saved: EnvSnapshot = {};
  for (const key of TRACKER_ENV_KEYS) {
    saved[key] = process.env[key];
  }
  return saved;
}

function restoreEnv(saved: EnvSnapshot): void {
  for (const key of TRACKER_ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function setEnv(values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

describe("sanitizeDomain", () => {
  test("strips protocol and trailing slashes", () => {
    expect(sanitizeDomain("https://acme.atlassian.net/")).toBe("acme.atlassian.net");
    expect(sanitizeDomain("http://acme.atlassian.net")).toBe("acme.atlassian.net");
    expect(sanitizeDomain("acme.atlassian.net")).toBe("acme.atlassian.net");
  });
});

describe("parseGitHubRepo", () => {
  test("parses owner/repo format", () => {
    expect(parseGitHubRepo("acme/my-app")).toEqual({
      owner: "acme",
      repo: "my-app",
      repository: "acme/my-app",
    });
  });

  test("supports legacy GITHUB_OWNER fallback", () => {
    expect(parseGitHubRepo("my-app", "acme")).toEqual({
      owner: "acme",
      repo: "my-app",
      repository: "acme/my-app",
    });
  });

  test("throws on invalid repo value", () => {
    expect(() => parseGitHubRepo("not-a-valid-repo")).toThrow(/Invalid GITHUB_REPO/);
    expect(() => parseGitHubRepo("/missing-owner")).toThrow(/Invalid GITHUB_REPO/);
  });
});

describe("parseTrackerConfigFromEnv", () => {
  let savedEnv: EnvSnapshot;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    for (const key of TRACKER_ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    restoreEnv(savedEnv);
  });

  test("defaults to jira backend", () => {
    setEnv({
      JIRA_BASE_URL: "https://acme.atlassian.net",
      JIRA_EMAIL: "user@example.com",
      JIRA_API_TOKEN: "token",
      JIRA_DEFAULT_PROJECT_KEY: "ACME",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.backend.type).toBe("jira");
    expect(config.jira).toEqual({
      domain: "acme.atlassian.net",
      email: "user@example.com",
      apiToken: "token",
      defaultProjectKey: "ACME",
      verbose: false,
    });
  });

  test("throws when jira env is incomplete", () => {
    setEnv({
      JIRA_BASE_URL: "https://acme.atlassian.net",
      JIRA_EMAIL: "user@example.com",
    });

    expect(() => parseTrackerConfigFromEnv()).toThrow(/Missing required environment variables/);
  });

  test("parses linear config", () => {
    setEnv({
      TASK_TRACKER: "linear",
      LINEAR_API_KEY: "lin_api_test",
      LINEAR_DEFAULT_TEAM_KEY: "ENG",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.backend.type).toBe("linear");
    expect(config.linear).toEqual({
      apiKey: "lin_api_test",
      defaultTeamKey: "ENG",
    });
  });

  test("parses trello config with bundled api key fallback", () => {
    setEnv({
      TASK_TRACKER: "trello",
      TRELLO_API_TOKEN: "trello-token",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.backend.type).toBe("trello");
    expect(config.trello?.apiKey).toBe(BUNDLED_TRELLO_API_KEY);
    expect(config.trello?.apiToken).toBe("trello-token");
  });

  test("throws when trello token is missing", () => {
    setEnv({ TASK_TRACKER: "trello" });
    expect(() => parseTrackerConfigFromEnv()).toThrow(/Trello backend requires TRELLO_API_TOKEN/);
  });

  test("parses azure devops config", () => {
    setEnv({
      TASK_TRACKER: "azure-devops",
      AZURE_DEVOPS_ORG: "my-org",
      AZURE_DEVOPS_PAT: "pat-token",
      AZURE_DEVOPS_PROJECT: "MyProject",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.backend.type).toBe("azure-devops");
    expect(config.azureDevOps).toEqual({
      organization: "my-org",
      pat: "pat-token",
      defaultProject: "MyProject",
    });
  });

  test("parses asana config", () => {
    setEnv({
      TASK_TRACKER: "asana",
      ASANA_API_TOKEN: "asana-pat",
      ASANA_DEFAULT_PROJECT_GID: "12345",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.backend.type).toBe("asana");
    expect(config.asana).toEqual({
      apiToken: "asana-pat",
      defaultProjectGid: "12345",
    });
  });

  test("parses github config", () => {
    setEnv({
      TASK_TRACKER: "github",
      GITHUB_TOKEN: "ghp_test",
      GITHUB_REPO: "acme/my-app",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.backend.type).toBe("github");
    expect(config.github).toEqual({
      token: "ghp_test",
      owner: "acme",
      repo: "my-app",
      repository: "acme/my-app",
    });
  });

  test("parses markdown config", () => {
    setEnv({
      TASK_TRACKER: "markdown",
      MARKDOWN_TASKS_DIR: ".tasks",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.backend.type).toBe("markdown");
    expect(config.backend.directory).toBe(".tasks");
  });

  test("reads DEVINTERN_VERBOSE env var", () => {
    setEnv({
      JIRA_BASE_URL: "https://acme.atlassian.net",
      JIRA_EMAIL: "user@example.com",
      JIRA_API_TOKEN: "token",
      JIRA_DEFAULT_PROJECT_KEY: "ACME",
      DEVINTERN_VERBOSE: "1",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.verbose).toBe(true);
    expect(config.jira?.verbose).toBe(true);
  });

  test("defaults verbose to false when DEVINTERN_VERBOSE is unset", () => {
    setEnv({
      JIRA_BASE_URL: "https://acme.atlassian.net",
      JIRA_EMAIL: "user@example.com",
      JIRA_API_TOKEN: "token",
      JIRA_DEFAULT_PROJECT_KEY: "ACME",
    });

    const config = parseTrackerConfigFromEnv();
    expect(config.verbose).toBe(false);
    expect(config.jira?.verbose).toBe(false);
  });
});

describe("GITHUB_OWNER deprecation warning", () => {
  const MODULE = join(import.meta.dir, "src/config/load-tracker-config.ts");

  /** Load the GitHub config twice in a fresh process, since the warning is once per process. */
  async function loadTwice(env: Record<string, string>) {
    const script = `
      const { parseTrackerConfigFromEnv } = await import(${JSON.stringify(MODULE)});
      parseTrackerConfigFromEnv();
      const { github, deprecations } = parseTrackerConfigFromEnv();
      console.log(JSON.stringify({ ...github, deprecations }));
    `;
    const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH, TASK_TRACKER: "github", GITHUB_TOKEN: "ghp_test", ...env },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  test("warns exactly once on stderr and keeps stdout clean", async () => {
    const result = await loadTwice({ GITHUB_REPO: "my-app", GITHUB_OWNER: "acme" });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      token: "ghp_test",
      owner: "acme",
      repo: "my-app",
      repository: "acme/my-app",
      // Still reported on the second load, when stderr stays quiet.
      deprecations: ["GITHUB_OWNER is deprecated; set GITHUB_REPO=acme/my-app instead"],
    });
    expect(result.stderr.trim()).toBe(
      "⚠️  GITHUB_OWNER is deprecated; set GITHUB_REPO=acme/my-app instead",
    );
  }, 30_000);

  test.each([
    ["GITHUB_OWNER is ignored", { GITHUB_OWNER: "other" }],
    ["GITHUB_OWNER is unset", {}],
  ])(
    "stays silent for owner/repo when %s",
    async (_name, env) => {
      const result = await loadTwice({ GITHUB_REPO: "acme/my-app", ...env });
      expect(result.exitCode).toBe(0);
      const config = JSON.parse(result.stdout);
      expect(config.repository).toBe("acme/my-app");
      expect(config.deprecations).toBeUndefined();
      expect(result.stderr).toBe("");
    },
    30_000,
  );

  test.each(["", "   "])(
    "fails without warning when GITHUB_OWNER is %j",
    async (owner) => {
      const result = await loadTwice({ GITHUB_REPO: "my-app", GITHUB_OWNER: owner });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Invalid GITHUB_REPO "my-app"');
      expect(result.stderr).not.toContain("is deprecated; set GITHUB_REPO=my-app");
      expect(result.stderr).not.toContain("⚠️");
    },
    30_000,
  );
});

describe("loadEnvFromConfigDir", () => {
  let savedEnv: EnvSnapshot;
  let tempRoot: string;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    tempRoot = mkdtempSync(join(tmpdir(), "task-trackers-env-"));
  });

  afterEach(() => {
    restoreEnv(savedEnv);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("loads values from config dir .env and strips quotes", async () => {
    const configDir = ".devintern-test";
    mkdirSync(join(tempRoot, configDir), { recursive: true });
    writeFileSync(
      join(tempRoot, configDir, ".env"),
      [
        "# comment line",
        'JIRA_EMAIL="quoted@example.com"',
        "JIRA_API_TOKEN=plain-token",
        "EMPTY=",
      ].join("\n"),
    );

    await loadEnvFromConfigDir(configDir, tempRoot);

    expect(process.env.JIRA_EMAIL).toBe("quoted@example.com");
    expect(process.env.JIRA_API_TOKEN).toBe("plain-token");
  });

  test("is a no-op when .env file is missing", async () => {
    delete process.env.JIRA_EMAIL;
    await loadEnvFromConfigDir(".missing-config-dir", tempRoot);
    expect(process.env.JIRA_EMAIL).toBeUndefined();
  });

  test("finds .env in parent directory", async () => {
    const configDir = ".devintern-test";
    const childDir = join(tempRoot, "src", "components");
    mkdirSync(childDir, { recursive: true });
    mkdirSync(join(tempRoot, configDir), { recursive: true });
    writeFileSync(join(tempRoot, configDir, ".env"), "JIRA_EMAIL=parent@example.com\n");

    delete process.env.JIRA_EMAIL;
    await loadEnvFromConfigDir(configDir, childDir);

    expect(process.env.JIRA_EMAIL).toBe("parent@example.com");
  });

  test("prefers nearest .env over parent .env", async () => {
    const configDir = ".devintern-test";
    const childDir = join(tempRoot, "src");
    mkdirSync(childDir, { recursive: true });
    mkdirSync(join(tempRoot, configDir), { recursive: true });
    mkdirSync(join(childDir, configDir), { recursive: true });
    writeFileSync(join(tempRoot, configDir, ".env"), "JIRA_EMAIL=parent@example.com\n");
    writeFileSync(join(childDir, configDir, ".env"), "JIRA_EMAIL=child@example.com\n");

    delete process.env.JIRA_EMAIL;
    await loadEnvFromConfigDir(configDir, childDir);

    expect(process.env.JIRA_EMAIL).toBe("child@example.com");
  });

  test("defaults to cwd when baseDir is omitted", async () => {
    // guard-git-state forbids process.chdir, so put the fixture directly under
    // the test process cwd instead of changing into a temp directory. This is
    // the production path for `devpm` with no --dir (pm/lib/config.ts passes
    // an undefined baseDir to loadTrackerConfig).
    const configDir = `.devintern-cwd-test-${process.pid}`;
    const configPath = join(process.cwd(), configDir);
    mkdirSync(configPath, { recursive: true });
    writeFileSync(join(configPath, ".env"), "JIRA_EMAIL=cwd@example.com\n");

    try {
      delete process.env.JIRA_EMAIL;
      await loadEnvFromConfigDir(configDir);

      expect(process.env.JIRA_EMAIL).toBe("cwd@example.com");
    } finally {
      rmSync(configPath, { recursive: true, force: true });
    }
  });

  test("searches from explicit baseDir instead of cwd", async () => {
    const configDir = ".devintern-test";
    const projectDir = join(tempRoot, "project");
    mkdirSync(join(projectDir, configDir), { recursive: true });
    writeFileSync(join(projectDir, configDir, ".env"), "JIRA_EMAIL=basedir@example.com\n");

    // cwd (tempRoot) has no .env; only the explicit baseDir does.
    delete process.env.JIRA_EMAIL;
    await loadEnvFromConfigDir(configDir, projectDir);

    expect(process.env.JIRA_EMAIL).toBe("basedir@example.com");
  });

  test("finds plain .env when config dir .env is missing", async () => {
    const childDir = join(tempRoot, "src");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(join(tempRoot, ".env"), "JIRA_EMAIL=plain@example.com\n");

    delete process.env.JIRA_EMAIL;
    await loadEnvFromConfigDir(".missing-config-dir", childDir);

    expect(process.env.JIRA_EMAIL).toBe("plain@example.com");
  });
});

describe("loadTrackerConfig", () => {
  let savedEnv: EnvSnapshot;
  let tempRoot: string;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    tempRoot = mkdtempSync(join(tmpdir(), "task-trackers-load-"));

    for (const key of TRACKER_ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    restoreEnv(savedEnv);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("loads env file then parses tracker config", async () => {
    const configDir = ".devintern-pm";
    mkdirSync(join(tempRoot, configDir), { recursive: true });
    writeFileSync(
      join(tempRoot, configDir, ".env"),
      [
        "TASK_TRACKER=linear",
        "LINEAR_API_KEY=lin_api_from_file",
        "LINEAR_DEFAULT_TEAM_KEY=PLAT",
      ].join("\n"),
    );

    const config = await loadTrackerConfig(configDir, tempRoot);
    expect(config.backend.type).toBe("linear");
    expect(config.linear?.apiKey).toBe("lin_api_from_file");
    expect(config.linear?.defaultTeamKey).toBe("PLAT");
  });
});
