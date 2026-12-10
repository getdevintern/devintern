import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createErrorMonitorProvider } from "../src/lib/acquirers/error-monitor";
import { runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import type { WorkerConnectCommandDeps } from "../src/lib/init/worker-connect";
import { runWizardSentrySetup } from "../src/lib/init/worker-init-sentry";
import type { PromptRun } from "../src/lib/init/worker-init-run";
import { buildEnvStatus } from "../src/lib/observability/env-status";
import { resolveSentryAuth } from "../src/lib/observability/sentry-auth";
import { sentryCredentialChecks } from "../src/lib/observability/sentry-credential-check";
import {
  findSentryInstallation,
  getSentryAccessToken,
  saveSentryInstallation,
  sentryCredentialPath,
  SentryReauthRequiredError,
  SentryTokenError,
} from "../src/lib/observability/sentry-oauth-store";
import type { SentryInstallation } from "../src/lib/observability/sentry-oauth-store";
import { createRelaySentryRefresh } from "../src/lib/relay/sentry-oauth-token";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";

const RELAY = "https://relay.test";
const INSTALL_URL = "https://sentry.io/sentry-apps/devintern-test/external-install/";
const HOUR = 60 * 60 * 1000;

interface Call {
  url: string;
  method: string;
  body?: Record<string, unknown>;
  authorization?: string;
}

let workspaceDir: string;
let calls: Call[];
let logs: string[];
let stdout: string[];
let relayHasIntegration: boolean;
let refreshResponse: () => Response;
const original = { log: console.log, error: console.error };
const savedToken = process.env.SENTRY_AUTH_TOKEN;
const savedWorkspaceDir = process.env.DEVINTERN_WORKSPACE_DIR;

const tokens = (accessToken: string) => ({
  accessToken,
  refreshToken: `${accessToken}-refresh`,
  expiresAt: new Date(Date.now() + 8 * HOUR).toISOString(),
});

/** The relay and Sentry APIs the integration talks to. */
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const body =
    typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
  calls.push({ url, method: init?.method ?? "GET", body, authorization });
  if (url === `${RELAY}/v1/capabilities`) {
    return relayHasIntegration
      ? Response.json({ sentryIntegration: true, sentryAppSlug: "devintern-test" })
      : new Response("not found", { status: 404 });
  }
  if (url === `${RELAY}/v1/connect`) {
    switch (body?.action) {
      case "issue-token":
        return Response.json({ customerId: "c1", licenseSource: "trial", relayToken: "drt_1" });
      case "sentry-oauth-token":
        return body.claimCode === "GOODCODE"
          ? Response.json({ ...tokens("access-1"), installationId: "inst-1", orgSlug: "acme" })
          : Response.json({ error: "invalid_claim" }, { status: 404 });
      case "sentry-oauth-refresh":
        return refreshResponse();
      default:
        return Response.json({ error: "unsupported action" }, { status: 400 });
    }
  }
  if (url.includes("/organizations/acme/projects/")) {
    return Response.json([{ slug: "web" }, { slug: "api" }]);
  }
  if (url.includes("/issues/")) return Response.json([]);
  return Response.json({});
}) as typeof fetch;

function installation(overrides: Partial<SentryInstallation> = {}): SentryInstallation {
  return {
    installationId: "inst-1",
    orgSlug: "acme",
    accessToken: "stored-access",
    refreshToken: "stored-refresh",
    expiresAt: Date.now() + 8 * HOUR,
    scopes: [],
    ...overrides,
  };
}

function connect(args: string[], deps: WorkerConnectCommandDeps = {}) {
  return runWorkerConnectCommand(["sentry", ...args], {
    workspaceDir,
    relayUrl: RELAY,
    fetchImpl: fakeFetch,
    getAccessToken: async () => "session",
    env: {},
    openUrl: async () => {},
    validateSentry: async () => 2,
    writeStdout: (text) => stdout.push(text),
    writeStderr: () => {},
    ...deps,
  });
}

const jsonDoc = () => JSON.parse(stdout.join("")) as Record<string, any>;
const configText = () => readFileSync(join(workspaceDir, "workspace.toml"), "utf8");
const monitors = () => loadWorkspaceConfig(join(workspaceDir, "workspace.toml")).errorMonitors;
const relayActions = () => calls.flatMap((call) => call.body?.action ?? []);

function answers(script: Array<[RegExp, string]>) {
  const asked: string[] = [];
  const prompt = async (question: string) => {
    asked.push(question);
    const match = script.find(([pattern]) => pattern.test(question));
    if (!match) throw new Error(`unexpected question: ${question}`);
    return match[1];
  };
  return { prompt, asked };
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "devintern-sentry-integration-"));
  writeFileSync(
    join(workspaceDir, "workspace.toml"),
    `[defaults]\ntracker = "linear"\n\n[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"\n`,
  );
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
  delete process.env.SENTRY_AUTH_TOKEN;
  calls = [];
  logs = [];
  stdout = [];
  relayHasIntegration = true;
  refreshResponse = () => Response.json(tokens("access-2"));
  console.log = (...values: unknown[]) => logs.push(values.join(" "));
  console.error = console.log;
});

afterEach(() => {
  Object.assign(console, original);
  if (savedToken === undefined) delete process.env.SENTRY_AUTH_TOKEN;
  else process.env.SENTRY_AUTH_TOKEN = savedToken;
  if (savedWorkspaceDir === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
  else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspaceDir;
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("connect sentry with a relay that has the integration", () => {
  test("installs, exchanges the code, and writes monitors without a token file", async () => {
    const opened: string[] = [];
    const { prompt } = answers([
      [/Code from the page/, "GOODCODE"],
      [/Projects to watch/, "1"],
      [/search filter/, ""],
    ]);

    const code = await connect([], {
      prompt,
      openUrl: async (url) => void opened.push(url),
    });

    expect(code).toBe(0);
    expect(opened).toEqual([INSTALL_URL]);
    expect(monitors()).toMatchObject([
      { id: "sentry-api", organization: "acme", project: "api", repo: "backend" },
    ]);
    expect(monitors()[0]!.envFile).toBeUndefined();
    expect(existsSync(join(workspaceDir, "env", "sentry-api.env"))).toBe(false);
    expect(findSentryInstallation(workspaceDir, "acme")).toMatchObject({
      installationId: "inst-1",
      accessToken: "access-1",
    });
    expect(statSync(sentryCredentialPath(workspaceDir)).mode & 0o777).toBe(0o600);
    expect(configText()).not.toContain("access-1");
    expect(logs.join("\n")).not.toContain("access-1");
  });

  test("--no-wait --json prints a sentry_authorize step and exits 2", async () => {
    const code = await connect(["--no-wait", "--json", "--project", "api"]);

    expect(code).toBe(2);
    expect(jsonDoc()).toMatchObject({
      target: "sentry",
      result: "action_required",
      authorization: { state: "pending", authorizeUrl: INSTALL_URL },
      nextSteps: [
        {
          id: "sentry_authorize",
          url: INSTALL_URL,
          command: expect.stringContaining("connect sentry --claim <code> --project api --json"),
        },
      ],
    });
    expect(relayActions()).toEqual([]);
    expect(monitors()).toEqual([]);
  });

  test("--claim without --project saves the authorization and lists the projects", async () => {
    expect(await connect(["--claim", "GOODCODE", "--json"])).toBe(2);
    expect(jsonDoc()).toMatchObject({ result: "action_required", code: "sentry_project_required" });
    expect(jsonDoc().nextSteps.map((step: { id: string }) => step.id)).toEqual([
      "sentry_project",
      "sentry_project",
    ]);

    // The follow-up reuses the saved installation: no second claim.
    calls = [];
    stdout = [];
    expect(await connect(["--org", "acme", "--project", "api,web", "--json"])).toBe(0);
    expect(jsonDoc()).toMatchObject({
      result: "connected",
      credential: { kind: "oauth" },
      monitors: [
        { project: "api", action: "added", unresolvedIssues: 2 },
        { project: "web", action: "added" },
      ],
    });
    expect(relayActions()).toEqual([]);
  });

  test("reports a refused claim code and writes nothing", async () => {
    expect(await connect(["--claim", "WRONG", "--project", "api", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({ result: "failure", code: "sentry_claim_failed" });
    expect(existsSync(sentryCredentialPath(workspaceDir))).toBe(false);
    expect(monitors()).toEqual([]);
  });

  test("asks for sign-in before showing the install page", async () => {
    const code = await connect(["--no-wait", "--json"], {
      getAccessToken: async () => {
        throw new Error("Not logged in");
      },
    });

    expect(code).toBe(2);
    expect(jsonDoc()).toMatchObject({ code: "not_signed_in", nextSteps: [{ id: "sign-in" }] });
  });

  test("an empty code switches to the auth-token questions", async () => {
    const { prompt, asked } = answers([
      [/Code from the page/, ""],
      [/Sentry URL/, ""],
      [/organization slug/, "acme"],
      [/project slug/, "api"],
      [/search filter/, ""],
      [/auth token/, "sntrys_manual"],
    ]);

    expect(await connect([], { prompt })).toBe(0);
    expect(asked.join("\n")).toContain("Sentry auth token");
    expect(monitors()[0]!.envFile).toBe("env/sentry-api.env");
  });
});

describe("connect sentry with an auth token", () => {
  test("SENTRY_AUTH_TOKEN wins without asking the relay", async () => {
    const code = await connect(["--org", "acme", "--project", "api", "--json"], {
      env: { SENTRY_AUTH_TOKEN: "sntrys_explicit" },
    });

    expect(code).toBe(0);
    expect(jsonDoc()).toMatchObject({ credential: { kind: "api-token" } });
    expect(calls).toEqual([]);
  });

  test("--token keeps the auth-token flow", async () => {
    const code = await connect(["--token", "--org", "acme", "--project", "api", "--json"]);

    expect(code).toBe(1);
    expect(jsonDoc()).toMatchObject({ code: "missing_token" });
    expect(calls).toEqual([]);
  });

  test("a value after --token is refused without echoing it", async () => {
    expect(await connect(["--token", "sntrys_pasted"])).toBe(1);
    expect(logs.join("\n")).toContain("never accepted as flags");
    expect(logs.join("\n")).not.toContain("sntrys_pasted");
  });

  test("rejects integration flags next to token ones", async () => {
    expect(await connect(["--claim", "x", "--token", "--json"])).toBe(1);
    expect(jsonDoc().error).toBe("--claim and --token cannot be combined.");
  });

  test("an older relay falls back to the token flow", async () => {
    relayHasIntegration = false;
    expect(await connect(["--org", "acme", "--project", "api", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({ code: "missing_token" });
  });

  test("an older relay refuses --no-wait", async () => {
    relayHasIntegration = false;
    expect(await connect(["--no-wait", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({ code: "sentry_integration_unavailable" });
  });
});

describe("Sentry credential resolution", () => {
  const monitor = { organization: "acme" };

  test("an explicit token wins over the integration", async () => {
    await saveSentryInstallation(workspaceDir, installation());
    expect(resolveSentryAuth(monitor, { SENTRY_AUTH_TOKEN: "t" }, workspaceDir)).toEqual({
      kind: "api-token",
      token: "t",
    });
    expect(resolveSentryAuth(monitor, {}, workspaceDir)?.kind).toBe("oauth");
  });

  test("the integration token is never used for another org or a self-hosted URL", async () => {
    await saveSentryInstallation(workspaceDir, installation());
    expect(resolveSentryAuth({ organization: "other" }, {}, workspaceDir)).toBeNull();
    expect(
      resolveSentryAuth({ ...monitor, baseUrl: "https://sentry.example.com" }, {}, workspaceDir),
    ).toBeNull();
    expect(
      resolveSentryAuth({ ...monitor, baseUrl: "https://de.sentry.io" }, {}, workspaceDir)?.kind,
    ).toBe("oauth");
  });

  test("the monitor reads Sentry with the stored integration token", async () => {
    await saveSentryInstallation(workspaceDir, installation());
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${configText()}\n[[error_monitors]]\nid = "m"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "api"\n`,
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = fakeFetch;
    try {
      await createErrorMonitorProvider(monitors()[0]!, {}, workspaceDir).fetchIssues();
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls.at(-1)?.authorization).toBe("Bearer stored-access");
  });

  test("doctor and env status report the credential kind and needsReauth", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${configText()}\n[[error_monitors]]\nid = "m"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "api"\n`,
    );
    const check = () =>
      sentryCredentialChecks(
        loadWorkspaceConfig(join(workspaceDir, "workspace.toml")),
        workspaceDir,
      )[0]!;
    const status = () =>
      buildEnvStatus(workspaceDir).credentials.find((row) => row.kind === "error_monitor")!;

    expect(check()).toMatchObject({ status: "fail", nextStep: { id: "sentry_authorize" } });
    expect(status().satisfied).toBe(false);

    await saveSentryInstallation(workspaceDir, installation());
    expect(check().status).toBe("ok");
    expect(check().detail).toContain("integration (OAuth), organization acme");
    expect(status()).toMatchObject({
      satisfied: true,
      credentialKind: "oauth",
      needsReauth: false,
    });

    await saveSentryInstallation(workspaceDir, installation({ needsReauth: true }));
    expect(check().status).toBe("fail");
    expect(check().detail).toContain("needs re-authorization");
    expect(status()).toMatchObject({ satisfied: false, needsReauth: true });
  });
});

describe("Sentry token refresh", () => {
  const refresh = () =>
    createRelaySentryRefresh({ accessToken: "session", relayUrl: RELAY, fetchImpl: fakeFetch });
  const getToken = () =>
    getSentryAccessToken({ workspaceDir, organization: "acme", refreshTokens: refresh() });

  test("keeps a fresh token without calling the relay", async () => {
    await saveSentryInstallation(workspaceDir, installation());
    expect(await getToken()).toBe("stored-access");
    expect(calls).toEqual([]);
  });

  test("refreshes once for concurrent callers and persists the rotated pair", async () => {
    await saveSentryInstallation(workspaceDir, installation({ expiresAt: Date.now() + 60_000 }));
    await saveSentryInstallation(
      workspaceDir,
      installation({ installationId: "inst-2", orgSlug: "other" }),
    );

    expect(await Promise.all([getToken(), getToken()])).toEqual(["access-2", "access-2"]);
    expect(calls.map((call) => call.body)).toEqual([
      { action: "sentry-oauth-refresh", refreshToken: "stored-refresh", installationId: "inst-1" },
    ]);
    expect(findSentryInstallation(workspaceDir, "acme")?.refreshToken).toBe("access-2-refresh");
    expect(findSentryInstallation(workspaceDir, "other")?.accessToken).toBe("stored-access");
  });

  test("invalid_grant marks needsReauth", async () => {
    await saveSentryInstallation(workspaceDir, installation({ expiresAt: Date.now() - 1 }));
    refreshResponse = () => Response.json({ error: "invalid_grant" }, { status: 400 });

    await expect(getToken()).rejects.toBeInstanceOf(SentryReauthRequiredError);
    expect(findSentryInstallation(workspaceDir, "acme")?.needsReauth).toBe(true);
  });

  test("a relay outage keeps a still-valid token and never marks needsReauth", async () => {
    await saveSentryInstallation(workspaceDir, installation({ expiresAt: Date.now() + 60_000 }));
    refreshResponse = () => new Response("bad gateway", { status: 502 });
    expect(await getToken()).toBe("stored-access");

    await saveSentryInstallation(workspaceDir, installation({ expiresAt: Date.now() - 1 }));
    await expect(getToken()).rejects.toBeInstanceOf(SentryTokenError);
    expect(findSentryInstallation(workspaceDir, "acme")?.needsReauth).toBeUndefined();
  });
});

describe("worker init Sentry step", () => {
  const savedRelayUrl = process.env.WORKER_RELAY_URL;

  beforeEach(() => {
    process.env.WORKER_RELAY_URL = RELAY;
  });

  afterEach(() => {
    if (savedRelayUrl === undefined) delete process.env.WORKER_RELAY_URL;
    else process.env.WORKER_RELAY_URL = savedRelayUrl;
  });

  function wizard(prompt: (question: string) => Promise<string>): PromptRun {
    return {
      workspaceDir,
      projectRoot: workspaceDir,
      repoName: "backend",
      prompt,
      promptSecret: prompt,
      log: (message: string) => logs.push(message),
      deps: {
        getUser: async () => ({ id: "u1", email: "dev@example.com" }),
        validateSentry: async () => 0,
        sentryIntegration: {
          fetchImpl: fakeFetch,
          openUrl: async () => {},
          getAccessToken: async () => "session",
        },
      },
    } as unknown as PromptRun;
  }

  test("offers the integration first", async () => {
    const { prompt, asked } = answers([
      [/Enter 1 or 2/, ""],
      [/Code from the page/, "GOODCODE"],
      [/Projects to watch/, "api"],
      [/search filter/, ""],
    ]);

    await runWizardSentrySetup(wizard(prompt));

    expect(asked[0]).toBe("Enter 1 or 2 [1]: ");
    expect(logs.join("\n")).toContain("1. Install the DevIntern integration (recommended");
    expect(monitors()).toMatchObject([{ project: "api", repo: "backend" }]);
  });

  test("goes straight to the token questions on an older relay", async () => {
    relayHasIntegration = false;
    const { prompt, asked } = answers([[/.*/, ""]]);

    await runWizardSentrySetup(wizard(prompt));

    expect(asked[0]).toContain("Sentry URL");
  });
});
