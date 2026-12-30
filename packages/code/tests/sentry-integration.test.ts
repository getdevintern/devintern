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
import { dirname, join } from "path";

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
import { loadRelayState, saveRelayState } from "../src/lib/relay/connect";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";

const RELAY = "https://relay.test";
const INSTALL_BASE = "https://sentry.io/sentry-apps/devintern-test/external-install/";
const HOUR = 60 * 60 * 1000;
const INSTALLATION_ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
/** The one-time code of the install waiting to be claimed. */
const CLAIM = "ABCD-EFGH";
const WORKER_ID = `wkr_${"a1".repeat(16)}`;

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
/** The relay offers the integration to signed-in allowlisted accounts only. */
let integrationNeedsSignIn: boolean;
/** The relay answers the start and claim actions with 403 `sentry_integration_unavailable`. */
let accountNotAllowed: boolean;
let refreshResponse: () => Response;
/** Pending authorizations by `state` or claim code; `ready` once the caller may exchange. */
let pendingInstalls: Map<string, { ready: boolean }>;
let tokenOutage: boolean;
/** The relay could not save the installation owner after Sentry accepted the code. */
let installationNotSaved: boolean;
/** The relay's answer to `register-sentry-app`. */
let registerResponse: () => Response;
/** `registration` on the exchange response; an older relay sends none. */
let exchangeRegistration: unknown;
const original = { log: console.log, error: console.error };
const savedToken = process.env.SENTRY_AUTH_TOKEN;
const savedWorkspaceDir = process.env.DEVINTERN_WORKSPACE_DIR;

const tokens = (accessToken: string) => ({
  accessToken,
  refreshToken: `${accessToken}-refresh`,
  expiresAt: Date.now() + 8 * HOUR,
  installationId: INSTALLATION_ID,
  orgSlug: "acme",
});

const notAllowed = () =>
  Response.json({ error: "not allowed", code: "sentry_integration_unavailable" }, { status: 403 });

const refusal = (status: number, error: string) => Response.json({ error }, { status });

/** The person confirms on the relay's callback page. */
function approveInstall() {
  for (const record of pendingInstalls.values()) record.ready = true;
}

/** `/v1/connect`, answering the way the relay's Sentry handlers do. */
function relayAction(body: Record<string, unknown>): Response {
  const key = String(body.state ?? body.claimCode);
  const record = pendingInstalls.get(key);
  switch (body.action) {
    case "issue-token":
      return Response.json({ customerId: "c1", licenseSource: "trial", relayToken: "drt_1" });
    case "sentry-oauth-start":
      if (accountNotAllowed) return notAllowed();
      pendingInstalls.set(key, { ready: false });
      return Response.json({
        authorizeUrl: `${INSTALL_BASE}?state=${key}`,
        expiresAt: Date.now() + HOUR / 4,
      });
    case "sentry-oauth-poll":
      if (!record) return Response.json({ status: "expired" });
      return Response.json({ status: record.ready ? "authorized" : "pending" });
    case "sentry-oauth-claim":
      if (accountNotAllowed) return notAllowed();
      if (key === "EXPR-2345") return refusal(410, "claim_expired");
      if (key.startsWith("MANY-")) {
        return Response.json(
          { error: "too_many_claim_attempts" },
          { status: 429, headers: key === "MANY-2345" ? { "Retry-After": "720" } : {} },
        );
      }
      if (!record) return refusal(404, "unknown_claim");
      record.ready = true;
      return Response.json({ status: "authorized", installationId: INSTALLATION_ID });
    case "sentry-oauth-token":
      // Unclaimed, unapproved, and consumed authorizations all read as unknown.
      if (!record?.ready) return refusal(404, "unknown_state");
      if (tokenOutage) return refusal(502, "sentry_unavailable");
      if (installationNotSaved) {
        return Response.json(
          {
            error:
              "Sentry authorized the installation, but DevIntern could not save the connection. Uninstall the integration in Sentry, then connect it again.",
            code: "sentry_installation_not_saved",
          },
          { status: 500 },
        );
      }
      pendingInstalls.delete(key);
      return Response.json({ ...tokens("access-1"), registration: exchangeRegistration });
    case "sentry-oauth-refresh":
      return refreshResponse();
    case "register-sentry-app":
      return registerResponse();
    case "disconnect-sentry-app":
      return Response.json({ removed: true });
    default:
      return refusal(400, "unsupported action");
  }
}

/** The relay and Sentry APIs the integration talks to. */
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const body =
    typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
  calls.push({ url, method: init?.method ?? "GET", body, authorization });
  if (url === `${RELAY}/v1/capabilities`) {
    // The relay reports booleans only; the slug is in the start action's URL.
    return relayHasIntegration && (!integrationNeedsSignIn || authorization)
      ? Response.json({ linearOAuth: false, sentryIntegration: true })
      : new Response("not found", { status: 404 });
  }
  if (url === `${RELAY}/v1/connect`) return relayAction(body!);
  if (url === `${RELAY}/v1/worker/register`) {
    return Response.json({ worker: { workerId: WORKER_ID }, cursor: 0, created: true });
  }
  if (url.includes("/organizations/acme/projects/")) {
    return Response.json([{ slug: "web" }, { slug: "api" }]);
  }
  if (url.includes("/issues/")) return Response.json([]);
  return Response.json({});
}) as typeof fetch;

function installation(overrides: Partial<SentryInstallation> = {}): SentryInstallation {
  return {
    installationId: INSTALLATION_ID,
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
  integrationNeedsSignIn = false;
  accountNotAllowed = false;
  pendingInstalls = new Map([[CLAIM, { ready: false }]]);
  tokenOutage = false;
  installationNotSaved = false;
  exchangeRegistration = undefined;
  registerResponse = () =>
    Response.json({
      installationId: INSTALLATION_ID,
      orgSlug: "acme",
      registrations: [{ kind: "source", key: "sentry", createdAt: 1, lastEventAt: null }],
    });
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
  const CLAIM_QUESTION = /Claim code if Sentry showed you one/;
  const selection: Array<[RegExp, string]> = [
    [/Projects to watch/, "1"],
    [/search filter/, ""],
  ];

  test("installs from the terminal and writes monitors without a token file", async () => {
    const opened: string[] = [];
    const { prompt } = answers([[CLAIM_QUESTION, ""], ...selection]);

    const code = await connect([], {
      prompt,
      openUrl: async (url) => {
        opened.push(url);
        approveInstall();
      },
    });

    expect(code).toBe(0);
    expect(opened).toEqual([expect.stringContaining(`${INSTALL_BASE}?state=`)]);
    expect(relayActions()).toEqual([
      "issue-token",
      "sentry-oauth-start",
      "sentry-oauth-poll",
      "sentry-oauth-token",
      "register-sentry-app",
    ]);
    expect(monitors()).toMatchObject([
      { id: "sentry-api", organization: "acme", project: "api", repo: "backend" },
    ]);
    expect(monitors()[0]!.envFile).toBeUndefined();
    expect(existsSync(join(workspaceDir, "env", "sentry-api.env"))).toBe(false);
    expect(findSentryInstallation(workspaceDir, "acme")).toMatchObject({
      installationId: INSTALLATION_ID,
      accessToken: "access-1",
    });
    expect(statSync(sentryCredentialPath(workspaceDir)).mode & 0o777).toBe(0o600);
    expect(configText()).not.toContain("access-1");
    expect(logs.join("\n")).not.toContain("access-1");
  });

  test("claims an install started in Sentry before exchanging it", async () => {
    const { prompt } = answers([[CLAIM_QUESTION, CLAIM], ...selection]);

    expect(await connect([], { prompt })).toBe(0);
    expect(relayActions()).toEqual([
      "issue-token",
      "sentry-oauth-claim",
      "sentry-oauth-token",
      "register-sentry-app",
    ]);
    expect(findSentryInstallation(workspaceDir, "acme")?.accessToken).toBe("access-1");
  });

  test("--no-wait --json records the authorization and --status finishes it", async () => {
    expect(await connect(["--no-wait", "--json", "--project", "api"])).toBe(2);
    const first = jsonDoc();
    expect(first).toMatchObject({
      target: "sentry",
      result: "action_required",
      authorization: { state: "pending", expiresAt: expect.any(String) },
      nextSteps: [
        {
          id: "sentry_authorize",
          url: first.authorization.authorizeUrl,
          command: expect.stringContaining("connect sentry --status --project api --json"),
        },
      ],
    });
    expect(first.authorization.authorizeUrl).toStartWith(`${INSTALL_BASE}?state=`);

    stdout = [];
    expect(await connect(["--status", "--json", "--project", "api"])).toBe(0);
    expect(jsonDoc()).toMatchObject({ result: "pending" });

    approveInstall();
    stdout = [];
    expect(await connect(["--status", "--json", "--project", "api"])).toBe(0);
    expect(jsonDoc()).toMatchObject({ result: "connected", credential: { kind: "oauth" } });
  });

  test("a Sentry outage during the exchange keeps the approval for --status", async () => {
    await connect(["--no-wait", "--json"]);
    approveInstall();
    tokenOutage = true;
    stdout = [];
    expect(await connect(["--status", "--json", "--project", "api"])).toBe(1);
    expect(jsonDoc().error).toContain("--status");

    tokenOutage = false;
    stdout = [];
    expect(await connect(["--status", "--json", "--project", "api"])).toBe(0);
  });

  test("an installation the relay could not save shows how to recover", async () => {
    await connect(["--no-wait", "--json"]);
    approveInstall();
    installationNotSaved = true;
    stdout = [];

    expect(await connect(["--status", "--json", "--project", "api"])).toBe(1);
    expect(jsonDoc().error).toBe(
      "Sentry authorized the installation, but DevIntern could not save the connection. " +
        "Uninstall the integration in Sentry, then run `devintern worker connect sentry` again.",
    );

    // The authorization is spent, so there is nothing left for --status to finish.
    stdout = [];
    expect(await connect(["--status", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({ code: "no_pending_authorization" });
  });

  test("--status with nothing waiting says so", async () => {
    expect(await connect(["--status", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({ code: "no_pending_authorization" });
  });

  test("--claim without --project saves the authorization and lists the projects", async () => {
    expect(await connect(["--claim", CLAIM, "--json"])).toBe(2);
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
    expect(relayActions()).toEqual(["register-sentry-app"]);
  });

  const addWebRepo = () =>
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${configText()}\n[[repos]]\nname = "web"\nremote = "git@github.com:acme/web.git"\n`,
    );

  test("--status can be rerun with --repo after the approval was exchanged", async () => {
    addWebRepo();
    await connect(["--no-wait", "--json"], { cwd: workspaceDir });
    approveInstall();
    stdout = [];
    expect(await connect(["--status", "--project", "api", "--json"], { cwd: workspaceDir })).toBe(
      1,
    );
    expect(jsonDoc()).toMatchObject({ code: "repo_required" });
    expect(jsonDoc().error).toContain("--org acme and without --status");

    calls = [];
    stdout = [];
    expect(await connect(["--status", "--project", "api", "--repo", "web", "--json"])).toBe(0);
    expect(monitors()).toMatchObject([{ project: "api", repo: "web" }]);
    expect(relayActions()).toEqual(["register-sentry-app"]);
  });

  test("without a known repository, each project step names one and runs as written", async () => {
    addWebRepo();
    expect(await connect(["--claim", CLAIM, "--json"], { cwd: workspaceDir })).toBe(2);
    const commands: string[] = jsonDoc().nextSteps.map((step: { command: string }) => step.command);
    expect(
      commands.map((command) => command.match(/--project (\S+) --repo (\S+)/)?.slice(1)),
    ).toEqual([
      ["api", "backend"],
      ["api", "web"],
      ["web", "backend"],
      ["web", "web"],
    ]);

    stdout = [];
    const args = commands[1]!.replace("devintern worker connect sentry ", "").split(" ");
    expect(await connect(args, { cwd: workspaceDir })).toBe(0);
    expect(monitors()).toMatchObject([{ project: "api", repo: "web" }]);
  });

  test("follow-up commands keep the repository inferred from the checkout", async () => {
    addWebRepo();
    const checkout = join(workspaceDir, "checkout");
    Bun.spawnSync(["git", "init", "-q", checkout]);
    Bun.spawnSync([
      "git",
      "-C",
      checkout,
      "remote",
      "add",
      "origin",
      "git@github.com:acme/web.git",
    ]);

    expect(await connect(["--claim", CLAIM, "--json"], { cwd: checkout })).toBe(2);
    expect(jsonDoc().nextSteps[0].command).toContain("--repo web");
  });

  // The steps `--disconnect` prints for a credentials file it cannot use.
  test("--no-wait and --status replace a corrupt credentials file, so --disconnect works", async () => {
    const env = { SENTRY_AUTH_TOKEN: "shell-token" };
    const path = sentryCredentialPath(workspaceDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ corrupt");
    expect(await connect(["--disconnect", "--org", "acme"], { env })).toBe(1);

    expect(await connect(["--no-wait", "--org", "acme"], { env })).toBe(2);
    approveInstall();
    // No project is chosen, but the authorization is saved.
    expect(await connect(["--status", "--org", "acme"], { env })).toBe(2);
    expect(findSentryInstallation(workspaceDir, "acme")?.accessToken).toBe("access-1");

    expect(await connect(["--disconnect", "--org", "acme"], { env })).toBe(0);
    expect(calls.at(-1)?.body).toEqual({
      action: "disconnect-sentry-app",
      installationId: INSTALLATION_ID,
    });
    expect(existsSync(path)).toBe(false);
  });

  test("a broken organization is installed again rather than replaced by a healthy one", async () => {
    await saveSentryInstallation(workspaceDir, installation({ needsReauth: true }));
    await saveSentryInstallation(
      workspaceDir,
      installation({ installationId: "inst-2", orgSlug: "other" }),
    );

    expect(await connect(["--project", "api", "--json"])).toBe(2);
    expect(relayActions()).toContain("sentry-oauth-start");
    expect(monitors()).toEqual([]);
  });

  test("--takeover registers the worker and is sent with the exchange", async () => {
    expect(await connect(["--claim", CLAIM, "--takeover", "--project", "api", "--json"])).toBe(0);
    expect(calls.find((call) => call.body?.action === "sentry-oauth-token")?.body).toEqual({
      action: "sentry-oauth-token",
      claimCode: CLAIM,
      workerId: WORKER_ID,
      takeover: true,
    });
  });

  describe("registering the installation with the relay", () => {
    const registerBody = () =>
      calls.find((call) => call.body?.action === "register-sentry-app")?.body;

    test("sends the installation, org and worker, and records the source", async () => {
      expect(await connect(["--claim", CLAIM, "--project", "api", "--json"])).toBe(0);
      expect(registerBody()).toEqual({
        action: "register-sentry-app",
        installationId: INSTALLATION_ID,
        orgSlug: "acme",
        workerId: WORKER_ID,
      });
      const state = JSON.parse(
        readFileSync(join(workspaceDir, "state", "code", "relay.json"), "utf8"),
      );
      expect(state.sources).toEqual([{ source: "sentry" }]);
      expect(state.registrations).toMatchObject([{ kind: "source", key: "sentry" }]);
      expect(jsonDoc().warnings).toBeUndefined();
    });

    test("refreshes worker.owned from the registrations the relay returns", async () => {
      const otherId = `wkr_${"b".repeat(32)}`;
      saveRelayState(
        {
          relayUrl: RELAY,
          customerId: "c1",
          connectedAt: new Date(0).toISOString(),
          registrations: [],
          relayToken: "drt_existing",
          worker: {
            workerId: WORKER_ID,
            label: "host-a:ws-00000000",
            registeredAt: new Date(0).toISOString(),
            startCursor: 0,
            owned: [{ kind: "source", key: "jira" }],
          },
        },
        workspaceDir,
      );
      registerResponse = () =>
        Response.json({
          installationId: INSTALLATION_ID,
          orgSlug: "acme",
          registrations: [
            {
              kind: "source",
              key: "sentry",
              createdAt: 1,
              lastEventAt: null,
              ownerWorkerId: WORKER_ID,
            },
            {
              kind: "source",
              key: "jira",
              createdAt: 1,
              lastEventAt: null,
              ownerWorkerId: otherId,
            },
          ],
        });

      expect(await connect(["--claim", CLAIM, "--project", "api", "--json"])).toBe(0);
      expect(loadRelayState(workspaceDir)?.worker?.owned).toEqual([
        { kind: "source", key: "sentry" },
      ]);
    });

    test("an exchange that registered the installation needs no register call", async () => {
      exchangeRegistration = {
        status: "registered",
        registrations: [{ kind: "source", key: "sentry", createdAt: 1, lastEventAt: null }],
      };
      const { prompt } = answers([
        [CLAIM_QUESTION, CLAIM],
        [/Projects to watch/, "1"],
        [/search filter/, ""],
      ]);
      expect(await connect([], { prompt })).toBe(0);
      expect(relayActions()).toEqual(["issue-token", "sentry-oauth-claim", "sentry-oauth-token"]);
      expect(logs.join("\n")).toContain("✅ Sentry events are registered with the relay");
      const state = JSON.parse(
        readFileSync(join(workspaceDir, "state", "code", "relay.json"), "utf8"),
      );
      expect(state.sources).toEqual([{ source: "sentry" }]);
      expect(state.registrations).toMatchObject([{ kind: "source", key: "sentry" }]);
      expect(readFileSync(sentryCredentialPath(workspaceDir), "utf8")).not.toContain(
        "registration",
      );

      // A later run with the saved installation still registers, to repair it.
      calls = [];
      stdout = [];
      expect(await connect(["--project", "api", "--json"])).toBe(0);
      expect(relayActions()).toEqual(["register-sentry-app"]);
    });

    test("--status skips the register call when its exchange registered", async () => {
      exchangeRegistration = { status: "registered", registrations: [] };
      expect(await connect(["--no-wait", "--json"])).toBe(2);
      approveInstall();
      stdout = [];
      expect(await connect(["--status", "--project", "api", "--json"])).toBe(0);
      expect(relayActions()).toContain("sentry-oauth-token");
      expect(relayActions()).not.toContain("register-sentry-app");
      expect(jsonDoc().warnings).toBeUndefined();
    });

    test.each([
      ["an older relay (no registration field)", undefined],
      ["a failed registration", { status: "failed", error: "boom" }],
      ["a malformed registration", { status: "registered" }],
    ])("registers separately after %s", async (_name, registration) => {
      exchangeRegistration = registration;
      expect(await connect(["--claim", CLAIM, "--project", "api", "--json"])).toBe(0);
      expect(relayActions()).toContain("register-sentry-app");
    });

    test("sends --takeover with the registration", async () => {
      expect(await connect(["--claim", CLAIM, "--takeover", "--project", "api", "--json"])).toBe(0);
      expect(registerBody()).toMatchObject({ takeover: true });
    });

    test("registers a saved installation again, repairing one connected earlier", async () => {
      await saveSentryInstallation(workspaceDir, installation());
      expect(await connect(["--project", "api", "--json"])).toBe(0);
      expect(relayActions()).toEqual(["issue-token", "register-sentry-app"]);
      expect(registerBody()).toMatchObject({ installationId: INSTALLATION_ID, orgSlug: "acme" });
      // Running it again registers again (idempotent on the relay).
      calls = [];
      stdout = [];
      expect(await connect(["--project", "api", "--json"])).toBe(0);
      expect(relayActions()).toEqual(["register-sentry-app"]);
    });

    test("--status that finished earlier registers too", async () => {
      expect(await connect(["--no-wait", "--json"])).toBe(2);
      approveInstall();
      stdout = [];
      expect(await connect(["--status", "--project", "api", "--json"])).toBe(0);
      expect(relayActions()).toContain("register-sentry-app");
    });

    test("a project-less run still registers", async () => {
      expect(await connect(["--claim", CLAIM, "--json"])).toBe(2);
      expect(relayActions()).toContain("register-sentry-app");
    });

    test("403 not verified explains the account mismatch and keeps the credential", async () => {
      registerResponse = () => refusal(403, "sentry_installation_not_verified");
      expect(await connect(["--claim", CLAIM, "--project", "api", "--json"])).toBe(0);
      expect(jsonDoc().warnings.join("\n")).toContain("did not install this Sentry integration");
      expect(jsonDoc().warnings.join("\n")).toContain("instant events are off");
      expect(findSentryInstallation(workspaceDir, "acme")).toBeDefined();
      expect(monitors()).toHaveLength(1);
    });

    test("409 owned by another account suggests --takeover", async () => {
      registerResponse = () =>
        Response.json(
          { error: "Owned elsewhere.", code: "sentry_installation_owned_by_other_account" },
          { status: 409 },
        );
      expect(await connect(["--claim", CLAIM, "--project", "api", "--json"])).toBe(0);
      expect(jsonDoc().warnings.join("\n")).toContain("--takeover");
      expect(findSentryInstallation(workspaceDir, "acme")).toBeDefined();
    });

    test("another failure keeps the credential, warns and still exits 0", async () => {
      registerResponse = () => refusal(500, "boom");
      expect(await connect(["--claim", CLAIM, "--project", "api", "--json"])).toBe(0);
      expect(jsonDoc().warnings.join("\n")).toContain("boom");
      expect(jsonDoc().warnings.join("\n")).toContain(
        "run `devintern worker connect sentry` again",
      );
      expect(findSentryInstallation(workspaceDir, "acme")?.accessToken).toBe("access-1");
      expect(monitors()).toHaveLength(1);
    });

    test("a repair without a sign-in warns and keeps polling working", async () => {
      await saveSentryInstallation(workspaceDir, installation());
      const code = await connect(["--project", "api", "--json"], {
        getAccessToken: async () => {
          throw new Error("Not logged in");
        },
      });
      expect(code).toBe(0);
      expect(jsonDoc().warnings.join("\n")).toContain("Not logged in");
      expect(monitors()).toHaveLength(1);
    });
  });

  test.each([
    ["WRNG-2345", "No Sentry install matches that claim code"],
    ["EXPR-2345", "That claim code expired"],
    ["MANY-2345", "Too many wrong claim codes. Try again in 12 minutes."],
    ["MANY-6789", "Too many wrong claim codes. Wait a while, then try again."],
  ])("reports the refused claim code %s and writes nothing", async (claim, message) => {
    expect(await connect(["--claim", claim, "--project", "api", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({ result: "failure", code: "sentry_claim_failed" });
    expect(jsonDoc().error).toContain(message);
    expect(relayActions()).not.toContain("sentry-oauth-token");
    expect(existsSync(sentryCredentialPath(workspaceDir))).toBe(false);
    expect(monitors()).toEqual([]);
  });

  test("asks for sign-in before starting an authorization", async () => {
    const code = await connect(["--no-wait", "--json"], {
      getAccessToken: async () => {
        throw new Error("Not logged in");
      },
    });

    expect(code).toBe(2);
    expect(jsonDoc()).toMatchObject({ code: "not_signed_in", nextSteps: [{ id: "sign-in" }] });
  });

  test("sends the sign-in token on the capability probe", async () => {
    integrationNeedsSignIn = true;
    expect(await connect(["--no-wait", "--json"])).toBe(2);
    const probe = calls.find((call) => call.url === `${RELAY}/v1/capabilities`);
    expect(probe?.authorization).toBe("Bearer session");
    expect(jsonDoc()).toMatchObject({ result: "action_required" });
  });

  test("probes anonymously when nobody is signed in", async () => {
    integrationNeedsSignIn = true;
    const code = await connect(["--no-wait", "--json"], {
      getAccessToken: async () => {
        throw new Error("Not logged in");
      },
    });
    const probe = calls.find((call) => call.url === `${RELAY}/v1/capabilities`);
    expect(probe?.authorization).toBeUndefined();
    // The anonymous answer is "no", so --no-wait cannot use the integration.
    expect(code).toBe(1);
    expect(jsonDoc()).toMatchObject({ code: "sentry_integration_unavailable" });
  });

  test("a 403 on start falls back to the token flow with a hint", async () => {
    accountNotAllowed = true;
    const { prompt, asked } = answers([
      [/Claim code/, ""],
      [/Sentry URL/, ""],
      [/organization slug/, "acme"],
      [/project slug/, "api"],
      [/search filter/, ""],
      [/Sentry auth token/, "sntrys_manual"],
    ]);

    expect(await connect([], { prompt })).toBe(0);
    expect(logs.join("\n")).toContain("connect sentry --token");
    expect(asked.join("\n")).toContain("Sentry auth token");
    expect(monitors()[0]!.envFile).toBe("env/sentry-api.env");
  });

  test("a 403 with --no-wait fails and names --token", async () => {
    accountNotAllowed = true;
    expect(await connect(["--no-wait", "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({
      code: "sentry_integration_unavailable",
      error: expect.stringContaining("connect sentry --token"),
    });
  });

  test("a 403 on --claim fails and names --token", async () => {
    accountNotAllowed = true;
    expect(await connect(["--claim", CLAIM, "--json"])).toBe(1);
    expect(jsonDoc()).toMatchObject({
      code: "sentry_integration_unavailable",
      error: expect.stringContaining("connect sentry --token"),
    });
  });

  test("answering token switches to the auth-token questions", async () => {
    const { prompt, asked } = answers([
      [CLAIM_QUESTION, "token"],
      [/Sentry URL/, ""],
      [/organization slug/, "acme"],
      [/project slug/, "api"],
      [/search filter/, ""],
      [/Sentry auth token/, "sntrys_manual"],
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

  const integrationMonitor = `\n[[error_monitors]]\nid = "sentry-api"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "api"\n`;

  test("--token stores the token for a monitor that used the integration", async () => {
    // A second monitor with its own env_file must be left alone.
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${configText()}\n[[error_monitors]]\nid = "first"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "web"\nenv_file = "env/first.env"\n${integrationMonitor}\n[error_monitors.env]\nOTHER = "1"\n`,
    );
    const { prompt } = answers([
      [/Sentry URL/, ""],
      [/organization slug/, "acme"],
      [/project slug/, "api"],
      [/search filter/, ""],
      [/Sentry auth token/, "sntrys_new"],
    ]);

    expect(await connect(["--token"], { prompt })).toBe(0);
    expect(monitors().map((entry) => entry.envFile)).toEqual([
      "env/first.env",
      "env/sentry-api.env",
    ]);
    const envPath = join(workspaceDir, "env", "sentry-api.env");
    expect(readFileSync(envPath, "utf8")).toBe("SENTRY_AUTH_TOKEN=sntrys_new\n");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).toContain("Stored its token in");
  });

  test("--yes stores the token for a monitor that used the integration", async () => {
    writeFileSync(join(workspaceDir, "workspace.toml"), `${configText()}${integrationMonitor}`);

    const code = await connect(["--org", "acme", "--project", "api", "--yes", "--json"], {
      env: { SENTRY_AUTH_TOKEN: "sntrys_new" },
    });

    expect(code).toBe(0);
    expect(jsonDoc()).toMatchObject({
      monitors: [{ action: "updated", envFile: "env/sentry-api.env" }],
    });
    expect(monitors()[0]!.envFile).toBe("env/sentry-api.env");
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
    expect(check().nextStep?.command).toContain(
      "worker connect sentry --no-wait --json --org acme",
    );
    expect(check().hint).toContain("`devintern worker connect sentry --org acme");
    expect(status()).toMatchObject({ satisfied: false, needsReauth: true });
  });
});

describe("the doctor's Sentry next step, run without a terminal", () => {
  const addMonitor = (extra = "") =>
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${configText()}\n[[error_monitors]]\nid = "m"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "api"\n${extra}`,
    );
  const check = () =>
    sentryCredentialChecks(
      loadWorkspaceConfig(join(workspaceDir, "workspace.toml")),
      workspaceDir,
    )[0]!;
  /** Run an emitted command as written, with no prompt and stdin not a terminal. */
  async function run(command: string, deps: WorkerConnectCommandDeps = {}) {
    const argv = [...command.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]!);
    expect(argv.slice(0, 4)).toEqual(["devintern", "worker", "connect", "sentry"]);
    const wasTty = process.stdin.isTTY;
    process.stdin.isTTY = false;
    stdout = [];
    try {
      return await connect(argv.slice(4), deps);
    } finally {
      process.stdin.isTTY = wasTty;
    }
  }

  test.each([
    ["no credential", undefined],
    ["a revoked installation", { needsReauth: true }],
  ])("prints an install URL and finishes for %s", async (_name, stored) => {
    addMonitor();
    if (stored) await saveSentryInstallation(workspaceDir, installation(stored));

    expect(await run(check().nextStep!.command)).toBe(2);
    expect(jsonDoc().authorization.authorizeUrl).toStartWith(`${INSTALL_BASE}?state=`);

    approveInstall();
    expect(await run(jsonDoc().nextSteps[0].command)).toBe(0);
    expect(jsonDoc()).toMatchObject({ result: "connected", monitors: [{ id: "m" }] });
    expect(monitors()).toHaveLength(1);
    expect(check().status).toBe("ok");
  });

  test("keeps a regional sentry.io URL, so no second monitor is written", async () => {
    addMonitor(`base_url = "https://de.sentry.io"\n`);

    expect(await run(check().nextStep!.command)).toBe(2);
    approveInstall();
    expect(await run(jsonDoc().nextSteps[0].command)).toBe(0);
    expect(monitors()).toHaveLength(1);
  });

  test("stores an auth token for a self-hosted monitor", async () => {
    addMonitor(`base_url = "https://sentry.example.com"\n`);

    expect(await run(check().nextStep!.command, { env: { SENTRY_AUTH_TOKEN: "sntrys_x" } })).toBe(
      0,
    );
    expect(jsonDoc()).toMatchObject({ result: "connected", credential: { kind: "api-token" } });
    expect(monitors()).toHaveLength(1);
    expect(check().status).toBe("ok");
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
      {
        action: "sentry-oauth-refresh",
        refreshToken: "stored-refresh",
        installationId: INSTALLATION_ID,
      },
    ]);
    expect(findSentryInstallation(workspaceDir, "acme")?.refreshToken).toBe("access-2-refresh");
    expect(findSentryInstallation(workspaceDir, "other")?.accessToken).toBe("stored-access");
  });

  test("reauth_required marks needsReauth and stops asking the relay", async () => {
    await saveSentryInstallation(workspaceDir, installation({ expiresAt: Date.now() - 1 }));
    refreshResponse = () => refusal(409, "reauth_required");

    await expect(getToken()).rejects.toBeInstanceOf(SentryReauthRequiredError);
    expect(findSentryInstallation(workspaceDir, "acme")?.needsReauth).toBe(true);

    await expect(getToken()).rejects.toBeInstanceOf(SentryReauthRequiredError);
    expect(relayActions()).toEqual(["sentry-oauth-refresh"]);
  });

  test("a dead authorization recovers on its own once the relay can replace it", async () => {
    await saveSentryInstallation(workspaceDir, installation({ needsReauth: true }));
    const start = Date.now();
    const tokenAt = (now: number) =>
      getSentryAccessToken({
        workspaceDir,
        organization: "acme",
        refreshTokens: refresh(),
        now: () => now,
      });

    refreshResponse = () => refusal(409, "reauth_required");
    await expect(tokenAt(start)).rejects.toBeInstanceOf(SentryReauthRequiredError);
    await expect(tokenAt(start + 14 * 60_000)).rejects.toBeInstanceOf(SentryReauthRequiredError);
    expect(relayActions()).toEqual(["sentry-oauth-refresh"]);

    refreshResponse = () =>
      Response.json({
        accessToken: "recovered-access",
        refreshToken: "recovered-refresh",
        expiresAt: start + 8 * 3_600_000,
      });
    expect(await tokenAt(start + 15 * 60_000)).toBe("recovered-access");
    const saved = findSentryInstallation(workspaceDir, "acme");
    expect(saved).toMatchObject({ refreshToken: "recovered-refresh" });
    expect(saved?.needsReauth).toBeUndefined();
    expect(saved?.recoveryCheckedAt).toBeUndefined();
  });

  test("installation_not_registered marks needsReauth and doctor says to connect again", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${configText()}\n[[error_monitors]]\nid = "m"\nprovider = "sentry"\nrepo = "backend"\norganization = "acme"\nproject = "api"\n`,
    );
    await saveSentryInstallation(workspaceDir, installation({ expiresAt: Date.now() - 1 }));
    refreshResponse = () => refusal(403, "installation_not_registered");
    const message = "no longer registered to your DevIntern account";

    await expect(getToken()).rejects.toThrow(message);
    expect(findSentryInstallation(workspaceDir, "acme")?.needsReauth).toBe(true);

    // Later polls keep the reason without asking the relay again.
    await expect(getToken()).rejects.toThrow(message);
    await expect(getToken()).rejects.toBeInstanceOf(SentryReauthRequiredError);
    expect(relayActions()).toEqual(["sentry-oauth-refresh"]);

    const [check] = sentryCredentialChecks(
      loadWorkspaceConfig(join(workspaceDir, "workspace.toml")),
      workspaceDir,
    );
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain(message);
    expect(check?.detail).toContain("`devintern worker connect sentry` again");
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
      [/Claim code if Sentry showed you one/, CLAIM],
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

  test("sends the sign-in token on the probe, so a gated relay offers the integration", async () => {
    integrationNeedsSignIn = true;
    const { prompt, asked } = answers([
      [/Enter 1 or 2/, ""],
      [/Claim code if Sentry showed you one/, CLAIM],
      [/Projects to watch/, "api"],
      [/search filter/, ""],
    ]);

    await runWizardSentrySetup(wizard(prompt));

    const probe = calls.find((call) => call.url === `${RELAY}/v1/capabilities`);
    expect(probe?.authorization).toBe("Bearer session");
    expect(asked[0]).toBe("Enter 1 or 2 [1]: ");
    expect(monitors()).toMatchObject([{ project: "api", repo: "backend" }]);
  });

  test("goes to the token questions when the gated relay is probed without a sign-in", async () => {
    integrationNeedsSignIn = true;
    const { prompt, asked } = answers([[/.*/, ""]]);
    const run = wizard(prompt);
    run.deps.sentryIntegration = {
      ...run.deps.sentryIntegration,
      getAccessToken: async () => {
        throw new Error("not signed in");
      },
    };

    await runWizardSentrySetup(run);

    expect(calls.find((call) => call.url === `${RELAY}/v1/capabilities`)?.authorization).toBe(
      undefined,
    );
    expect(asked[0]).toContain("Sentry URL");
  });

  test("falls back to the token questions when the relay refuses this account", async () => {
    accountNotAllowed = true;
    const { prompt, asked } = answers([
      [/Enter 1 or 2/, ""],
      [/Claim code if Sentry showed you one/, ""],
      [/.*/, ""],
    ]);

    await runWizardSentrySetup(wizard(prompt));

    expect(logs.join("\n")).toContain("devintern worker connect sentry --token");
    expect(asked.some((question) => question.includes("Sentry URL"))).toBe(true);
  });
});
