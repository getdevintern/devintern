import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { loadWorkspaceConfig } from "../src/lib/workspace/config";

setDefaultTimeout(30_000);

const CLI_PATH = join(__dirname, "..", "src", "index.ts");
const tempDirs: string[] = [];

function makeWorkspace(): { dir: string; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "automation-cli-"));
  tempDirs.push(dir);
  const configPath = join(dir, "workspace.toml");
  writeFileSync(
    configPath,
    `[defaults]
tracker = "jira"
`,
  );
  return { dir, configPath };
}

async function runCli(
  args: string[],
  workspaceDir: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn({
    cmd: ["bun", CLI_PATH, ...args],
    env: {
      ...process.env,
      DEVINTERN_WORKSPACE_DIR: workspaceDir,
      DEVINTERN_NO_UPDATE: "1",
      DEVINTERN_SKIP_LICENSE_CHECK: "1",
      SENTRY_DISABLED: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("devintern automations CLI", () => {
  test("list shows the bundled packs", async () => {
    const { dir } = makeWorkspace();
    const { stdout, exitCode } = await runCli(["automations", "list"], dir);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("dependency-security");
    expect(stdout).toContain("flaky-test-finder");
  });

  test("add installs a named pack into workspace.toml", async () => {
    const { dir, configPath } = makeWorkspace();
    const { stdout, exitCode } = await runCli(
      ["automations", "add", "dependency-security", "--workspace", configPath],
      dir,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Installed "dependency-security"');

    const config = loadWorkspaceConfig(configPath);
    expect(config.automations.map((entry) => entry.id)).toEqual(["dependency-security"]);
    expect(config.automations[0]?.promptFile).toBe("prompts/dependency-security.md");
    expect(stdout).toContain(`Prompt: ${join(dir, "prompts", "dependency-security.md")}`);
    expect(readFileSync(join(dir, "prompts", "dependency-security.md"), "utf8")).toContain("\n");
  });

  test("add installs into the exact config file named by --workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "automation-cli-custom-"));
    tempDirs.push(dir);
    const customPath = join(dir, "custom.toml");
    writeFileSync(customPath, `[defaults]\ntracker = "jira"\n`);

    const { stdout, exitCode } = await runCli(
      ["automations", "add", "dependency-security", "--workspace", customPath],
      dir,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Installed "dependency-security"');

    const config = loadWorkspaceConfig(customPath);
    expect(config.automations.map((entry) => entry.id)).toEqual(["dependency-security"]);
    // The default `workspace.toml` was never created.
    expect(existsSync(join(dir, "workspace.toml"))).toBe(false);
  });

  test("add accepts the --workspace=<path> form", async () => {
    const dir = mkdtempSync(join(tmpdir(), "automation-cli-eq-"));
    tempDirs.push(dir);
    const customPath = join(dir, "custom.toml");
    writeFileSync(customPath, `[defaults]\ntracker = "jira"\n`);

    const { stdout, exitCode } = await runCli(
      ["automations", "add", "dependency-security", `--workspace=${customPath}`],
      dir,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Installed "dependency-security"');

    const config = loadWorkspaceConfig(customPath);
    expect(config.automations.map((entry) => entry.id)).toEqual(["dependency-security"]);
    expect(existsSync(join(dir, "workspace.toml"))).toBe(false);
  });

  test("add rejects an unknown flag instead of writing to the default workspace", async () => {
    const { dir, configPath } = makeWorkspace();
    const { stderr, exitCode } = await runCli(
      ["automations", "add", "dependency-security", "--worksapce", configPath],
      dir,
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unknown option");
    const config = loadWorkspaceConfig(configPath);
    expect(config.automations).toEqual([]);
  });

  test("add refuses a workspace whose repos are all manual_only", async () => {
    const { dir, configPath } = makeWorkspace();
    const content = `[[repos]]
name = "laptop-app"
remote = "git@github.com:acme/laptop-app.git"
manual_only = true
`;
    writeFileSync(configPath, content);
    const { stdout, stderr, exitCode } = await runCli(
      ["automations", "add", "docs-drift", "--workspace", configPath],
      dir,
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain("No repos configured for the worker");
    expect(stderr).toContain("devintern worker add-repo");
    expect(stdout).not.toContain("Installed");
    expect(readFileSync(configPath, "utf8")).toBe(content);
  });

  test("add fails clearly for an unknown pack", async () => {
    const { dir, configPath } = makeWorkspace();
    const { stderr, exitCode } = await runCli(
      ["automations", "add", "does-not-exist", "--workspace", configPath],
      dir,
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unknown automation pack");
  });

  test("show fails cleanly for an unknown pack", async () => {
    const { dir } = makeWorkspace();
    const { stderr, exitCode } = await runCli(["automations", "show", "does-not-exist"], dir);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('❌ Unknown automation pack "does-not-exist"');
    expect(stderr).not.toMatch(/cli\.ts:\d+/);
  });

  test("help lists the subcommands", async () => {
    const { dir } = makeWorkspace();
    const { stdout, exitCode } = await runCli(["automations", "--help"], dir);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("add <pack>");
  });
});
