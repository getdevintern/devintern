import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLED_TRELLO_API_KEY } from "@devintern/task-trackers";
import {
  PM_TRACKER_DOCS,
  PM_TRACKER_SETUP,
  PmInitError,
  inspectPmInitContext,
  isInteractive,
  listPmTrackers,
  probePmConnection,
  renderPmEnvFile,
  runPmInitWizard,
  writePmProjectConfig,
} from "./lib/init-wizard";
import { ENV_COMMON_TAIL } from "./lib/init-shared";

let tempDir: string;
let workspaceDir: string;
let previousWorkspaceDir: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "pm-init-wizard-test-"));
  // Never read the real ~/.devintern.
  workspaceDir = mkdtempSync(join(tmpdir(), "pm-init-wizard-home-"));
  previousWorkspaceDir = process.env.DEVINTERN_WORKSPACE_DIR;
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(workspaceDir, { recursive: true, force: true });
  if (previousWorkspaceDir === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
  else process.env.DEVINTERN_WORKSPACE_DIR = previousWorkspaceDir;
});

/** Register `tempDir` in the test workspace as a path-keyed manual repo. */
function registerInWorkspace(envFile: string, extraToml = ""): void {
  mkdirSync(join(workspaceDir, "env"), { recursive: true });
  writeFileSync(join(workspaceDir, "env", "app.env"), envFile, "utf8");
  writeFileSync(
    join(workspaceDir, "workspace.toml"),
    `${extraToml}[[repos]]\nname = "app"\npath = ${JSON.stringify(tempDir)}\nmanual_only = true\nenv_file = "env/app.env"\n`,
    "utf8",
  );
}

/** Prompt stub that answers from a queue and records questions. */
function promptQueue(answers: string[]) {
  const asked: string[] = [];
  const remaining = [...answers];
  const prompt = (question: string): Promise<string> => {
    asked.push(question);
    if (remaining.length === 0) {
      throw new Error(`Prompt queue exhausted at question: ${question}`);
    }
    return Promise.resolve(remaining.shift()!);
  };
  return { prompt, asked, remaining };
}

const silentLog = () => {};
const okProbe = () => Promise.resolve();

function readEnv(): string {
  return readFileSync(join(tempDir, ".devintern-pm", ".env"), "utf8");
}

describe("isInteractive", () => {
  test("true only for a TTY without escape flags", () => {
    expect(isInteractive(["bun", "cli", "init"], { isTTY: true })).toBe(true);
    expect(isInteractive(["bun", "cli", "init"], { isTTY: undefined })).toBe(false);
    expect(isInteractive(["bun", "cli", "init", "--yes"], { isTTY: true })).toBe(false);
    expect(isInteractive(["bun", "cli", "init", "--no-interactive"], { isTTY: true })).toBe(false);
  });
});

describe("PM_TRACKER_SETUP", () => {
  test("covers every tracker in the backends registry", () => {
    expect(Object.keys(PM_TRACKER_SETUP).sort()).toEqual(
      ["asana", "azure-devops", "github", "gitlab", "jira", "linear", "markdown", "trello"].sort(),
    );
  });

  test("every non-markdown tracker links to a devintern.com setup guide", () => {
    for (const trackerId of Object.keys(PM_TRACKER_SETUP)) {
      if (trackerId === "markdown") continue;
      expect(PM_TRACKER_DOCS[trackerId]).toStartWith("https://devintern.com/docs/pm/");
    }
  });
});

describe("renderPmEnvFile", () => {
  test("writes TASK_TRACKER, provided values, docs link, and comments out skipped optionals", () => {
    const env = renderPmEnvFile("linear", { LINEAR_API_KEY: "lin_api_123" });
    expect(env).toContain("TASK_TRACKER=linear");
    expect(env).toContain("LINEAR_API_KEY=lin_api_123");
    expect(env).toContain("# LINEAR_DEFAULT_TEAM_KEY=ENG");
    expect(env).toContain("# Setup guide: https://devintern.com/docs/pm/linear-integration");
    expect(env).toContain("AGENT_HARNESS=claude-code");
    expect(env).toContain(ENV_COMMON_TAIL);
  });

  test("packaged .env.example matches the generator tail copied by devpm init --yes", () => {
    const example = readFileSync(join(import.meta.dir, ".env.example"), "utf8");
    expect(example).toContain(ENV_COMMON_TAIL);
    expect(example).toContain(
      "# deepseek selects DeepSeek's official harness (experimental; CLI 'dsh');",
    );
    expect(example).toContain("# reasonix selects the community Reasonix CLI (CLI 'reasonix')");
    expect(example).toContain("'dsh' for deepseek");
    expect(example).toContain("'reasonix' for reasonix");
    expect(example).toContain("# DEEPSEEK_API_KEY=sk-your-deepseek-api-key");
  });
});

describe("writePmProjectConfig / probePmConnection (programmatic init)", () => {
  test("writes markdown config and gitignore without probing", async () => {
    let probed = false;
    const result = await probePmConnection("markdown", {}, () => {
      probed = true;
      return Promise.resolve();
    });
    expect(result).toEqual({ ok: true });
    expect(probed).toBe(false);

    const { envPath } = await writePmProjectConfig({
      cwd: tempDir,
      trackerId: "markdown",
      values: {},
    });
    expect(envPath).toBe(join(tempDir, ".devintern-pm", ".env"));
    expect(readEnv()).toContain("TASK_TRACKER=markdown");
    expect(readEnv()).toContain("MARKDOWN_TASKS_DIR=.devintern-pm/tasks");
    expect(readFileSync(join(tempDir, ".gitignore"), "utf8")).toContain(".devintern-pm/.env");
  });

  test.skipIf(process.platform === "win32")(
    "writes the env file as 0600, also over an existing 0644 one",
    async () => {
      const options = { cwd: tempDir, trackerId: "markdown", values: {} };
      const { envPath } = await writePmProjectConfig(options);
      expect(statSync(envPath).mode & 0o777).toBe(0o600);

      chmodSync(envPath, 0o644);
      await writePmProjectConfig({ ...options, overwrite: true });
      expect(statSync(envPath).mode & 0o777).toBe(0o600);
    },
  );

  test("refuses overwrite unless overwrite: true", async () => {
    await writePmProjectConfig({
      cwd: tempDir,
      trackerId: "linear",
      values: { LINEAR_API_KEY: "lin_api_1" },
    });
    const before = readEnv();

    try {
      await writePmProjectConfig({
        cwd: tempDir,
        trackerId: "markdown",
        values: {},
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(PmInitError);
      expect((error as PmInitError).code).toBe("already_exists");
    }
    expect(readEnv()).toBe(before);

    await writePmProjectConfig({
      cwd: tempDir,
      trackerId: "markdown",
      values: {},
      overwrite: true,
    });
    expect(readEnv()).toContain("TASK_TRACKER=markdown");
  });

  test("inspectPmInitContext finds reusable code credentials", async () => {
    mkdirSync(join(tempDir, ".devintern-code"), { recursive: true });
    writeFileSync(
      join(tempDir, ".devintern-code", ".env"),
      "TASK_TRACKER=github\nGITHUB_TOKEN=ghp_x\nGITHUB_REPO=acme/app\n",
      "utf8",
    );

    const ctx = await inspectPmInitContext(tempDir);
    expect(ctx.configExists).toBe(false);
    expect(ctx.reusableFromCode?.trackerId).toBe("github");
    expect(ctx.reusableFromCode?.values.GITHUB_TOKEN).toBe("ghp_x");
  });

  test("inspectPmInitContext reuses the project's DevIntern workspace credentials", async () => {
    writeFileSync(join(workspaceDir, ".env"), "LINEAR_API_KEY=shared\n", "utf8");
    registerInWorkspace("LINEAR_TEAM_KEY=APP\n", '[defaults]\ntracker = "linear"\n\n');

    const ctx = await inspectPmInitContext(tempDir);
    expect(ctx.reusableSource).toBe('DevIntern workspace (repo "app")');
    expect(ctx.reusableFromCode?.trackerId).toBe("linear");
    expect(ctx.reusableFromCode?.values.LINEAR_API_KEY).toBe("shared");
  });

  test("inspectPmInitContext prefers the workspace over a legacy .devintern-code/.env", async () => {
    registerInWorkspace("TASK_TRACKER=github\nGITHUB_TOKEN=ghp_workspace\n");
    mkdirSync(join(tempDir, ".devintern-code"), { recursive: true });
    writeFileSync(
      join(tempDir, ".devintern-code", ".env"),
      "TASK_TRACKER=github\nGITHUB_TOKEN=ghp_legacy\n",
      "utf8",
    );

    const ctx = await inspectPmInitContext(tempDir);
    expect(ctx.reusableFromCode?.values.GITHUB_TOKEN).toBe("ghp_workspace");
  });

  test("probePmConnection surfaces probe failures", async () => {
    const result = await probePmConnection("linear", { LINEAR_API_KEY: "bad" }, () =>
      Promise.reject(new Error("401 Unauthorized")),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("401");
  });

  test("listPmTrackers covers setup table and marks markdown credential-free", () => {
    const trackers = listPmTrackers();
    expect(trackers.map((t) => t.id).sort()).toEqual(Object.keys(PM_TRACKER_SETUP).sort());
    expect(trackers.find((t) => t.id === "markdown")?.needsCredentials).toBe(false);
    expect(trackers.find((t) => t.id === "jira")?.docsUrl).toStartWith("https://devintern.com/");
  });
});

describe("runPmInitWizard", () => {
  test("jira happy path writes .env and updates .gitignore", async () => {
    const { prompt, remaining } = promptQueue([
      "1", // jira
      "https://acme.atlassian.net",
      "dev@acme.com",
      "secret-token",
      "PROJ",
    ]);
    await runPmInitWizard({ prompt, probe: okProbe, cwd: tempDir, log: silentLog });

    expect(remaining).toHaveLength(0);
    const env = readEnv();
    expect(env).toContain("TASK_TRACKER=jira");
    expect(env).toContain("JIRA_BASE_URL=https://acme.atlassian.net");
    expect(env).toContain("JIRA_EMAIL=dev@acme.com");
    expect(env).toContain("JIRA_API_TOKEN=secret-token");
    expect(env).toContain("JIRA_DEFAULT_PROJECT_KEY=PROJ");
    expect(env).toContain("# Setup guide: https://devintern.com/docs/pm/jira-integration");

    const gitignore = readFileSync(join(tempDir, ".gitignore"), "utf8");
    expect(gitignore).toContain(".devintern-pm/.env");
    expect(gitignore).toContain(".devintern-pm/.auth-session.json");
  });

  test("prints the setup guide and token deep link", async () => {
    const logs: string[] = [];
    const { prompt } = promptQueue(["jira", "https://acme.atlassian.net", "d@a.com", "tok", "P"]);
    await runPmInitWizard({ prompt, probe: okProbe, cwd: tempDir, log: (m) => logs.push(m) });

    const output = logs.join("\n");
    expect(output).toContain("https://devintern.com/docs/pm/jira-integration");
    expect(output).toContain("https://id.atlassian.com/manage-profile/security/api-tokens");
  });

  test("trello defaults to the bundled API key and embeds it in the authorize link", async () => {
    const logs: string[] = [];
    const { prompt } = promptQueue([
      "trello",
      "", // API key -> bundled default
      "trello-token",
      "", // board id skipped
      "", // list name skipped
    ]);
    await runPmInitWizard({ prompt, probe: okProbe, cwd: tempDir, log: (m) => logs.push(m) });

    const env = readEnv();
    expect(env).toContain(`TRELLO_API_KEY=${BUNDLED_TRELLO_API_KEY}`);
    expect(env).toContain("TRELLO_API_TOKEN=trello-token");
    expect(env).toContain("# TRELLO_DEFAULT_BOARD_ID=abc123");
    expect(logs.join("\n")).toContain(`key=${BUNDLED_TRELLO_API_KEY}`);
  });

  test("markdown tracker skips probing and applies the default directory", async () => {
    let probed = false;
    const { prompt } = promptQueue(["markdown", ""]);
    await runPmInitWizard({
      prompt,
      probe: () => {
        probed = true;
        return Promise.resolve();
      },
      cwd: tempDir,
      log: silentLog,
    });

    expect(probed).toBe(false);
    expect(readEnv()).toContain("MARKDOWN_TASKS_DIR=.devintern-pm/tasks");
  });

  test("failed probe offers edit then succeeds with corrected values", async () => {
    const seen: string[] = [];
    const probe = (_: string, env: Record<string, string>) => {
      seen.push(env.LINEAR_API_KEY ?? "");
      return env.LINEAR_API_KEY === "good" ? Promise.resolve() : Promise.reject(new Error("401"));
    };
    const { prompt } = promptQueue([
      "linear",
      "bad", // first key
      "", // team key skipped
      "e", // edit after failure
      "good", // corrected key
      "", // team key skipped again
    ]);
    await runPmInitWizard({ prompt, probe, cwd: tempDir, log: silentLog });

    expect(seen).toEqual(["bad", "good"]);
    expect(readEnv()).toContain("LINEAR_API_KEY=good");
  });

  test("skip validation writes values as-is", async () => {
    const { prompt } = promptQueue(["github", "ghp_bad", "acme/app", "s"]);
    await runPmInitWizard({
      prompt,
      probe: () => Promise.reject(new Error("401")),
      cwd: tempDir,
      log: silentLog,
    });

    const env = readEnv();
    expect(env).toContain("GITHUB_TOKEN=ghp_bad");
    expect(env).toContain("GITHUB_REPO=acme/app");
  });

  test("fast track: reuses .devintern-code credentials and only prompts for missing required steps", async () => {
    mkdirSync(join(tempDir, ".devintern-code"), { recursive: true });
    writeFileSync(
      join(tempDir, ".devintern-code", ".env"),
      [
        "TASK_TRACKER=jira",
        "JIRA_BASE_URL=https://acme.atlassian.net",
        "JIRA_EMAIL=dev@acme.com",
        "JIRA_API_TOKEN=secret-token",
        "# JIRA_DEFAULT_PROJECT_KEY is not set in the code config",
      ].join("\n"),
      "utf8",
    );

    const probeEnvs: Array<Record<string, string>> = [];
    const { prompt, asked } = promptQueue([
      "", // accept reuse (default Y)
      "PROJ", // missing required project key
    ]);
    await runPmInitWizard({
      prompt,
      probe: (_, env) => {
        probeEnvs.push({ ...env });
        return Promise.resolve();
      },
      cwd: tempDir,
      log: silentLog,
    });

    // No tracker menu, no re-prompt for credentials already in the code config.
    expect(asked.some((q) => q.includes("Enter a number"))).toBe(false);
    expect(probeEnvs[0]?.JIRA_API_TOKEN).toBe("secret-token");
    const env = readEnv();
    expect(env).toContain("TASK_TRACKER=jira");
    expect(env).toContain("JIRA_BASE_URL=https://acme.atlassian.net");
    expect(env).toContain("JIRA_API_TOKEN=secret-token");
    expect(env).toContain("JIRA_DEFAULT_PROJECT_KEY=PROJ");
  });

  test("fast track: reusing workspace credentials writes pm config only and prints no secrets", async () => {
    writeFileSync(join(workspaceDir, ".env"), "LINEAR_API_KEY=lin_api_shared_secret\n", "utf8");
    registerInWorkspace("TASK_TRACKER=linear\nLINEAR_TEAM_KEY=APP\n");
    const workspaceFiles = [
      join(workspaceDir, "workspace.toml"),
      join(workspaceDir, ".env"),
      join(workspaceDir, "env", "app.env"),
    ];
    const before = workspaceFiles.map((path) => readFileSync(path));

    const output: string[] = [];
    const { prompt, asked } = promptQueue(["y", "", "", ""]);
    await runPmInitWizard({
      prompt,
      probe: okProbe,
      cwd: tempDir,
      log: (message) => output.push(message),
    });

    expect(output.join("\n")).toContain('DevIntern workspace (repo "app")');
    expect([...output, ...asked].join("\n")).not.toContain("lin_api_shared_secret");
    expect(readEnv()).toContain("LINEAR_API_KEY=lin_api_shared_secret");
    expect(readFileSync(join(tempDir, ".gitignore"), "utf8")).toContain(".devintern-pm/.env");
    expect(workspaceFiles.map((path) => readFileSync(path))).toEqual(before);
  });

  test("fast track: declining reuse falls back to the normal flow", async () => {
    mkdirSync(join(tempDir, ".devintern-code"), { recursive: true });
    writeFileSync(
      join(tempDir, ".devintern-code", ".env"),
      "TASK_TRACKER=linear\nLINEAR_API_KEY=lin_api_old\n",
      "utf8",
    );

    const { prompt, asked } = promptQueue([
      "n", // decline reuse
      "github",
      "ghp_new",
      "acme/app",
    ]);
    await runPmInitWizard({ prompt, probe: okProbe, cwd: tempDir, log: silentLog });

    expect(asked.some((q) => q.includes("Enter a number"))).toBe(true);
    const env = readEnv();
    expect(env).toContain("TASK_TRACKER=github");
    expect(env).toContain("GITHUB_TOKEN=ghp_new");
    expect(env).not.toContain("lin_api_old");
  });

  test("a prompt that keeps giving unusable answers stops with exit code 1", async () => {
    const logs: string[] = [];
    const { prompt } = promptQueue(["", "", ""]);

    const code = await runPmInitWizard({
      prompt,
      probe: okProbe,
      cwd: tempDir,
      log: (message) => logs.push(message),
    });

    expect(code).toBe(1);
    const output = logs.join("\n");
    expect(output).toContain("No valid tracker choice after 3 attempts");
    expect(output).toContain("setup stopped. Re-run `devpm init`.");
    expect(existsSync(join(tempDir, ".devintern-pm", ".env"))).toBe(false);
  });

  test("declining the overwrite prompt leaves the existing .env untouched", async () => {
    const first = promptQueue(["jira", "https://a.b", "d@a.com", "tok", "P"]);
    await runPmInitWizard({ prompt: first.prompt, probe: okProbe, cwd: tempDir, log: silentLog });
    const before = readEnv();

    const second = promptQueue(["n"]);
    await runPmInitWizard({ prompt: second.prompt, probe: okProbe, cwd: tempDir, log: silentLog });

    expect(readEnv()).toBe(before);
    expect(second.remaining).toHaveLength(0);
  });

  test("accepting the overwrite prompt reconfigures", async () => {
    const first = promptQueue(["jira", "https://a.b", "d@a.com", "tok", "P"]);
    await runPmInitWizard({ prompt: first.prompt, probe: okProbe, cwd: tempDir, log: silentLog });

    const second = promptQueue(["y", "linear", "lin_api_1", ""]);
    await runPmInitWizard({ prompt: second.prompt, probe: okProbe, cwd: tempDir, log: silentLog });

    expect(readEnv()).toContain("TASK_TRACKER=linear");
    expect(existsSync(join(tempDir, ".devintern-pm", ".env"))).toBe(true);
  });
});
