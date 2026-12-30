import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { setReleaseBuildForTests } from "@devintern/license-check";

import { runInit } from "../src/lib/init/cli";
import { isTryTasksDir, tryTasksDir } from "../src/lib/init/try-mode";
import { describeSetupGaps, workerSetupGaps } from "../src/lib/init/worker-setup-state";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const REMOTE = "https://github.com/acme/my-repo.git";
const REPO = '\n[[repos]]\nname = "my-repo"\n';
const QUERY = '[defaults]\ntracker = "markdown"\ntask_query = "status=todo"\n';
const NO_QUERY = '[defaults]\ntracker = "markdown"\n';
const AUTOMATION =
  '\n[[automations]]\nid = "a"\nenabled = true\ncron = "0 3 * * *"\nprompt = "x"\nrepo = "my-repo"\n';

const SAVED_ENV = ["DEVINTERN_WORKSPACE_DIR", "DEVINTERN_SKIP_LICENSE_CHECK", "LICENSE_KEY"];
const savedEnv = Object.fromEntries(SAVED_ENV.map((key) => [key, process.env[key]]));

let root: string;
let workspaceDir: string;
let checkout: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "worker-setup-state-"));
  workspaceDir = join(root, "ws");
  checkout = join(root, "my-repo");
  mkdirSync(checkout);
  spawnSync("git", ["init", "-q"], { cwd: checkout });
  spawnSync("git", ["remote", "add", "origin", REMOTE], { cwd: checkout });
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
  delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
  delete process.env.LICENSE_KEY;
});

afterEach(() => {
  setReleaseBuildForTests(undefined);
  for (const key of SAVED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  const file = join(workspaceDir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** An expired session: whether it is still accepted must not matter here. */
const SESSION = JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: 1, user: {} });

const configText = (head: string, repo = `remote = "${REMOTE}"\n`) => `${head}${REPO}${repo}`;

function gaps(toml: string, env: Record<string, string> = {}) {
  return workerSetupGaps(
    { workspaceDir, config: parseWorkspaceConfig(toml, "workspace.toml") },
    env,
  );
}

describe("workerSetupGaps", () => {
  test("no query and no sign-in are both left", async () => {
    const left = await gaps(configText(NO_QUERY));
    expect(left).toEqual(["task-query", "sign-in"]);
    expect(describeSetupGaps(left)).toBe(
      "set the ready-tasks query and sign in to start your 14-day Worker Pilot",
    );
  });

  test.each([
    ["state/code/.auth-session.json", SESSION],
    [".devintern-code/.auth-session.json", SESSION],
    [".env", "LICENSE_KEY=key\n"],
  ])("%s counts as entitled without asking a server", async (path, content) => {
    write(path, content);
    expect(await gaps(configText(QUERY))).toEqual([]);
  });

  test("a LICENSE_KEY in the environment counts, a session file without tokens does not", async () => {
    write("state/code/.auth-session.json", "{}");
    expect(await gaps(configText(QUERY))).toEqual(["sign-in"]);
    expect(await gaps(configText(QUERY), { LICENSE_KEY: "key" })).toEqual([]);
  });

  test("DEVINTERN_SKIP_LICENSE_CHECK counts in non-release builds only", async () => {
    const env = { DEVINTERN_SKIP_LICENSE_CHECK: "1" };
    expect(await gaps(configText(QUERY), env)).toEqual([]);
    setReleaseBuildForTests(true);
    expect(await gaps(configText(QUERY), env)).toEqual(["sign-in"]);
  });

  test("an automation is a work source, and automations-only mode never needs a query", async () => {
    const env = { LICENSE_KEY: "key" };
    expect(await gaps(configText(NO_QUERY), env)).toEqual(["task-query"]);
    expect(await gaps(configText(NO_QUERY) + AUTOMATION, env)).toEqual([]);
    const only = '[workspace]\nmode = "automations_only"\n';
    expect(await gaps(only + configText(NO_QUERY), env)).toEqual([]);
  });

  test.each([
    ["linear", "LINEAR_API_KEY=key\n"],
    ["jira", "JIRA_BASE_URL=https://a.atlassian.net\nJIRA_EMAIL=a@b.test\nJIRA_API_TOKEN=t\n"],
    ["github", "GITHUB_REPO=acme/app\nGITHUB_TOKEN=t\n"],
  ])("%s left unconnected is a gap until it has a credential", async (tracker, credential) => {
    const toml = configText(`[defaults]\ntracker = "${tracker}"\ntask_query = "q"\n`);
    const env = { LICENSE_KEY: "key" };
    expect(await gaps(toml, env)).toEqual(["tracker"]);
    expect(describeSetupGaps(["tracker"])).toBe("connect your tracker");
    const team = `\n[[teams]]\nname = "a"\ntracker = "${tracker}"\ntask_query = "q"\n`;
    expect(await gaps(toml + team, env)).toEqual([]);
    write(".env", credential);
    expect(await gaps(toml, env)).toEqual([]);
  });

  test("unreadable state counts as finished", async () => {
    mkdirSync(join(workspaceDir, ".env"), { recursive: true });
    expect(await gaps(configText(NO_QUERY))).toEqual([]);
  });
});

describe("runInit in a worker checkout", () => {
  let logs: string[];
  let workerRuns: number;

  const init = (interactive: boolean) => {
    logs = [];
    workerRuns = 0;
    return runInit({
      cwd: checkout,
      interactive,
      log: (message) => logs.push(message),
      prompt: (question) => Promise.reject(new Error(`unexpected prompt: ${question}`)),
      runWorkerSetup: () => {
        workerRuns++;
        return Promise.resolve(2);
      },
    });
  };

  test("unfinished: a terminal continues setup and returns its exit code", async () => {
    write("workspace.toml", configText(QUERY));
    expect(await init(true)).toBe(2);
    expect(workerRuns).toBe(1);
    expect(logs).toEqual([
      '▶️  Continuing the worker setup for "my-repo". Left: sign in to start your 14-day Worker Pilot.',
    ]);
  });

  test("unfinished: without a terminal it names what is left and starts nothing", async () => {
    write("workspace.toml", configText(NO_QUERY));
    expect(await init(false)).toBe(0);
    expect(workerRuns).toBe(0);
    expect(logs[0]).toBe(
      `ℹ️  This checkout is registered in ${join(workspaceDir, "workspace.toml")} as "my-repo".`,
    );
    expect(logs).toHaveLength(3);
    expect(logs[2]).toContain("Left: set the ready-tasks query and sign in");
    expect(logs[2]).toContain("`devintern worker init`");
  });

  /** A worker lock as the daemon writes it, held by `pid`. */
  const writeLock = (pid: number, extra: Record<string, string> = {}) =>
    write(".worker.lock", JSON.stringify({ pid, timestamp: new Date().toISOString(), ...extra }));

  /** A pid that has already exited. */
  const deadPid = () => spawnSync("true").pid;

  test.each([
    ["never started", () => {}],
    ["stopped", () => writeLock(deadPid())],
  ])("query and sign-in saved but the worker %s: no set-up claim", async (_state, prepare) => {
    write("workspace.toml", configText(QUERY));
    write("state/code/.auth-session.json", SESSION);
    prepare();
    expect(await init(true)).toBe(0);
    expect(workerRuns).toBe(0);
    const output = logs.join("\n");
    expect(output).not.toContain("✅");
    expect(logs[0]).toContain('settings for "my-repo" are saved, but no worker is running');
    expect(output).toContain("devintern worker service install");
    expect(output).toContain("in a terminal: devintern worker)");
    expect(output).toContain("Repeat setup:     devintern worker init");
    expect(output).toContain("devintern worker doctor");
  });

  test.skipIf(process.platform !== "linux")(
    "a worker in another PID namespace is neither running nor stopped",
    async () => {
      write("workspace.toml", configText(QUERY));
      write("state/code/.auth-session.json", SESSION);
      writeLock(1, { pidNamespace: "pid:[1]" });
      expect(await init(true)).toBe(0);
      const output = logs.join("\n");
      expect(output).not.toContain("✅");
      expect(output).toContain("cannot be checked from this sandbox");
      expect(output).toContain("devintern worker status");
      expect(output).not.toContain("service install");
    },
  );

  test("finished, also without a service: a running worker gives a short status, exit 0", async () => {
    write("workspace.toml", configText(QUERY));
    write(".env", "LICENSE_KEY=key\n");
    writeLock(process.pid);
    expect(await init(true)).toBe(0);
    expect(workerRuns).toBe(0);
    expect(logs[0]).toBe('✅ This checkout is set up for the worker as "my-repo".');
    expect(logs.join("\n")).toContain("devintern worker add --repo my-repo --title '…'");
    expect(logs.join("\n")).not.toContain("service install");
    expect(await init(false)).toBe(0);
    expect(logs).toHaveLength(2);
  });

  test("a manual-only repo without an env file keeps the settings text", async () => {
    write(
      "workspace.toml",
      configText(NO_QUERY, `path = ${JSON.stringify(checkout)}\nmanual_only = true\n`),
    );
    expect(await init(true)).toBe(0);
    expect(workerRuns).toBe(0);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("edit those directly");
  });
});

test("isTryTasksDir accepts only this workspace's try folders", () => {
  expect(isTryTasksDir("/ws", tryTasksDir("/ws", "app"))).toBe(true);
  expect(isTryTasksDir("/ws", `${tryTasksDir("/ws", "app")}/`)).toBe(true);
  for (const dir of ["/other/try/app/tasks", "/ws/try/tasks", "/ws/try/app", "/ws/tasks"]) {
    expect(isTryTasksDir("/ws", dir)).toBe(false);
  }
});
