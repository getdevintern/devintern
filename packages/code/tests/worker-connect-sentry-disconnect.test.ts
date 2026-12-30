import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import type { WorkerConnectCommandDeps } from "../src/lib/init/worker-connect";
import {
  findSentryInstallation,
  getSentryAccessToken,
  loadSentryInstallations,
  saveSentryInstallation,
  sentryCredentialPath,
} from "../src/lib/observability/sentry-oauth-store";
import type { SentryInstallation } from "../src/lib/observability/sentry-oauth-store";
import { loadRelayState, saveRelayState } from "../src/lib/relay/connect";
import { loadPendingSentryAuthorization } from "../src/lib/relay/sentry-oauth";

const RELAY = "https://relay.test";
const HOUR = 60 * 60 * 1000;
const WORKER_ID = `wkr_${"a1".repeat(16)}`;
const OWNED_REPO = { kind: "repo", key: "acme/backend" } as const;

let workspaceDir: string;
let requests: Array<{ url: string; body: Record<string, unknown>; authorization?: string }>;
let answer: () => Response | Promise<Response>;
let out: string[];
let stdout: string[];
const original = { log: console.log, error: console.error };
const savedEnv = {
  SENTRY_AUTH_TOKEN: process.env.SENTRY_AUTH_TOKEN,
  DEVINTERN_WORKSPACE_DIR: process.env.DEVINTERN_WORKSPACE_DIR,
};

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  requests.push({
    url: String(input),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
  });
  return answer();
}) as typeof fetch;

/** Runs without `prompt`, and the test runner has no terminal: a question would fail. */
function disconnect(args: string[] = [], deps: WorkerConnectCommandDeps = {}) {
  return runWorkerConnectCommand(["sentry", "--disconnect", ...args], {
    workspaceDir,
    relayUrl: RELAY,
    fetchImpl: fakeFetch,
    getAccessToken: async () => "session",
    env: {},
    writeStdout: (text) => stdout.push(text),
    writeStderr: (text) => out.push(text),
    ...deps,
  });
}

function save(orgSlug: string, overrides: Partial<SentryInstallation> = {}) {
  return saveSentryInstallation(workspaceDir, {
    installationId: `id-${orgSlug}`,
    orgSlug,
    accessToken: `access-${orgSlug}`,
    refreshToken: `refresh-${orgSlug}`,
    expiresAt: Date.now() + 8 * HOUR,
    scopes: [],
    ...overrides,
  });
}

function seedRelayState() {
  saveRelayState(
    {
      relayUrl: RELAY,
      customerId: "c1",
      connectedAt: "2026-01-01T00:00:00.000Z",
      registrations: [],
      relayToken: "drt_1",
      sources: [{ source: "linear" }, { source: "sentry" }],
      worker: {
        workerId: WORKER_ID,
        label: "test",
        registeredAt: "2026-01-01T00:00:00.000Z",
        startCursor: 0,
        owned: [OWNED_REPO, { kind: "source", key: "sentry" }],
      },
    },
    workspaceDir,
  );
}

function seedPending() {
  const path = join(workspaceDir, "state", "code", "sentry-oauth.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      state: "s1",
      authorizeUrl: "https://sentry.io/x",
      expiresAt: Date.now() + HOUR,
      relayUrl: RELAY,
    }),
  );
}

function monitor(id: string, extra = "") {
  return `\n[[error_monitors]]\nid = "${id}"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "${id}"\n${extra}`;
}

const configPath = () => join(workspaceDir, "workspace.toml");
const orgs = () => loadSentryInstallations(workspaceDir).map((entry) => entry.orgSlug);
const text = () => out.join("\n");
const jsonDoc = () => JSON.parse(stdout.join("")) as Record<string, any>;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "devintern-sentry-disconnect-"));
  writeFileSync(
    configPath(),
    `[defaults]\ntracker = "linear"\n\n[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"\n`,
  );
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
  delete process.env.SENTRY_AUTH_TOKEN;
  requests = [];
  out = [];
  stdout = [];
  answer = () => Response.json({ removed: true });
  console.log = (...values: unknown[]) => out.push(values.join(" "));
  console.error = console.log;
});

afterEach(() => {
  Object.assign(console, original);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("connect sentry --disconnect", () => {
  test("removes the only organization from the relay, then locally", async () => {
    await save("acme");
    seedRelayState();
    seedPending();
    const config = readFileSync(configPath(), "utf8");
    answer = () => {
      // The relay is asked first: a failure must leave something to retry with.
      expect(orgs()).toEqual(["acme"]);
      return Response.json({ removed: true });
    };

    expect(await disconnect()).toBe(0);

    // One request: no capability probe, no worker registration.
    expect(requests).toEqual([
      {
        url: `${RELAY}/v1/connect`,
        body: { action: "disconnect-sentry-app", installationId: "id-acme" },
        authorization: "Bearer session",
      },
    ]);
    expect(existsSync(sentryCredentialPath(workspaceDir))).toBe(false);
    expect(loadPendingSentryAuthorization(workspaceDir)).toBeNull();
    const state = loadRelayState(workspaceDir);
    expect(state?.sources).toEqual([{ source: "linear" }]);
    expect(state?.worker?.owned).toEqual([OWNED_REPO]);
    expect(readFileSync(configPath(), "utf8")).toBe(config);
    expect(text()).toContain("still installed in Sentry");
    expect(text()).toContain("https://sentry.io/settings/acme/integrations/");
    expect(text()).toContain("Other workspaces and machines");
    expect(text()).toContain("devintern worker connect sentry --org acme");
    expect(text()).not.toContain("access-acme");
  });

  test("--org removes one of several and keeps what the others share", async () => {
    await save("acme");
    await save("globex");
    seedRelayState();
    seedPending();

    expect(await disconnect(["--org", "ACME"])).toBe(0);
    expect(requests[0]!.body.installationId).toBe("id-acme");
    expect(orgs()).toEqual(["globex"]);
    expect(findSentryInstallation(workspaceDir, "globex")?.refreshToken).toBe("refresh-globex");
    expect(loadRelayState(workspaceDir)?.sources).toContainEqual({ source: "sentry" });
    expect(loadRelayState(workspaceDir)?.worker?.owned).toHaveLength(2);
    expect(loadPendingSentryAuthorization(workspaceDir)).not.toBeNull();

    expect(await disconnect()).toBe(0);
    expect(orgs()).toEqual([]);
    expect(loadRelayState(workspaceDir)?.sources).toEqual([{ source: "linear" }]);
    expect(loadPendingSentryAuthorization(workspaceDir)).toBeNull();
  });

  test("several organizations without --org change nothing", async () => {
    await save("acme");
    await save("globex");

    expect(await disconnect(["--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({
      target: "sentry",
      result: "failure",
      code: "org_required",
      missing: ["--org"],
    });
    expect(jsonDoc().error).toContain("acme, globex");
    expect(jsonDoc().error).toContain("connect sentry --disconnect --org <slug> --json");
    expect(orgs()).toEqual(["acme", "globex"]);
    expect(requests).toEqual([]);
  });

  test("an unknown organization lists the connected ones", async () => {
    await save("acme");

    expect(await disconnect(["--org", "nope", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({ result: "failure", code: "unknown_org" });
    expect(jsonDoc().error).toContain("Connected: acme.");
    expect(orgs()).toEqual(["acme"]);
    expect(requests).toEqual([]);
  });

  test("an entry that needs re-authorization can be removed", async () => {
    await save("acme", { needsReauth: true });
    expect(await disconnect()).toBe(0);
    expect(orgs()).toEqual([]);
  });

  test("removed: false is the requested end state", async () => {
    await save("acme");
    answer = () => Response.json({ removed: false });
    expect(await disconnect(["--json"])).toBe(0);
    expect(jsonDoc()).toEqual({
      schema: "devintern.worker-connect",
      version: 1,
      target: "sentry",
      result: "disconnected",
    });
    expect(orgs()).toEqual([]);
    expect(text()).toContain("The relay had nothing registered for it.");
  });

  const failures: Array<[string, () => Response, string]> = [
    ["an error", () => Response.json({ error: "relay is down" }, { status: 500 }), "relay is down"],
    ["a 404", () => new Response("not found", { status: 404 }), "HTTP 404"],
    ["an unreadable success", () => new Response("<html>"), "invalid answer"],
    [
      "no connection",
      () => {
        throw new Error("Unable to connect");
      },
      "Unable to connect.",
    ],
  ];
  for (const [name, respond, message] of failures) {
    test(`${name} from the relay keeps the entry for a retry`, async () => {
      await save("acme");
      seedRelayState();
      seedPending();
      answer = respond;

      expect(await disconnect(["--json"])).toBe(1);
      expect(jsonDoc()).toMatchObject({ result: "failure", code: "sentry_disconnect_failed" });
      expect(jsonDoc().error).toContain(message);
      expect(jsonDoc().error).toContain("run the command again to retry");
      expect(orgs()).toEqual(["acme"]);
      expect(loadRelayState(workspaceDir)?.sources).toContainEqual({ source: "sentry" });
      expect(loadPendingSentryAuthorization(workspaceDir)).not.toBeNull();

      answer = () => Response.json({ removed: true });
      expect(await disconnect()).toBe(0);
      expect(orgs()).toEqual([]);
    });
  }

  test("without a sign-in nothing is removed", async () => {
    await save("acme");
    const getAccessToken = async () => {
      throw new Error("Not authenticated.");
    };
    expect(await disconnect(["--json"], { getAccessToken })).toBe(2);
    expect(jsonDoc()).toMatchObject({
      target: "sentry",
      result: "action_required",
      code: "not_signed_in",
      nextSteps: [{ id: "sign-in" }],
    });
    expect(text()).toContain("Nothing was removed");
    expect(orgs()).toEqual(["acme"]);
    expect(requests).toEqual([]);
  });

  test("with nothing connected it says so and succeeds, signed in or not", async () => {
    const getAccessToken = async () => {
      throw new Error("Not authenticated.");
    };
    expect(await disconnect(["--org", "acme", "--json"], { getAccessToken })).toBe(0);
    expect(jsonDoc().result).toBe("disconnected");
    expect(text()).toContain("No Sentry integration connection to remove");
    expect(requests).toEqual([]);
  });

  test("clears an unfinished install when that is all there is", async () => {
    seedPending();
    expect(await disconnect()).toBe(0);
    expect(loadPendingSentryAuthorization(workspaceDir)).toBeNull();
    expect(text()).toContain("Cleared the unfinished Sentry install");
    expect(requests).toEqual([]);
  });

  test("asks the relay this workspace is paired with", async () => {
    await save("acme");
    seedRelayState();
    expect(await disconnect([], { relayUrl: undefined })).toBe(0);
    expect(requests[0]!.url).toBe(`${RELAY}/v1/connect`);
  });

  test("a refresh that is running cannot write the entry back", async () => {
    await save("acme", { expiresAt: Date.now() + 1000 });
    let finishRefresh = () => {};
    let refreshStarted = () => {};
    const started = new Promise<void>((resolve) => (refreshStarted = resolve));
    const token = getSentryAccessToken({
      workspaceDir,
      organization: "acme",
      refreshTokens: async () => {
        refreshStarted();
        await new Promise<void>((resolve) => (finishRefresh = resolve));
        return {
          accessToken: "rotated",
          refreshToken: "rotated",
          expiresAt: Date.now() + 8 * HOUR,
          scopes: [],
        };
      },
    });
    await started;
    const disconnected = disconnect();
    await Bun.sleep(80);
    expect(requests).toEqual([]);

    finishRefresh();
    expect(await token).toBe("rotated");
    expect(await disconnected).toBe(0);
    expect(existsSync(sentryCredentialPath(workspaceDir))).toBe(false);
  });
});

describe("monitors after --disconnect", () => {
  test("names the enabled monitors left without a credential", async () => {
    await save("acme");
    await save("globex");
    writeFileSync(join(workspaceDir, "sentry.env"), "SENTRY_AUTH_TOKEN=own\n", { mode: 0o600 });
    writeFileSync(
      configPath(),
      readFileSync(configPath(), "utf8") +
        monitor("plain") +
        monitor("file-token", 'env_file = "sentry.env"\n') +
        monitor("inline-token", 'env = { SENTRY_AUTH_TOKEN = "own" }\n') +
        monitor("off", "enabled = false\n") +
        monitor("self-hosted", 'base_url = "https://sentry.example.com"\n') +
        monitor("elsewhere").replace('"acme"', '"globex"'),
    );

    expect(await disconnect(["--org", "acme", "--json"])).toBe(0);
    const { warnings } = jsonDoc();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('credential now: "plain" (acme/plain). Connect again');
    expect(warnings[0]).toContain("devintern worker connect sentry --org acme");
    expect(warnings[0]).toContain("SENTRY_AUTH_TOKEN");
    expect(warnings[0]).toContain("[[error_monitors]]");
    expect(text()).toContain(warnings[0]);
  });

  test("SENTRY_AUTH_TOKEN in the environment does not start the token flow", async () => {
    await save("acme");
    writeFileSync(configPath(), readFileSync(configPath(), "utf8") + monitor("plain"));

    expect(await disconnect(["--json"], { env: { SENTRY_AUTH_TOKEN: "shell-secret" } })).toBe(0);
    expect(requests.map((request) => request.body.action)).toEqual(["disconnect-sentry-app"]);
    expect(orgs()).toEqual([]);
    // The monitor works from this shell only, which is worth a different warning.
    expect(jsonDoc().warnings).toEqual([
      expect.stringContaining('"plain" (acme/plain) now depends on the SENTRY_AUTH_TOKEN'),
    ]);
    expect(text() + stdout.join("")).not.toContain("shell-secret");
  });
});

describe("--disconnect flag rules", () => {
  const conflicts: Array<[string[], string]> = [
    [["--no-wait"], "--no-wait"],
    [["--status"], "--status"],
    [["--claim", "ABCD"], "--claim"],
    [["--token"], "--token"],
    [["--env-file", "x.env"], "--env-file"],
    [["--project", "api"], "--project"],
    [["--repo", "backend"], "--repo"],
    [["--query", "x"], "--query"],
    [["--yes"], "--yes"],
    [["--sentry-url", "https://sentry.example.com"], "--sentry-url (self-hosted"],
  ];
  for (const [flags, named] of conflicts) {
    test(`rejects ${flags[0]}`, async () => {
      await save("acme");
      expect(await disconnect(flags)).toBe(1);
      expect(text()).toContain(`--disconnect and ${named}`);
      expect(text()).toContain("cannot be combined.");
      expect(orgs()).toEqual(["acme"]);
      expect(requests).toEqual([]);
    });
  }

  test("rejects --takeover", async () => {
    await save("acme");
    expect(await disconnect(["--takeover"])).toBe(1);
    expect(text()).toContain("--takeover and --disconnect cannot be combined.");
    expect(orgs()).toEqual(["acme"]);
  });

  test("allows --org, --non-interactive and --workspace", async () => {
    await save("acme");
    const args = ["--org", "acme", "--non-interactive", "--workspace", configPath()];
    expect(await disconnect(args, { workspaceDir: undefined })).toBe(0);
    expect(orgs()).toEqual([]);
  });

  test("stays rejected for Datadog", async () => {
    expect(await runWorkerConnectCommand(["datadog", "--disconnect"], { workspaceDir })).toBe(1);
    expect(text()).toContain(
      "--disconnect is only valid for the GitLab, Jira and Sentry connect targets.",
    );
  });
});
