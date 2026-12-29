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
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import type { WorkerConnectCommandDeps } from "../src/lib/init/worker-connect";
import { sentryCredentialChecks } from "../src/lib/observability/sentry-credential-check";
import { saveSentryInstallation } from "../src/lib/observability/sentry-oauth-store";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";

const TOKEN = "sntrys_entered";
const SAVED = "sntrys_saved";

let workspaceDir: string;
let logs: string[];
let checked: string[];
const original = { log: console.log, error: console.error };
const savedToken = process.env.SENTRY_AUTH_TOKEN;

const configPath = () => join(workspaceDir, "workspace.toml");
const configText = () => readFileSync(configPath(), "utf8");
const config = () => loadWorkspaceConfig(configPath());
const monitors = () => config().errorMonitors;
const envPath = (name: string) => join(workspaceDir, "env", name);
const output = () => logs.join("\n");

const monitorToml = (id: string, project: string, rest = "") =>
  `\n[[error_monitors]]\nid = "${id}"\nprovider = "sentry"\nrepo = "backend"\n` +
  `organization = "acme"\nproject = "${project}"\n${rest}\n`;

function writeConfig(rest: string, repoRest = "") {
  writeFileSync(
    configPath(),
    `[workspace]\nversion = 1\n\n[defaults]\ntracker = "jira"\ntask_query = "x"\n\n[[repos]]\nname = "backend"\n` +
      `remote = "git@example.com:acme/backend.git"\n${repoRest}${rest}`,
  );
}

async function installIntegration() {
  await saveSentryInstallation(workspaceDir, {
    installationId: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
    orgSlug: "acme",
    accessToken: "oauth-access",
    refreshToken: "oauth-refresh",
    scopes: ["event:read"],
    expiresAt: Date.now() + 3_600_000,
  });
}

/** Answer the auth-token prompts for `projects`; the token is `TOKEN`. */
async function connect(projects: string, deps: WorkerConnectCommandDeps = {}) {
  const asked: string[] = [];
  const replies = ["", "acme", projects, "", TOKEN];
  const code = await runWorkerConnectCommand(["sentry", "--token"], {
    workspaceDir,
    prompt: async (question: string) => {
      asked.push(question);
      return replies.shift() ?? "";
    },
    validateSentry: async ({ project }) => {
      checked.push(project);
      return 2;
    },
    ...deps,
  });
  expect(output()).not.toContain(TOKEN);
  expect(output()).not.toContain(SAVED);
  return { code, asked };
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "worker-sentry-setup-"));
  mkdirSync(join(workspaceDir, "env"));
  delete process.env.SENTRY_AUTH_TOKEN;
  logs = [];
  checked = [];
  console.log = (...args: unknown[]) => void logs.push(args.join(" "));
  console.error = console.log;
  writeConfig("");
});

afterEach(() => {
  Object.assign(console, original);
  if (savedToken === undefined) delete process.env.SENTRY_AUTH_TOKEN;
  else process.env.SENTRY_AUTH_TOKEN = savedToken;
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("the token entered for an existing Sentry monitor", () => {
  test.each([
    ["without the variable", "OTHER=1\n# note\n"],
    ["with a blank one", "OTHER=1\n# note\nSENTRY_AUTH_TOKEN=\n"],
  ])("is stored in an env_file %s", async (_name, content) => {
    writeConfig(monitorToml("m", "api", 'env_file = "env/m.env"'));
    writeFileSync(envPath("m.env"), content);
    chmodSync(envPath("m.env"), 0o644);
    const before = configText();

    expect((await connect("api")).code).toBe(0);
    expect(readFileSync(envPath("m.env"), "utf8")).toBe(
      `OTHER=1\n# note\nSENTRY_AUTH_TOKEN=${TOKEN}\n`,
    );
    expect(statSync(envPath("m.env")).mode & 0o777).toBe(0o600);
    expect(configText()).toBe(before);
    expect(output()).toContain(`Stored its token in ${envPath("m.env")}`);
    expect(output()).not.toContain("already configured");
  });

  test("is stored when env_file does not exist yet", async () => {
    writeConfig(monitorToml("m", "api", 'env_file = "env/m.env"'));
    expect((await connect("api")).code).toBe(0);
    expect(readFileSync(envPath("m.env"), "utf8")).toBe(`SENTRY_AUTH_TOKEN=${TOKEN}\n`);
  });

  test("is stored when only the shell exports it", async () => {
    writeConfig(monitorToml("m", "api", 'env_file = "env/m.env"'));
    process.env.SENTRY_AUTH_TOKEN = TOKEN;
    expect((await connect("api")).code).toBe(0);
    expect(readFileSync(envPath("m.env"), "utf8")).toBe(`SENTRY_AUTH_TOKEN=${TOKEN}\n`);
  });

  const inline = `env = { SENTRY_AUTH_TOKEN = "${SAVED}" }\n`;
  test.each([
    ["the monitor's env_file", "env/m.env", 'env_file = "env/m.env"', ""],
    ["the monitor's inline env", undefined, inline, ""],
    ["the workspace .env", ".env", "", ""],
    ["the repo's env_file", "env/repo.env", "", 'env_file = "env/repo.env"\n'],
    ["the repo's inline env", undefined, "", inline],
  ])("leaves a token saved in %s untouched", async (_name, file, monitorRest, repoRest) => {
    writeConfig(monitorToml("m", "api", monitorRest), repoRest);
    if (file) writeFileSync(join(workspaceDir, file), `SENTRY_AUTH_TOKEN=${SAVED}\n`);
    const before = configText();

    expect((await connect("api")).code).toBe(0);
    expect(output()).toContain('"m" is already configured; no duplicate added');
    expect(output()).toContain(
      monitorRest === inline ? 'entry "m" in workspace.toml' : "connect sentry --yes --org acme",
    );
    expect(configText()).toBe(before);
    if (file) {
      expect(readFileSync(join(workspaceDir, file), "utf8")).toBe(`SENTRY_AUTH_TOKEN=${SAVED}\n`);
    }
    expect(existsSync(envPath("m.env"))).toBe(file === "env/m.env");
  });

  test("is not reported as stored when a blank inline value would hide it", async () => {
    writeConfig(monitorToml("m", "api", 'env = { SENTRY_AUTH_TOKEN = "" }'));
    const before = configText();
    expect((await connect("api")).code).toBe(1);
    expect(output()).toContain("The token was not saved");
    expect(configText()).toBe(before);
  });

  test("says that it replaces the integration", async () => {
    await installIntegration();
    writeConfig(monitorToml("m", "api"));
    expect((await connect("api")).code).toBe(0);
    expect(monitors()[0]?.envFile).toBe("env/m.env");
    expect(output()).toContain('"m" now uses this token instead of the Sentry integration');
  });
});

describe("several projects at the Sentry prompt", () => {
  test("get one monitor each", async () => {
    const { code, asked } = await connect(" api, web,,api");
    expect(code).toBe(0);
    expect(asked[2]).toContain("commas");
    expect(checked).toEqual(["api", "web"]);
    expect(monitors().map(({ id }) => id)).toEqual(["sentry-api", "sentry-web"]);
    for (const { envFile } of monitors()) {
      const path = join(workspaceDir, envFile!);
      expect(readFileSync(path, "utf8")).toBe(`SENTRY_AUTH_TOKEN=${TOKEN}\n`);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  test("write nothing when one fails its check", async () => {
    writeConfig(monitorToml("bare", "api", 'env_file = "env/bare.env"'));
    const before = configText();
    const { code } = await connect("api,web,nope", {
      validateSentry: async ({ project, authToken }) => {
        if (project === "nope") throw new Error(`HTTP 404 for ${authToken}`);
        return 0;
      },
    });
    expect(code).toBe(1);
    expect(output()).toContain("acme/nope: HTTP 404 for ***");
    expect(output()).toContain("No monitor or credential file was written.");
    expect(configText()).toBe(before);
    expect(existsSync(envPath("bare.env"))).toBe(false);
  });

  test("leave configured monitors alone and set up the others", async () => {
    writeConfig(
      monitorToml("done", "api", 'env_file = "env/done.env"') +
        monitorToml("bare", "web", 'env_file = "env/bare.env"'),
    );
    writeFileSync(envPath("done.env"), `SENTRY_AUTH_TOKEN=${SAVED}\n`);

    expect((await connect("api,web,worker")).code).toBe(0);
    expect(checked).toEqual(["api", "web", "worker"]);
    expect(readFileSync(envPath("done.env"), "utf8")).toBe(`SENTRY_AUTH_TOKEN=${SAVED}\n`);
    expect(readFileSync(envPath("bare.env"), "utf8")).toBe(`SENTRY_AUTH_TOKEN=${TOKEN}\n`);
    expect(monitors().map(({ id }) => id)).toEqual(["done", "bare", "sentry-worker"]);
    expect(output()).toContain('"done" is already configured');
  });

  test("a write that fails halfway does not claim that nothing was written", async () => {
    writeConfig(monitorToml("bad", "web", 'env_file = "env/dir"'));
    mkdirSync(envPath("dir"));
    expect((await connect("api,web")).code).toBe(1);
    expect(monitors().map(({ id }) => id)).toEqual(["bad", "sentry-api"]);
    expect(output()).not.toContain("No monitor or credential file was written.");
  });
});

describe("the doctor's Sentry rows", () => {
  const rows = () => sentryCredentialChecks(config(), workspaceDir);

  test("warn about a token that only the shell has, until it is saved", async () => {
    writeConfig(monitorToml("m", "api", 'env_file = "env/m.env"'));
    process.env.SENTRY_AUTH_TOKEN = TOKEN;

    const [ok, warning, ...rest] = rows();
    expect(rest).toEqual([]);
    expect(ok).toMatchObject({
      status: "ok",
      detail: "monitor m: auth token (SENTRY_AUTH_TOKEN)",
    });
    expect(warning).toMatchObject({ id: "sentry-credentials", status: "warn" });
    expect(warning?.detail).toContain("monitor m: SENTRY_AUTH_TOKEN");
    expect(JSON.stringify(rows())).not.toContain(TOKEN);

    const command = /`devintern worker connect ([^`]+)`/.exec(warning!.hint!)![1]!;
    const argv = [...command.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]!);
    expect(await runWorkerConnectCommand(argv, { validateSentry: async () => 0 })).toBe(0);
    expect(rows().map(({ status }) => status)).toEqual(["ok"]);
  });

  test("say that a worker elsewhere falls back to an installed integration", async () => {
    await installIntegration();
    writeConfig(monitorToml("m", "api"));
    process.env.SENTRY_AUTH_TOKEN = TOKEN;
    expect(rows()[1]).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("uses the Sentry integration instead"),
    });
  });

  test("do not warn when a saved layer has a token too", () => {
    writeConfig(monitorToml("m", "api"));
    writeFileSync(join(workspaceDir, ".env"), `SENTRY_AUTH_TOKEN=${SAVED}\n`);
    process.env.SENTRY_AUTH_TOKEN = TOKEN;
    expect(rows().map(({ status }) => status)).toEqual(["ok"]);
  });
});
