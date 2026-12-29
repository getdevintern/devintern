import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { describeCustomWorkerSettings } from "../src/lib/init/worker-init-policy";
import { datadogCredentialChecks } from "../src/lib/observability/datadog-credential-check";
import { toWorkspaceConfigView } from "../src/lib/observability/dashboard-workspace";
import { buildEnvStatus } from "../src/lib/observability/env-status";
import { resolveRunIdentity, runOriginEnv } from "../src/lib/task/run-identity";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { buildErrorMonitorAcquirers } from "../src/lib/workspace/worker-sources";

const REPO = `
[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

function toml(...lines: string[]): string {
  return [
    REPO,
    "[[error_monitors]]",
    'id = "api-production"',
    'provider = "datadog"',
    ...lines,
  ].join("\n");
}

const parse = (...lines: string[]) => parseWorkspaceConfig(toml(...lines)).errorMonitors;

describe("Datadog [[error_monitors]]", () => {
  test("applies defaults", () => {
    expect(parse('service = "api"')).toEqual([
      {
        id: "api-production",
        provider: "datadog",
        enabled: true,
        repo: "backend",
        team: undefined,
        service: "api",
        site: "datadoghq.com",
        query: undefined,
        intervalSeconds: 60,
        minOccurrences: 5,
        maxIssuesPerTick: 3,
        commentOnAction: false,
        envFile: undefined,
        env: {},
      },
    ]);
  });

  test("reads site, query, and the shared keys", () => {
    expect(
      parse(
        'service = "api"',
        'site = "us2.ddog-gov.com"',
        'query = "env:a OR env:b"',
        "min_occurrences = 2",
        "comment_on_action = false",
        'env = { DATADOG_ACCESS_TOKEN = "t" }',
      )[0],
    ).toMatchObject({
      site: "us2.ddog-gov.com",
      query: "env:a OR env:b",
      minOccurrences: 2,
      env: { DATADOG_ACCESS_TOKEN: "t" },
    });
  });

  test.each([
    [[], "service is required for Datadog"],
    [['service = "a\\" OR service:\\"b"'], "service must not contain quotes"],
    [['service = "api"', 'site = "evil.example"'], 'site "evil.example" must be one of'],
    [['service = "api"', 'site = "https://datadoghq.com"'], "must be one of"],
    [['service = "api"', 'query = "a) OR (b"'], "query has unbalanced quotes or parentheses"],
    [['service = "api"', "comment_on_action = true"], "comment_on_action is not supported"],
    [['service = "api"', 'organization = "acme"'], "organization is a Sentry setting"],
    [['service = "api"', 'project = "api"'], "project is a Sentry setting"],
    [['service = "api"', 'base_url = "http://127.0.0.1"'], "base_url is a Sentry setting"],
  ])("rejects %j", (lines, message) => {
    expect(() => parse(...lines)).toThrow(message);
  });

  test("an unknown provider names both supported ones", () => {
    expect(() =>
      parseWorkspaceConfig(`${REPO}\n[[error_monitors]]\nid = "x"\nprovider = "rollbar"\n`),
    ).toThrow('provider must be "sentry" or "datadog"');
  });
});

describe("Datadog monitors in the worker and dashboard", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "datadog-config-"));
    mkdirSync(join(workspaceDir, "env"));
  });
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  const both = `${toml(
    'service = "api"',
    'env_file = "env/datadog.env"',
  )}\n[[error_monitors]]\nid = "web"\nprovider = "sentry"\norganization = "acme"\nproject = "web"\nenv = { SENTRY_AUTH_TOKEN = "s" }\n`;

  test("relayed Sentry events only reach Sentry monitors", async () => {
    writeFileSync(join(workspaceDir, "env/datadog.env"), "DATADOG_ACCESS_TOKEN=t\n");
    const stops: Array<() => unknown> = [];
    try {
      const { acquirers, sentryTargets } = await buildErrorMonitorAcquirers({
        runtime: {
          onStop: (_name: string, stop: () => unknown) => stops.push(stop),
        } as never,
        config: parseWorkspaceConfig(both),
        workspaceDir,
        state: { dbPath: join(workspaceDir, "state.db") } as never,
        repoManager: {} as never,
        supervisor: {} as never,
      });
      expect(acquirers.map((acquirer) => acquirer.name)).toEqual([
        "errors:datadog:api-production",
        "errors:sentry:web",
      ]);
      expect(sentryTargets.map((target) => target.id)).toEqual(["web"]);
    } finally {
      for (const stop of stops) await stop();
    }
  });

  test("the workspace view, env status, and setup summary describe the monitor", () => {
    writeFileSync(join(workspaceDir, "workspace.toml"), both);
    const [monitor] = toWorkspaceConfigView(parseWorkspaceConfig(both), workspaceDir).errorMonitors;
    expect(monitor).toMatchObject({ provider: "datadog", service: "api", site: "datadoghq.com" });
    expect(monitor).not.toHaveProperty("organization");

    const credential = () =>
      buildEnvStatus(workspaceDir).credentials.find((row) => row.kind === "error_monitor");
    expect(credential()).toMatchObject({
      subject: "datadog monitor api-production",
      keys: [{ name: "DATADOG_ACCESS_TOKEN", set: false }],
      satisfied: false,
    });
    writeFileSync(join(workspaceDir, "env/datadog.env"), "DATADOG_ACCESS_TOKEN=t\n");
    expect(credential()?.satisfied).toBe(true);

    expect(describeCustomWorkerSettings(parseWorkspaceConfig(both))).toContain(
      "1 Sentry monitor, 1 Datadog monitor",
    );
  });

  test("the doctor explains each token problem", async () => {
    const row = async (respond: () => Response, options: { token?: string; offline?: boolean }) => {
      const env = options.token ? `env = { DATADOG_ACCESS_TOKEN = "${options.token}" }` : "";
      const [check] = await datadogCredentialChecks({
        config: parseWorkspaceConfig(toml('service = "api"', env)),
        workspaceDir,
        offline: options.offline ?? false,
        timeoutMs: 1000,
        deps: {
          datadogRequests: {
            fetchImpl: (async () => respond()) as never,
            sleepImpl: async () => {},
          },
        },
      });
      return check;
    };
    const status = (code: number) => () => Response.json({ errors: [] }, { status: code });
    const unreachable = () => {
      throw new Error("connect refused");
    };

    expect(await row(unreachable, {})).toMatchObject({
      status: "fail",
      detail: "monitor api-production: no DATADOG_ACCESS_TOKEN",
      hint: expect.stringContaining("`devintern worker connect datadog --workspace "),
      nextStep: {
        id: "datadog_connect",
        command: expect.stringContaining(
          "connect datadog --yes --json --site datadoghq.com --service api --repo backend",
        ),
      },
    });
    expect(await row(unreachable, { token: "t", offline: true })).toMatchObject({ status: "warn" });
    expect(await row(() => Response.json({ data: [] }), { token: "t" })).toMatchObject({
      status: "ok",
      detail: expect.stringContaining("0 open issues for service api"),
    });
    for (const [respond, expected, hint] of [
      [status(401), "fail", "Create a new access token on datadoghq.com"],
      [status(403), "fail", "Add the error_tracking_read scope"],
      [status(400), "fail", "Check `query`"],
      [status(429), "warn", "rerun"],
      [unreachable, "fail", "can reach https://api.datadoghq.com"],
    ] as const) {
      const check = await row(respond, { token: "t" });
      expect(check?.status).toBe(expected);
      expect(check?.hint).toContain(hint);
    }
  });

  test("the doctor warns about a token that only the shell has", async () => {
    const savedToken = process.env.DATADOG_ACCESS_TOKEN;
    const rows = (respond: () => Response, offline = false) =>
      datadogCredentialChecks({
        config: parseWorkspaceConfig(toml('service = "api"')),
        workspaceDir,
        offline,
        timeoutMs: 1000,
        deps: { datadogRequests: { fetchImpl: (async () => respond()) as never } },
      });
    const works = () => Response.json({ data: [] });
    process.env.DATADOG_ACCESS_TOKEN = "ddsat_shell";
    try {
      const [ok, warning, ...rest] = await rows(works);
      expect(rest).toEqual([]);
      expect(ok?.status).toBe("ok");
      expect(warning).toMatchObject({
        id: "datadog-credentials",
        status: "warn",
        detail: expect.stringContaining("monitor api-production: DATADOG_ACCESS_TOKEN"),
        hint: expect.stringContaining(
          "`devintern worker connect datadog --yes --site datadoghq.com --service api --repo backend",
        ),
      });
      expect(JSON.stringify([ok, warning])).not.toContain("ddsat_shell");
      expect((await rows(works, true)).map(({ status }) => status)).toEqual(["warn", "warn"]);
      const rejected = await rows(() => Response.json({ errors: [] }, { status: 401 }));
      expect(rejected.map(({ status }) => status)).toEqual(["fail"]);

      writeFileSync(join(workspaceDir, ".env"), "DATADOG_ACCESS_TOKEN=ddsat_saved\n");
      expect((await rows(works)).map(({ status }) => status)).toEqual(["ok"]);
    } finally {
      if (savedToken === undefined) delete process.env.DATADOG_ACCESS_TOKEN;
      else process.env.DATADOG_ACCESS_TOKEN = savedToken;
    }
  });
});

test("an error-monitor run is recorded under its provider", () => {
  expect(resolveRunIdentity(runOriginEnv("error_monitor", "datadog") as never)).toMatchObject({
    origin: "error_monitor",
    tracker: "datadog",
  });
  expect(resolveRunIdentity(runOriginEnv("worker", "datadog") as never).tracker).toBe("jira");
});
