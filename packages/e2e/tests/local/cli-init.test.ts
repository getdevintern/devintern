import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { checkedCommand, command, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";

const cliTest = test.skipIf(!existsSync(cliPath));

interface WorkspaceRepo {
  name: string;
  remote?: string;
  path?: string;
  manual_only?: boolean;
  env_file?: string;
}

interface InitFixture {
  root: string;
  env: Record<string, string>;
  workspaceDir: string;
  configPath: string;
}

/** Fresh temp HOME and workspace; the allowlisted environment keeps the host out. */
function createFixture(): InitFixture {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-init-"));
  const env = isolatedEnvironment(root);
  const workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
  return { root, env, workspaceDir, configPath: join(workspaceDir, "workspace.toml") };
}

/** A git checkout, optionally with an `origin` URL (never contacted by init). */
async function createCheckout(
  fixture: InitFixture,
  name: string,
  origin?: string,
): Promise<string> {
  const dir = join(fixture.root, "checkouts", name);
  mkdirSync(dir, { recursive: true });
  await checkedCommand(["git", "init", "--initial-branch", "main"], dir, fixture.env);
  if (origin) await checkedCommand(["git", "remote", "add", "origin", origin], dir, fixture.env);
  return dir;
}

/** Run `devintern init` with stdin closed (non-TTY) or an explicit piped payload. */
async function runInit(
  fixture: InitFixture,
  cwd: string,
  args: string[] = [],
  piped?: string,
): Promise<CommandResult> {
  if (piped === undefined) {
    return command([process.execPath, cliPath, "init", ...args], cwd, fixture.env);
  }
  const child = Bun.spawn([process.execPath, cliPath, "init", ...args], {
    cwd,
    env: fixture.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(piped);
  await child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** Parse workspace.toml as data so commented template examples cannot match. */
function readRepos(fixture: InitFixture): WorkspaceRepo[] {
  const parsed = Bun.TOML.parse(readFileSync(fixture.configPath, "utf8")) as {
    repos?: WorkspaceRepo[];
  };
  return parsed.repos ?? [];
}

/** Every non-blank line of the env file is a comment or the single TASK_TRACKER line. */
function expectCommentedTemplate(envPath: string): void {
  const lines = readFileSync(envPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const active = lines.filter((line) => !line.startsWith("#"));
  expect(active).toEqual(["TASK_TRACKER=jira", "AGENT_HARNESS=claude-code"]);
  expect(lines.some((line) => line.startsWith("# JIRA_API_TOKEN="))).toBe(true);
  expect(statSync(envPath).mode & 0o777).toBe(0o600);
}

function cleanup(fixture: InitFixture): void {
  rmSync(fixture.root, { recursive: true, force: true });
}

const GITHUB_ORIGIN = "https://github.com/e2e-org/init-fixture.git";

for (const variant of [
  { label: "--yes", args: ["--yes"], piped: undefined },
  { label: "--no-interactive", args: ["--no-interactive"], piped: undefined },
  { label: "piped (non-TTY) stdin", args: [], piped: "" },
]) {
  cliTest(
    `init ${variant.label} registers a GitHub-origin checkout as manual_only without prompting`,
    async () => {
      const fixture = createFixture();
      try {
        const checkout = await createCheckout(fixture, "init-fixture", GITHUB_ORIGIN);
        const result = await runInit(fixture, checkout, variant.args, variant.piped);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stdout).toContain("Project initialized successfully");
        expect(result.stdout).not.toContain("How do you want to run tickets?");

        expect(readRepos(fixture)).toEqual([
          {
            name: "init-fixture",
            remote: GITHUB_ORIGIN,
            manual_only: true,
            env_file: "env/init-fixture.env",
          },
        ]);
        const envPath = join(fixture.workspaceDir, "env", "init-fixture.env");
        expectCommentedTemplate(envPath);
        expect(result.stdout).toContain(envPath);
        // Nothing is scaffolded into the checkout itself.
        expect(existsSync(join(checkout, ".devintern-code"))).toBe(false);
      } finally {
        cleanup(fixture);
      }
    },
    60_000,
  );
}

cliTest(
  "init --yes registers a checkout without a recognised origin by its directory",
  async () => {
    const fixture = createFixture();
    try {
      const fresh = await createCheckout(fixture, "fresh repo");
      const result = await runInit(fixture, fresh, ["--yes"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(readRepos(fixture)).toEqual([
        {
          name: "fresh-repo",
          path: fresh,
          manual_only: true,
          env_file: "env/fresh-repo.env",
        },
      ]);
      expectCommentedTemplate(join(fixture.workspaceDir, "env", "fresh-repo.env"));

      // A local-path origin is not a code-host remote, so it is registered the same way.
      const local = await createCheckout(fixture, "local-origin", join(fixture.root, "x.git"));
      expect((await runInit(fixture, local, ["--yes"])).exitCode).toBe(0);
      expect(readRepos(fixture).map((repo) => [repo.name, repo.path, repo.remote])).toEqual([
        ["fresh-repo", fresh, undefined],
        ["local-origin", local, undefined],
      ]);
    } finally {
      cleanup(fixture);
    }
  },
  60_000,
);

cliTest(
  "init --help prints usage and exits 0 without touching the workspace",
  async () => {
    const fixture = createFixture();
    try {
      const checkout = await createCheckout(fixture, "help", GITHUB_ORIGIN);
      for (const flag of ["--help", "-h"]) {
        const result = await runInit(fixture, checkout, [flag]);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stdout).toContain("Usage: devintern init [options]");
        expect(result.stdout).toContain("--yes, --no-interactive");
      }
      expect(existsSync(fixture.workspaceDir)).toBe(false);
    } finally {
      cleanup(fixture);
    }
  },
  60_000,
);

cliTest(
  "a task run from an init-registered checkout reads the env file init wrote",
  async () => {
    const run = new FixtureWorkspace();
    try {
      const remote = join(run.root, "remote.git");
      await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
      await run.prepare(remote, "test-token", {});
      const outputDir = join(run.root, "init-output");
      const ambientDir = run.env.DEVINTERN_OUTPUT_DIR!;

      const init = await command([process.execPath, cliPath, "init", "--yes"], run.cwd, run.env);
      expect(init.exitCode, init.stderr).toBe(0);
      const envDir = join(run.root, "workspace", "env");
      const envFiles = readdirSync(envDir);
      expect(envFiles).toHaveLength(1);
      const envFile = join(envDir, envFiles[0]!);

      // Fill in one setting the way a user would. The ambient environment names a
      // different output directory; the repo's env file must win.
      writeFileSync(
        envFile,
        `${readFileSync(envFile, "utf8")}\nDEVINTERN_OUTPUT_DIR=${outputDir}\n`,
      );
      const task = await run.runTask();
      expect(task.exitCode, `${task.stdout}\n${task.stderr}`).toBe(0);
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
      expect(existsSync(outputDir) && readdirSync(outputDir).length > 0).toBe(true);
      expect(existsSync(ambientDir)).toBe(false);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "re-running init --yes keeps one repo entry and leaves filled-in values untouched",
  async () => {
    const fixture = createFixture();
    try {
      const checkout = await createCheckout(
        fixture,
        "rerun",
        "https://github.com/e2e-org/rerun.git",
      );
      expect((await runInit(fixture, checkout, ["--yes"])).exitCode).toBe(0);
      const envPath = join(fixture.workspaceDir, "env", "rerun.env");
      const filled = `${readFileSync(envPath, "utf8")}\nJIRA_BASE_URL=https://filled.example.invalid\n`;
      writeFileSync(envPath, filled);
      const configBefore = readFileSync(fixture.configPath, "utf8");

      for (const [args, piped] of [
        [["--yes"], undefined],
        [[], ""],
      ] as const) {
        const again = await runInit(fixture, checkout, [...args], piped);
        expect(again.exitCode, again.stderr).toBe(0);
        expect(again.stdout).toContain("is registered in");
        expect(again.stdout).toContain('as "rerun"');
        expect(again.stdout).toContain(`Edit ${envPath} to change its settings.`);
        expect(again.stdout).toContain("devintern worker init");
        expect(again.stderr).not.toContain("already exists");
      }

      expect(readRepos(fixture)).toHaveLength(1);
      expect(readFileSync(fixture.configPath, "utf8")).toBe(configBefore);
      expect(readFileSync(envPath, "utf8")).toBe(filled);
      expect(readdirSync(join(fixture.workspaceDir, "env"))).toEqual(["rerun.env"]);
    } finally {
      cleanup(fixture);
    }
  },
  60_000,
);

cliTest(
  "init moves a legacy .devintern-code folder into the workspace and the next run uses it",
  async () => {
    const run = new FixtureWorkspace();
    try {
      const remote = join(run.root, "remote.git");
      await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
      await run.prepare(remote, "test-token", {});
      const outputDir = join(run.root, "legacy-output");
      const ambientDir = run.env.DEVINTERN_OUTPUT_DIR!;

      const legacyDir = join(run.cwd, ".devintern-code");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(
        join(legacyDir, ".env"),
        `TASK_TRACKER=markdown\nDEVINTERN_OUTPUT_DIR=${outputDir}\n`,
      );
      writeFileSync(
        join(legacyDir, "settings.json"),
        `${JSON.stringify({ jira: { projects: { LEG: { todoStatus: "Legacy Todo" } } } })}\n`,
      );

      const init = await command([process.execPath, cliPath, "init"], run.cwd, run.env);
      expect(init.exitCode, init.stderr).toBe(0);
      expect(init.stdout).toContain("Moved this repository's DevIntern settings to ~/.devintern");

      const workspaceDir = join(run.root, "workspace");
      const repos = (
        Bun.TOML.parse(readFileSync(join(workspaceDir, "workspace.toml"), "utf8")) as {
          repos: WorkspaceRepo[];
        }
      ).repos;
      expect(repos).toHaveLength(1);
      expect(repos[0]).toMatchObject({ path: run.cwd, manual_only: true });
      const envFile = join(workspaceDir, repos[0]!.env_file!);
      expect(readFileSync(envFile, "utf8")).toContain(`DEVINTERN_OUTPUT_DIR=${outputDir}`);
      expect(readFileSync(join(workspaceDir, "workspace.toml"), "utf8")).toContain("Legacy Todo");
      // The local .env is moved; committed-style settings.json stays for the team to delete.
      expect(existsSync(join(legacyDir, ".env"))).toBe(false);
      expect(existsSync(join(legacyDir, "settings.json"))).toBe(true);

      const task = await run.runTask();
      expect(task.exitCode, `${task.stdout}\n${task.stderr}`).toBe(0);
      expect(existsSync(outputDir) && readdirSync(outputDir).length > 0).toBe(true);
      expect(existsSync(ambientDir)).toBe(false);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);
