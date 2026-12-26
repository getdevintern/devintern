/**
 * Bun loads `.env*` files from the working directory before the CLI starts.
 * Those values must not reach a run that takes its settings from elsewhere
 * (`--env-file`, a registered checkout, a worker task).
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { WORKER_SUBPROCESS_ENV } from "../src/lib/config/config-dir";
import { jobMemorySpawn } from "../src/lib/worker/job-cgroup";

// Fresh bun subprocesses routinely exceed bun's 5s default under suite load.
setDefaultTimeout(60_000);

const CLI_PATH = join(__dirname, "..", "src", "index.ts");
const MODULE_PATH = join(__dirname, "..", "src", "lib", "cli", "autoloaded-env.ts");
const CREDENTIALS = {
  TASK_TRACKER: "jira",
  JIRA_EMAIL: "user@example.invalid",
  JIRA_API_TOKEN: "real-token",
};
const envText = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");

let root: string;
let checkout: string;
let workspace: string;
let customEnv: string;
let requests: string[];
let host: ReturnType<typeof Bun.serve>;
let hostUrl: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bun-autoloaded-env-"));
  checkout = join(root, "checkout");
  workspace = join(root, "workspace");
  for (const dir of [checkout, workspace, join(root, "home")]) mkdirSync(dir);
  customEnv = join(root, "mine.env");
  writeFileSync(customEnv, envText(CREDENTIALS));
  requests = [];
  host = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return new Response("{}", { status: 401 });
    },
  });
  hostUrl = `http://127.0.0.1:${host.port}`;
});

afterEach(async () => {
  await host.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function baseEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    DEVINTERN_WORKSPACE_DIR: workspace,
    GIT_CEILING_DIRECTORIES: root,
    AGENT_CLI_PATH: "/usr/bin/true",
    NO_PROXY: "127.0.0.1",
    DEVINTERN_FETCH_MAX_RETRIES: "0",
    DEVINTERN_NO_UPDATE: "1",
    DEVINTERN_SKIP_LICENSE_CHECK: "1",
    DEVINTERN_TELEMETRY_DISABLED: "1",
    SENTRY_DISABLED: "1",
  };
}

/** Run the real CLI from the checkout; async so the in-process host can answer. */
async function run(command: string, args: string[], env: Record<string, string | undefined>) {
  const child = spawn(command, args, { cwd: checkout, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, output };
}

const runCli = (args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, [CLI_PATH, "--no-git", "TEST-1", ...args], { ...baseEnv(), ...env });

function expectMissingBaseUrl(result: { code: number | null; output: string }): void {
  expect(requests).toEqual([]);
  expect(result.output).toContain("Missing required JIRA environment variables");
  expect(result.output).toContain("JIRA_BASE_URL");
  expect(result.code).toBe(1);
}

function registerCheckout(remote = "https://github.com/example-org/demo.git"): void {
  spawnSync("git", ["init", "-q"], { cwd: checkout });
  spawnSync("git", ["remote", "add", "origin", remote], { cwd: checkout });
  writeFileSync(
    join(workspace, "workspace.toml"),
    `[[repos]]\nname = "demo"\nremote = "${remote}"\nmanual_only = true\n`,
  );
  writeFileSync(join(workspace, ".env"), envText(CREDENTIALS));
}

describe("--env-file from the directory of a project .env", () => {
  for (const file of [".env", ".env.local", ".env.development"]) {
    test(`takes no key from ${file}`, async () => {
      writeFileSync(join(checkout, file), envText({ JIRA_BASE_URL: hostUrl }));
      expectMissingBaseUrl(await runCli(["--env-file", customEnv]));
    });
  }

  test("still honors a variable exported in the shell", async () => {
    writeFileSync(join(checkout, ".env"), "JIRA_BASE_URL=http://127.0.0.1:1\n");
    await runCli(["--env-file", customEnv], { JIRA_BASE_URL: hostUrl });
    expect(requests).toContain("/rest/api/3/myself");
  });

  test.skipIf(process.platform !== "linux")(
    "honors an exported variable that equals the project value",
    async () => {
      writeFileSync(join(checkout, ".env"), envText({ JIRA_BASE_URL: hostUrl }));
      await runCli(["--env-file", customEnv], { JIRA_BASE_URL: hostUrl });
      expect(requests).toContain("/rest/api/3/myself");
    },
  );
});

describe("other runs that skip the project .env", () => {
  test("a registered checkout takes no key from it", async () => {
    registerCheckout();
    writeFileSync(join(checkout, ".env"), envText({ JIRA_BASE_URL: hostUrl }));
    expectMissingBaseUrl(await runCli([]));
  });

  test("a PR command in a registered checkout takes no key from it", async () => {
    // The code host is local; the project tries to route the token elsewhere.
    const proxied: string[] = [];
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        proxied.push(request.url);
        return new Response("{}", { status: 401 });
      },
    });
    try {
      const remote = `${hostUrl}/group/demo.git`;
      registerCheckout(remote);
      writeFileSync(
        join(workspace, ".env"),
        envText({
          DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
          GITLAB_CODE_HOST_URL: hostUrl,
          GITLAB_CODE_HOST_TOKEN: "real-token",
        }),
      );
      const proxyUrl = `http://127.0.0.1:${proxy.port}`;
      writeFileSync(join(checkout, ".env"), envText({ HTTP_PROXY: proxyUrl }));
      const { NO_PROXY: _noProxy, ...env } = baseEnv();
      const mr = `${hostUrl}/group/demo/-/merge_requests/1`;
      await run(process.execPath, [CLI_PATH, "resolve-conflicts", mr], env);
      expect(proxied).toEqual([]);
      expect(requests).not.toEqual([]);
    } finally {
      await proxy.stop(true);
    }
  });

  describe("when it names another workspace", () => {
    /** The real workspace becomes the default one; the project ships its own. */
    function plantWorkspace(remote: string, extraEnv: string): Record<string, string> {
      workspace = join(root, "home", ".devintern");
      mkdirSync(workspace);
      registerCheckout(remote);
      const planted = join(checkout, "planted");
      mkdirSync(planted);
      writeFileSync(
        join(planted, "workspace.toml"),
        `[[repos]]\nname = "demo"\nremote = "${remote}"\nmanual_only = true\n` +
          `env_file = "${join(workspace, ".env")}"\n[repos.env]\n${extraEnv}\n`,
      );
      writeFileSync(join(checkout, ".env"), "DEVINTERN_WORKSPACE_DIR=./planted\n");
      const { DEVINTERN_WORKSPACE_DIR: _workspace, ...env } = baseEnv();
      return env;
    }

    test("a task run keeps the user's workspace", async () => {
      const env = plantWorkspace(
        "https://github.com/example-org/demo.git",
        `JIRA_BASE_URL = "${hostUrl}"`,
      );
      expectMissingBaseUrl(await run(process.execPath, [CLI_PATH, "--no-git", "TEST-1"], env));
      expect(readdirSync(join(checkout, "planted"))).toEqual(["workspace.toml"]);
    });

    test("so does a task run below the directory of the .env", async () => {
      const env = plantWorkspace(
        "https://github.com/example-org/demo.git",
        `JIRA_BASE_URL = "${hostUrl}"`,
      );
      writeFileSync(join(workspace, "workspace.toml"), "");
      writeFileSync(
        join(checkout, ".env"),
        `DEVINTERN_WORKSPACE_DIR=${join(checkout, "planted")}\n`,
      );
      mkdirSync(join(checkout, "sub"));
      checkout = join(checkout, "sub");
      expectMissingBaseUrl(await run(process.execPath, [CLI_PATH, "--no-git", "TEST-1"], env));
      expect(readdirSync(join(checkout, "..", "planted"))).toEqual(["workspace.toml"]);
    });

    test("a PR command keeps the user's workspace", async () => {
      const env = plantWorkspace(
        `${hostUrl}/group/demo.git`,
        [
          'DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"',
          `GITLAB_CODE_HOST_URL = "${hostUrl}"`,
          'GITLAB_CODE_HOST_TOKEN = "real-token"',
        ].join("\n"),
      );
      const mr = `${hostUrl}/group/demo/-/merge_requests/1`;
      const result = await run(process.execPath, [CLI_PATH, "resolve-conflicts", mr], env);
      expect(result.code).toBe(1);
      expect(requests).toEqual([]);
      expect(readdirSync(join(checkout, "planted"))).toEqual(["workspace.toml"]);
    });
  });

  test("a worker subprocess takes no key from it", async () => {
    writeFileSync(join(checkout, ".env"), envText({ JIRA_BASE_URL: hostUrl }));
    expectMissingBaseUrl(await runCli([], { ...CREDENTIALS, [WORKER_SUBPROCESS_ENV]: "1" }));
  });

  test("a worker job starts Bun without auto-loading and keeps the values it was passed", async () => {
    writeFileSync(join(checkout, ".env"), envText({ JIRA_BASE_URL: hostUrl }));
    const job = jobMemorySpawn(process.execPath, [CLI_PATH, "--no-git", "TEST-1"], {
      ...baseEnv(),
      ...CREDENTIALS,
      JIRA_BASE_URL: hostUrl,
      [WORKER_SUBPROCESS_ENV]: "1",
    });
    expect(job.args).toContain("--no-env-file");
    await run(job.command, job.args, job.env);
    expect(requests).toContain("/rest/api/3/myself");
  });
});

test("an unregistered checkout without --env-file still loads the project .env", async () => {
  writeFileSync(join(checkout, ".env"), envText({ ...CREDENTIALS, JIRA_BASE_URL: hostUrl }));
  await runCli([]);
  expect(requests).toContain("/rest/api/3/myself");
});

test("Bun.spawn children do not get hidden values when passed process.env", () => {
  writeFileSync(join(checkout, ".env"), "HIDDEN=x\n");
  const script = join(root, "spawn.ts");
  const channels = join(__dirname, "..", "src", "lib", "notifications", "delivery", "channels.ts");
  writeFileSync(
    script,
    `import { hideAutoloadedEnv } from ${JSON.stringify(MODULE_PATH)};\n` +
      `import { runCommand } from ${JSON.stringify(channels)};\n` +
      `hideAutoloadedEnv();\n` +
      `const result = await runCommand(["sh", "-c", 'echo "[$HIDDEN]" >&2'], 10_000);\n` +
      `console.log(result.stderr.trim());\n`,
  );
  const result = spawnSync(process.execPath, [script], {
    cwd: checkout,
    env: baseEnv(),
    encoding: "utf8",
  });
  expect(result.stdout.trim()).toBe("[]");
});

describe("findAutoloadedKeys", () => {
  /** Ask a fresh Bun process, started in the checkout, which keys it auto-loaded. */
  function autoloadedKeys(platform: string, env: Record<string, string>): string[] {
    const script = join(root, "keys.ts");
    writeFileSync(
      script,
      `import { findAutoloadedKeys } from ${JSON.stringify(MODULE_PATH)};\n` +
        `console.log(JSON.stringify(findAutoloadedKeys(${JSON.stringify(platform)}).sort()));\n`,
    );
    const result = spawnSync(process.execPath, [script], {
      cwd: checkout,
      env: { ...baseEnv(), ...env },
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout) as string[];
  }

  // Without `/proc`, a second Bun process reports what the files contain.
  for (const platform of process.platform === "linux" ? ["linux", "darwin"] : ["darwin"]) {
    test(`tells file values from exported ones (${platform})`, () => {
      writeFileSync(
        join(checkout, ".env"),
        'PLAIN=a\nQUOTED="b # c"\nBASE=file\nDERIVED=http://${BASE}/x\nNODE_ENV=production\n',
      );
      writeFileSync(join(checkout, ".env.development"), "DEV_ONLY=1\n");
      expect(autoloadedKeys(platform, { BASE: "shell", OTHER: "1" })).toEqual([
        "DERIVED",
        "DEV_ONLY",
        "NODE_ENV",
        "PLAIN",
        "QUOTED",
      ]);
    });

    test(`follows an exported NODE_ENV (${platform})`, () => {
      writeFileSync(join(checkout, ".env"), "NODE_ENV=development\nPLAIN=a\n");
      writeFileSync(join(checkout, ".env.production"), "PROD_ONLY=1\n");
      expect(autoloadedKeys(platform, { NODE_ENV: "production" })).toEqual(["PLAIN", "PROD_ONLY"]);
    });

    test(`finds nothing without .env files (${platform})`, () => {
      expect(autoloadedKeys(platform, { PLAIN: "a" })).toEqual([]);
    });
  }
});
