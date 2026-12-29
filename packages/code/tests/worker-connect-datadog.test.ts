import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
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

import { parseConnectArgs, runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import type { WorkerConnectCommandDeps } from "../src/lib/init/worker-connect";
import { validateConnectArgs } from "../src/lib/init/worker-connect-validation";
import type { DatadogValidationOptions } from "../src/lib/init/worker-datadog-setup";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import type { DatadogErrorMonitorConfig } from "../src/lib/workspace/config";

const TOKEN = "ddsat_unit_token_123456";
const ROTATED = "ddsat_unit_rotated_654321";

let workspaceDir: string;
let logs: string[];
let stdout: string[];
let searches: DatadogValidationOptions[];
let savedToken: string | undefined;
const saved = { log: console.log, error: console.error };

const configPath = () => join(workspaceDir, "workspace.toml");
const configText = () => readFileSync(configPath(), "utf8");
const tokenFile = (name: string) => join(workspaceDir, "env", name);
const monitors = () => loadWorkspaceConfig(configPath()).errorMonitors;
const doc = () => JSON.parse(stdout.at(-1)!);

function writeConfig(repos: string[], rest = ""): void {
  const entries = repos.map(
    (name) => `[[repos]]\nname = "${name}"\nremote = "git@github.com:acme/${name}.git"\n`,
  );
  writeFileSync(configPath(), `[defaults]\ntracker = "linear"\n\n${entries.join("\n")}${rest}`);
}

const monitorToml = (id: string, ...lines: string[]) =>
  `\n[[error_monitors]]\nid = "${id}"\nprovider = "datadog"\nrepo = "api"\nservice = "web"\n${lines.join("\n")}\n`;

function connect(args: string[], deps: WorkerConnectCommandDeps = {}): Promise<number> {
  return runWorkerConnectCommand(["datadog", ...args], {
    workspaceDir,
    cwd: workspaceDir,
    env: { DATADOG_ACCESS_TOKEN: TOKEN },
    validateDatadog: async (options) => {
      searches.push(options);
      return 3;
    },
    writeStdout: (text) => stdout.push(text),
    writeStderr: (text) => logs.push(text),
    ...deps,
  });
}

/** Answers prompts in order and records the questions. */
function answers(...replies: string[]) {
  const asked: string[] = [];
  const prompt = async (question: string) => {
    asked.push(question);
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`Unexpected prompt: ${question}`);
    return reply;
  };
  return { asked, prompt };
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "connect-datadog-"));
  savedToken = process.env.DATADOG_ACCESS_TOKEN;
  delete process.env.DATADOG_ACCESS_TOKEN;
  logs = [];
  stdout = [];
  searches = [];
  console.log = (...values: unknown[]) => void logs.push(values.join(" "));
  console.error = console.log;
  writeConfig(["api"]);
});

afterEach(() => {
  Object.assign(console, saved);
  if (savedToken === undefined) delete process.env.DATADOG_ACCESS_TOKEN;
  else process.env.DATADOG_ACCESS_TOKEN = savedToken;
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("connect datadog without a terminal", () => {
  test("validates, then writes the monitor and a 0600 token file", async () => {
    const code = await connect([
      "--service",
      "web",
      "--site",
      "datadoghq.eu",
      "--query",
      "env:production",
      "--json",
    ]);

    expect(code).toBe(0);
    expect(searches).toEqual([
      { accessToken: TOKEN, site: "datadoghq.eu", service: "web", query: "env:production" },
    ]);
    expect(doc()).toEqual({
      schema: "devintern.worker-connect",
      version: 1,
      target: "datadog",
      result: "connected",
      credential: { kind: "api-token" },
      monitors: [
        {
          id: "datadog-web",
          service: "web",
          site: "datadoghq.eu",
          repo: "api",
          envFile: "env/datadog-web.env",
          action: "added",
          openIssues: 3,
        },
      ],
    });
    expect(monitors()[0]).toMatchObject({
      provider: "datadog",
      service: "web",
      site: "datadoghq.eu",
      query: "env:production",
    });
    expect(readFileSync(tokenFile("datadog-web.env"), "utf8")).toBe(
      `DATADOG_ACCESS_TOKEN=${TOKEN}\n`,
    );
    expect(statSync(tokenFile("datadog-web.env")).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).toContain("Restart a running worker");
    expect(stdout.join("") + logs.join("")).not.toContain(TOKEN);
  });

  test("warns, without failing, when no open issue matches", async () => {
    expect(await connect(["--service", "wbe", "--json"], { validateDatadog: async () => 0 })).toBe(
      0,
    );
    expect(doc()).toMatchObject({
      result: "connected",
      monitors: [{ openIssues: 0 }],
      warnings: [expect.stringContaining('No open issue matches service "wbe"')],
    });
  });

  test("several services are all checked before any is written", async () => {
    const before = configText();
    const services = ["--service", "web,worker", "--service", "billing", "--json"];
    const code = await connect(services, {
      validateDatadog: async ({ service }) => {
        if (service === "billing") throw new Error(`refused ${TOKEN}`);
        return 1;
      },
    });

    expect(code).toBe(1);
    expect(doc()).toMatchObject({ result: "failure", code: "datadog_validation_failed" });
    expect(doc().error).toContain('service "billing" on datadoghq.com: refused ***');
    expect(doc().error).toContain("Nothing was written");
    expect(configText()).toBe(before);
    expect(existsSync(join(workspaceDir, "env"))).toBe(false);

    expect(await connect(services)).toBe(0);
    expect(monitors().map((monitor) => monitor.id)).toEqual([
      "datadog-web",
      "datadog-worker",
      "datadog-billing",
    ]);
  });

  test("an existing monitor is left alone unless --yes replaces its token", async () => {
    expect(await connect(["--service", "web", "--json"])).toBe(0);
    const before = configText();
    const rotated = { env: { DATADOG_ACCESS_TOKEN: ROTATED } };

    expect(await connect(["--service", "web", "--json"], rotated)).toBe(1);
    expect(doc()).toMatchObject({ code: "monitor_exists" });
    expect(readFileSync(tokenFile("datadog-web.env"), "utf8")).toContain(TOKEN);

    expect(await connect(["--service", "web", "--yes", "--json"], rotated)).toBe(0);
    expect(doc().monitors[0]).toMatchObject({ id: "datadog-web", action: "updated" });
    expect(readFileSync(tokenFile("datadog-web.env"), "utf8")).toBe(
      `DATADOG_ACCESS_TOKEN=${ROTATED}\n`,
    );
    expect(configText()).toBe(before);

    // The same service on another site is another monitor.
    expect(await connect(["--service", "web", "--site", "datadoghq.eu", "--json"])).toBe(0);
    expect(monitors().map((monitor) => monitor.id)).toEqual(["datadog-web", "datadog-web-2"]);
  });

  test("--yes replaces the token in an absolute env_file and keeps its other lines", async () => {
    const shared = join(workspaceDir, "shared.env");
    writeFileSync(shared, `OTHER=1\nexport DATADOG_ACCESS_TOKEN=${TOKEN}\n`, { mode: 0o644 });
    writeConfig(["api"], monitorToml("prod", `env_file = "${shared}"`));

    const code = await connect(["--service", "web", "--yes", "--json"], {
      env: { DATADOG_ACCESS_TOKEN: ROTATED },
    });

    expect(code).toBe(0);
    expect(readFileSync(shared, "utf8")).toBe(`OTHER=1\nDATADOG_ACCESS_TOKEN=${ROTATED}\n`);
    expect(statSync(shared).mode & 0o777).toBe(0o600);
  });

  test("--yes picks the monitor with the given query and checks the query it keeps", async () => {
    writeConfig(
      ["api"],
      monitorToml("prod", 'query = "env:production"') +
        monitorToml("staging", 'query = "env:staging"'),
    );

    const args = ["--service", "web", "--yes", "--json"];
    expect(await connect([...args, "--query", "env:staging"])).toBe(0);
    expect(doc().monitors[0]).toMatchObject({ id: "staging", action: "updated" });
    expect(monitors().map((monitor) => monitor.envFile)).toEqual([undefined, "env/staging.env"]);

    expect(await connect([...args, "--query", "env:other"])).toBe(0);
    expect(searches.at(-1)?.query).toBe("env:production");
    expect(doc().warnings[0]).toContain('"prod" keeps its existing query');
  });

  test("an inline token is reported instead of replaced", async () => {
    writeConfig(["api"], monitorToml("prod", 'env = { DATADOG_ACCESS_TOKEN = "inline" }'));
    const before = configText();

    expect(await connect(["--service", "web", "--yes", "--json"])).toBe(0);
    expect(doc()).toMatchObject({
      monitors: [{ action: "unchanged" }],
      warnings: [expect.stringContaining("sets DATADOG_ACCESS_TOKEN inline")],
    });
    expect(configText()).toBe(before);
  });

  test("the token comes from a 0600 --env-file or the environment, never a flag", async () => {
    const path = join(workspaceDir, "input.env");
    writeFileSync(path, `DATADOG_ACCESS_TOKEN=${TOKEN}\n`, { mode: 0o644 });
    const args = ["--service", "web", "--json"];

    expect(await connect(args, { env: {} })).toBe(1);
    expect(doc()).toMatchObject({ code: "missing_token", missing: ["DATADOG_ACCESS_TOKEN"] });
    expect(await connect([...args, "--env-file", path], { env: {} })).toBe(1);
    expect(doc()).toMatchObject({ code: "env_file_unreadable" });

    rmSync(path);
    writeFileSync(path, `DATADOG_ACCESS_TOKEN=${TOKEN}\n`, { mode: 0o600 });
    expect(await connect([...args, "--env-file", "input.env"], { env: {} })).toBe(0);

    for (const flags of [
      ["--token", TOKEN],
      ["--access-token", TOKEN],
      [`--datadog-access-token=${TOKEN}`],
      [TOKEN],
    ]) {
      logs = [];
      expect(await connect(["--json", ...flags])).toBe(1);
      expect(doc().error).toContain("Set DATADOG_ACCESS_TOKEN");
      expect(doc().error + logs.join("")).not.toContain(TOKEN);
    }
  });

  test.each([
    [["--query", "x"], { code: "missing_flags", missing: ["--service"] }],
    [["--service", "web", "--site", "example.com"], { code: "invalid_datadog_site" }],
    [["--service", 'we"b'], { code: "invalid_datadog_service" }],
    [["--service", "web", "--query", "(env:x"], { code: "invalid_datadog_query" }],
    [["--service", "web", "--repo", "nope"], { code: "unknown_repo" }],
  ])("%j is refused before any request", async (args, expected) => {
    expect(await connect([...args, "--json"])).toBe(1);
    expect(doc()).toMatchObject({ target: "datadog", result: "failure", ...expected });
    expect(searches).toEqual([]);
  });

  test("several repositories need --repo", async () => {
    writeConfig(["api", "web"]);
    expect(await connect(["--service", "web", "--json"])).toBe(1);
    expect(doc()).toMatchObject({ code: "repo_required", missing: ["--repo"] });
    expect(await connect(["--service", "web", "--repo", "web", "--json"])).toBe(0);
    expect(doc().monitors[0].repo).toBe("web");
  });
});

test.each([[[]], [["--repo", "api"]]])(
  "flags in a workspace without repositories point to add-repo (%j)",
  async (repoArgs) => {
    writeConfig([]);
    expect(await connect(["--service", "web", "--json", ...repoArgs])).toBe(1);
    expect(doc()).toMatchObject({
      code: "repo_required",
      error: expect.stringContaining("devintern worker add-repo"),
    });
    expect(doc()).not.toHaveProperty("missing");
    expect(searches).toEqual([]);
  },
);

describe("connect datadog at a terminal", () => {
  test("asks again after a wrong answer, then stores the typed token", async () => {
    writeConfig(["api", "web"]);
    const { asked, prompt } = answers(
      "99",
      "4",
      "",
      "checkout",
      "nope",
      "web",
      "(env:x",
      "env:production",
      TOKEN,
    );

    expect(await connect([], { prompt, env: {} })).toBe(0);
    expect(searches).toEqual([
      { accessToken: TOKEN, site: "datadoghq.eu", service: "checkout", query: "env:production" },
    ]);
    expect(monitors()[0]).toMatchObject({ repo: "web", site: "datadoghq.eu" });
    expect(asked.at(-1)).toContain("input hidden");
    const output = logs.join("\n");
    expect(output).toContain("Organization Settings > Service Accounts");
    expect(output).toContain("only the error_tracking_read scope");
    expect(output).toContain("3 open issue(s)");
    expect(output).not.toContain(TOKEN);
  });

  test("a configured monitor is left alone, with the command that replaces its token", async () => {
    writeConfig(["api"], monitorToml("prod", 'env_file = "env/prod.env"'));
    mkdirSync(join(workspaceDir, "env"));
    writeFileSync(tokenFile("prod.env"), "DATADOG_ACCESS_TOKEN=old\n");
    const { prompt } = answers("", "web", "");

    expect(await connect([], { prompt, env: {} })).toBe(0);
    expect(searches).toEqual([]);
    expect(readFileSync(tokenFile("prod.env"), "utf8")).toBe("DATADOG_ACCESS_TOKEN=old\n");
    expect(logs.join("\n")).toContain(
      "connect datadog --yes --site datadoghq.com --service web --repo api",
    );
  });

  test("a monitor without a token gets the typed one", async () => {
    writeConfig(["api"], monitorToml("prod"));
    const { prompt } = answers("", "web", "", TOKEN);

    expect(await connect([], { prompt, env: {} })).toBe(0);
    expect(monitors()).toHaveLength(1);
    expect((monitors()[0] as DatadogErrorMonitorConfig).envFile).toBe("env/prod.env");
    expect(readFileSync(tokenFile("prod.env"), "utf8")).toBe(`DATADOG_ACCESS_TOKEN=${TOKEN}\n`);
  });

  test("a token that only the shell exports is stored for an existing monitor", async () => {
    writeConfig(["api"], monitorToml("prod"));
    process.env.DATADOG_ACCESS_TOKEN = TOKEN;
    const { prompt } = answers("", "web", "");

    expect(await connect([], { prompt })).toBe(0);
    expect(monitors()).toHaveLength(1);
    expect(monitors()[0]?.envFile).toBe("env/prod.env");
    expect(readFileSync(tokenFile("prod.env"), "utf8")).toBe(`DATADOG_ACCESS_TOKEN=${TOKEN}\n`);
    const output = logs.join("\n");
    expect(output).not.toContain("already configured");
    expect(output).not.toContain(TOKEN);
  });

  const inlineLayer = `env = { DATADOG_ACCESS_TOKEN = "${ROTATED}" }\n`;
  const fileLayer = 'env_file = "layer.env"\n';
  const team = '\n[[teams]]\nname = "core"\ntracker = "linear"\ntask_query = "x"\n';

  test.each([
    ["workspace", "", undefined],
    ["repo file", fileLayer, undefined],
    ["repo inline", inlineLayer, undefined],
    ["team file", "", fileLayer],
    ["team inline", "", inlineLayer],
  ])(
    "a token in the %s layer counts as configured",
    async (layer: string, repoLayer: string, teamLayer: string | undefined) => {
      writeConfig(
        ["api"],
        repoLayer +
          (teamLayer ? team + teamLayer : "") +
          monitorToml("prod", ...(teamLayer ? ['team = "core"'] : [])),
      );
      if (!repoLayer.includes("env = ") && !teamLayer?.includes("env = ")) {
        writeFileSync(
          join(workspaceDir, layer === "workspace" ? ".env" : "layer.env"),
          `DATADOG_ACCESS_TOKEN=${ROTATED}\n`,
        );
      }
      const before = configText();
      const { prompt } = answers("", "web", "");

      expect(await connect([], { prompt })).toBe(0);
      const output = logs.join("\n");
      expect(output).toContain('"prod" is already configured');
      expect(output).toContain("connect datadog --yes");
      expect(output).not.toContain(ROTATED);
      expect(searches).toEqual([]);
      expect(configText()).toBe(before);
    },
  );

  test("an inline token has to be edited in workspace.toml, not replaced with --yes", async () => {
    writeConfig(["api"], monitorToml("prod", `env = { DATADOG_ACCESS_TOKEN = "${ROTATED}" }`));
    const before = configText();
    const { prompt } = answers("", "web", "");

    expect(await connect([], { prompt })).toBe(0);
    const output = logs.join("\n");
    expect(output).toContain('"prod" is already configured');
    expect(output).toContain("set inline");
    expect(output).toContain("[[error_monitors]]");
    expect(output).toContain("workspace.toml");
    expect(output).not.toContain("--yes");
    expect(output).not.toContain(ROTATED);
    expect(configText()).toBe(before);
  });

  test("several services separated by commas become one monitor each", async () => {
    const { asked, prompt } = answers(
      "",
      " , ",
      'web,we"b',
      "web, worker,,web",
      "env:production",
      TOKEN,
    );

    expect(await connect([], { prompt, env: {} })).toBe(0);
    expect(asked[1]).toContain("commas");
    expect(asked.filter((question) => question === asked[1])).toHaveLength(3);
    expect(searches.map(({ service, query }) => [service, query])).toEqual([
      ["web", "env:production"],
      ["worker", "env:production"],
    ]);
    expect(monitors().map((monitor) => monitor.id)).toEqual(["datadog-web", "datadog-worker"]);
  });

  test("only the services without a configured monitor are set up", async () => {
    writeConfig(
      ["api"],
      monitorToml("prod", 'env_file = "env/prod.env"') +
        monitorToml("bare").replace('"web"', '"worker"'),
    );
    mkdirSync(join(workspaceDir, "env"));
    writeFileSync(tokenFile("prod.env"), "DATADOG_ACCESS_TOKEN=old\n");
    const { prompt } = answers("", "web,worker,billing", "", TOKEN);

    expect(await connect([], { prompt, env: {} })).toBe(0);
    expect(searches.map(({ service }) => service)).toEqual(["worker", "billing"]);
    expect(monitors().map(({ id, envFile }) => [id, envFile])).toEqual([
      ["prod", "env/prod.env"],
      ["bare", "env/bare.env"],
      ["datadog-billing", "env/datadog-billing.env"],
    ]);
    expect(readFileSync(tokenFile("prod.env"), "utf8")).toBe("DATADOG_ACCESS_TOKEN=old\n");
    const output = logs.join("\n");
    expect(output).toContain('"prod" is already configured; it was left alone');
    expect(output).toContain('"bare" updated');
    expect(output).toContain('"datadog-billing" added');
  });

  test("an unknown --repo fails before any question", async () => {
    const { asked, prompt } = answers();
    expect(await connect(["--repo", "nope"], { prompt })).toBe(1);
    expect(asked).toEqual([]);
    expect(logs.join("\n")).toContain('"nope" does not exist');
  });

  test("a workspace without repositories fails before any question", async () => {
    writeConfig([]);
    const { asked, prompt } = answers();
    expect(await connect([], { prompt })).toBe(1);
    expect(asked).toEqual([]);
    expect(logs.join("\n")).toContain("devintern worker add-repo");
  });
});

test.each([
  [["github", "--service", "x"], "--service is only valid for the Datadog"],
  [["github", "--query", "x"], "--query is only valid for the Sentry and Datadog"],
  [["datadog", "--org", "x"], "--org is only valid for the Sentry"],
  [["datadog", "--no-wait"], "--no-wait is only valid for"],
  [["datadog", "--status"], "--status is only valid for"],
  [["datadog", "--takeover"], "--takeover is only valid for relay"],
  [["datadog", "--team", "x"], "--team is only valid for"],
  [["datdog"], "sentry, datadog, status"],
])("%j is rejected", (args, message) => {
  expect(validateConnectArgs(parseConnectArgs(args))).toContain(message);
});
