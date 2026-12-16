/**
 * `devintern worker connect trello|asana|azure-devops`, `linear --api-key`, and
 * `jira --api-token`, fully offline.
 *
 * The built CLI runs against a temp workspace from `worker scaffold` with a
 * stored sign-in session. The relay (`FakeRelay`), Supabase auth, and each
 * tracker are loopback fakes; every other HTTP(S) request goes to a proxy that
 * records and refuses it.
 */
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
import { join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { FAKE_RELAY_WORKER_ID, FakeRelay } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { command } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { relayStatePath } from "../../helpers/relay-state";
import { FakeAsanaTracker } from "../../providers/fake-asana";
import { FakeAzureDevOpsTracker } from "../../providers/fake-azure-devops";
import { FakeLinearTracker } from "../../providers/fake-linear";
import type { FakeLinearWebhookFailure } from "../../providers/fake-linear-webhooks";
import { linearAuthenticationError } from "../../providers/fake-auth";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const cliTest = test.skipIf(!existsSync(cliPath));

const SUPABASE_PRELOAD = resolve(import.meta.dir, "../../helpers/supabase-redirect-preload.cjs");
const AZURE_PRELOAD = resolve(import.meta.dir, "../../helpers/azure-devops-redirect-preload.cjs");

/** One tracker's fake, configuration, and expectations. */
interface Tracker {
  env: Record<string, string>;
  /** Credential values that must never be printed or written. */
  secrets: string[];
  unexpectedRequests: string[];
  /** Number of requests the tracker fake received that concern webhooks. */
  requestCount(): number;
  /** Assert the webhook(s) target `ingestUrl`; returns the expected success line. */
  expectCreated(relay: FakeRelay, ingestUrl: string): string;
  /** Make webhook creation fail at the tracker. */
  fail(): void;
  /** Assert what the failed attempt left at the tracker; returns the error line. */
  expectFailed(ingestUrl: string): string;
  stop(): void;
}

interface TrackerCase {
  target: "trello" | "asana" | "azure-devops";
  label: string;
  /** Required variables, all removed for the missing-configuration test. */
  required: string[];
  missingMessage: string;
  create(): Tracker;
}

function trello(): Tracker & { fake: FakeTrelloTracker } {
  const apiKey = `e2e-trello-key-${crypto.randomUUID()}`;
  const apiToken = `e2e-trello-token/${crypto.randomUUID()}+=`;
  const fake = new FakeTrelloTracker({ apiKey, apiToken });
  const boardId = "e2eb0a4d0000000000000001";
  const shortId = fake.projectKey();
  return {
    fake,
    // The short URL id, so connect has to resolve the 24-character id.
    env: { ...fake.environment(), TRELLO_DEFAULT_BOARD_ID: shortId },
    secrets: [apiKey, apiToken],
    unexpectedRequests: fake.unexpectedRequests,
    requestCount: () => fake.requests.length,
    expectCreated(relay, ingestUrl) {
      expect(fake.requests).toEqual([
        { method: "GET", path: `/boards/${shortId}`, credentialsMatched: true },
        { method: "POST", path: "/webhooks", credentialsMatched: true },
      ]);
      const [webhook] = fake.webhooks.requests;
      expect(fake.webhooks.requests).toEqual([
        { callbackURL: ingestUrl, idModel: boardId, status: 200, id: webhook!.id! },
      ]);
      expect(relay.ingestRequests).toEqual([
        { method: "HEAD", url: ingestUrl, handshake: false, status: 200 },
      ]);
      return `✅ Trello webhook registered (${webhook!.id}); card events on board ${shortId} now relay instantly.`;
    },
    fail: () => fake.webhooks.reject(401, "invalid token"),
    expectFailed(ingestUrl) {
      expect(fake.webhooks.requests).toEqual([
        { callbackURL: ingestUrl, idModel: boardId, status: 401 },
      ]);
      return "❌ Trello connect failed: Trello API error (401): invalid token";
    },
    stop: () => fake.stop(),
  };
}

function asana(): Tracker & { fake: FakeAsanaTracker } {
  const apiToken = `e2e-asana-token/${crypto.randomUUID()}+=`;
  const fake = new FakeAsanaTracker({ apiToken });
  const project = fake.projectKey();
  const request = `POST /api/1.0/webhooks`;
  return {
    fake,
    env: fake.environment(),
    secrets: [apiToken],
    unexpectedRequests: fake.unexpectedRequests,
    requestCount: () => fake.requests.length,
    expectCreated(relay, ingestUrl) {
      expect(fake.requests).toEqual([request]);
      const [webhook] = fake.webhooks.requests;
      expect(fake.webhooks.requests).toEqual([
        { resource: project, target: ingestUrl, status: 201, gid: webhook!.gid! },
      ]);
      expect(relay.ingestRequests).toEqual([
        { method: "POST", url: ingestUrl, handshake: true, status: 200 },
      ]);
      return (
        `✅ Asana webhook registered (${webhook!.gid}); task events on project ${project} now relay instantly.\n` +
        `   Undo via the Asana API: DELETE /webhooks/${webhook!.gid}`
      );
    },
    fail: () => fake.webhooks.reject(403, "Forbidden"),
    expectFailed(ingestUrl) {
      expect(fake.webhooks.requests).toEqual([
        { resource: project, target: ingestUrl, status: 403 },
      ]);
      return '❌ Asana connect failed: Asana API error (403): {"errors":[{"message":"Forbidden"}]}';
    },
    stop: () => fake.stop(),
  };
}

function azureDevOps(): Tracker {
  const pat = `e2e-azure-pat/${crypto.randomUUID()}+=`;
  const fake = new FakeAzureDevOpsTracker({ pat });
  const subscription = (eventType: string, url: string) => ({
    publisherId: "tfs",
    eventType,
    resourceVersion: "1.0",
    consumerId: "webHooks",
    consumerActionId: "httpRequest",
    publisherInputs: { projectId: "fake-project-id" },
    consumerInputs: { url },
  });
  const expected = (url: string, secondStatus: number) => [
    {
      apiVersion: "7.0",
      body: subscription("workitem.created", url),
      status: 200,
      id: "sub-e2e-1",
    },
    {
      apiVersion: "7.0",
      body: subscription("workitem.updated", url),
      status: secondStatus,
      ...(secondStatus === 200 ? { id: "sub-e2e-2" } : {}),
    },
  ];
  return {
    env: { ...fake.environment(), E2E_AZURE_DEVOPS_ORIGIN: new URL(fake.url).origin },
    // The PAT also travels base64-encoded in the Basic `Authorization` header.
    secrets: [pat, Buffer.from(`:${pat}`).toString("base64")],
    unexpectedRequests: fake.unexpectedRequests,
    requestCount: () => fake.hooks.requests.length,
    expectCreated(relay, ingestUrl) {
      expect(fake.hooks.requests).toEqual(expected(ingestUrl, 200));
      expect(fake.unauthorizedRequests).toBe(0);
      expect(relay.ingestRequests).toEqual([]);
      return (
        `✅ Azure DevOps service hooks registered (sub-e2e-1, sub-e2e-2); work item events on ${fake.project} now relay instantly.\n` +
        "   Undo in Azure DevOps: Project settings > Service hooks."
      );
    },
    // Fail the second subscription, so the first one is already created.
    fail: () => fake.hooks.reject("workitem.updated", "scripted denial"),
    expectFailed(ingestUrl) {
      expect(fake.hooks.requests).toEqual(expected(ingestUrl, 403));
      return '❌ Azure DevOps connect failed: Azure DevOps API error (403): {"message":"scripted denial"}';
    },
    stop: () => fake.stop(),
  };
}

const TRACKERS: TrackerCase[] = [
  {
    target: "trello",
    label: "Trello",
    required: ["TRELLO_API_KEY", "TRELLO_API_TOKEN", "TRELLO_DEFAULT_BOARD_ID"],
    missingMessage:
      "TRELLO_API_KEY, TRELLO_API_TOKEN, and TRELLO_DEFAULT_BOARD_ID are required to register a Trello webhook.",
    create: trello,
  },
  {
    target: "asana",
    label: "Asana",
    required: ["ASANA_API_TOKEN", "ASANA_DEFAULT_PROJECT_GID"],
    missingMessage:
      "ASANA_API_TOKEN and ASANA_DEFAULT_PROJECT_GID are required to register an Asana webhook.",
    create: asana,
  },
  {
    target: "azure-devops",
    label: "Azure DevOps",
    required: ["AZURE_DEVOPS_ORG", "AZURE_DEVOPS_PAT", "AZURE_DEVOPS_PROJECT"],
    missingMessage:
      "AZURE_DEVOPS_ORG, AZURE_DEVOPS_PAT, and AZURE_DEVOPS_PROJECT are required to register Azure DevOps service hooks.",
    create: azureDevOps,
  },
];

/** One test's workspace, fake services, and credentials. */
class ConnectFixture {
  readonly root = mkdtempSync(join(tmpdir(), "devintern-e2e-connect-tracker-"));
  private readonly accessToken = fakeAccessToken("e2e-user");
  private readonly refreshToken = `e2e-refresh-${crypto.randomUUID()}`;
  private readonly relayToken = `drt_e2e_${crypto.randomUUID().replaceAll("-", "")}`;
  private readonly auth = new FakeSupabaseAuth(this.accessToken);
  readonly relay = new FakeRelay({
    token: this.relayToken,
    accessToken: this.accessToken,
    sources: true,
  });
  private readonly workspaceDir: string;
  private readonly sessionPath: string;
  readonly env: Record<string, string>;
  private proxy: RecordingProxy | undefined;

  constructor(readonly tracker: Tracker) {
    const env = isolatedEnvironment(this.root);
    this.workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
    this.sessionPath = join(this.workspaceDir, "state", "code", ".auth-session.json");
    this.env = {
      ...env,
      ...tracker.env,
      WORKER_RELAY_URL: this.relay.url,
      E2E_SUPABASE_URL: this.auth.url,
      BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD} --preload ${AZURE_PRELOAD}`,
    };
  }

  /** Start the refusing proxy, create the workspace, and sign in. */
  async prepare(): Promise<void> {
    this.proxy = await startRecordingProxy();
    Object.assign(this.env, proxyEnvironment(this.proxy.url));
    const scaffold = await this.run(["worker", "scaffold"]);
    expect(scaffold.exitCode, scaffold.stderr).toBe(0);
    mkdirSync(join(this.workspaceDir, "state", "code"), { recursive: true });
    writeFileSync(
      this.sessionPath,
      JSON.stringify({
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        expiresAt: Math.floor(Date.now() / 1000) + 3_600,
        user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
      }),
      { mode: 0o600 },
    );
  }

  private run(args: string[]): Promise<CommandResult> {
    return command([process.execPath, cliPath, ...args], this.root, this.env);
  }

  connect(target: string, ...flags: string[]): Promise<CommandResult> {
    return this.run(["worker", "connect", target, ...flags]);
  }

  /** Tracker sources the workspace relay state remembers for the worker to claim. */
  storedSources(): unknown {
    return JSON.parse(readFileSync(relayStatePath(this.workspaceDir), "utf8")).sources;
  }

  /** The signed-in CLI sent exactly these connect actions, all with a valid bearer. */
  expectConnectActions(...actions: string[]): void {
    expect(this.relay.connectRequests).toEqual(
      actions.map((action) => ({ authorized: true, status: 200, action })),
    );
  }

  /** Nothing unrouted, nothing left the machine, and no credential leaked. */
  expectContained(result: CommandResult): void {
    expect(this.relay.unexpectedRequests).toEqual([]);
    expect(this.tracker.unexpectedRequests).toEqual([]);
    expect(this.proxy?.requests()).toEqual([]);
    const encoded = (secrets: string[]) =>
      secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
    const trackerSecrets = encoded(this.tracker.secrets);
    const allSecrets = [
      ...trackerSecrets,
      ...encoded([this.accessToken, this.refreshToken, this.relayToken]),
    ];
    // The session and relay pairing files hold their own tokens, never a tracker's.
    const stores = new Set([this.sessionPath, relayStatePath(this.workspaceDir)]);
    const texts: Array<[string, string, string[]]> = [
      ["stdout", result.stdout, allSecrets],
      ["stderr", result.stderr, allSecrets],
    ];
    for (const entry of readdirSync(this.root, { recursive: true, encoding: "utf8" })) {
      const path = join(this.root, entry);
      if (!statSync(path).isFile()) continue;
      const secrets = stores.has(path) ? trackerSecrets : allSecrets;
      texts.push([path, readFileSync(path, "utf8"), secrets]);
    }
    // Report only where a secret showed up, never the text that contains it.
    const leaks = texts
      .filter(([, text, secrets]) => secrets.some((secret) => text.includes(secret)))
      .map(([where]) => where);
    expect(leaks).toEqual([]);
  }

  /** Release every resource, attempting all steps even if one fails. */
  async release(): Promise<void> {
    const steps: Array<[string, () => unknown]> = [
      ["recording proxy", () => this.proxy?.close()],
      ["fake tracker", () => this.tracker.stop()],
      ["fake relay", () => this.relay.stop()],
      ["fake Supabase auth", () => this.auth.stop()],
      [this.root, () => rmSync(this.root, { recursive: true, force: true })],
    ];
    const failures: Error[] = [];
    for (const [resource, release] of steps) {
      try {
        await release();
      } catch (error) {
        failures.push(new Error(`could not release ${resource}`, { cause: error }));
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "connect cleanup failed");
  }
}

async function withFixture(
  tracker: Tracker,
  body: (fixture: ConnectFixture) => Promise<void>,
): Promise<void> {
  const fixture = new ConnectFixture(tracker);
  try {
    await fixture.prepare();
    await body(fixture);
  } finally {
    await fixture.release();
  }
}

for (const { target, label, required, missingMessage, create } of TRACKERS) {
  for (const json of [false, true]) {
    cliTest(
      `worker connect ${target}${json ? " --json" : ""} registers the relay source and the tracker webhook`,
      () =>
        withFixture(create(), async (fixture) => {
          const result = await fixture.connect(target, ...(json ? ["--json"] : []));

          expect(result.exitCode, result.stderr).toBe(0);
          fixture.expectConnectActions("issue-token", "register-source");
          const { ingestUrl } = fixture.relay.sourceRegistrations[0]!;
          expect(fixture.relay.sourceRegistrations).toEqual([
            { source: target, team: null, workerId: FAKE_RELAY_WORKER_ID, ingestUrl },
          ]);
          const success = fixture.tracker.expectCreated(fixture.relay, ingestUrl);
          // Under --json the human text moves to stderr.
          expect(json ? result.stderr : result.stdout).toContain(success);
          if (json) {
            expect(JSON.parse(result.stdout)).toEqual({
              schema: "devintern.worker-connect",
              version: 1,
              target,
              result: "connected",
              workerId: FAKE_RELAY_WORKER_ID,
            });
          }
          expect(fixture.storedSources()).toEqual([{ source: target }]);
          fixture.expectContained(result);
        }),
      60_000,
    );
  }

  cliTest(
    `worker connect ${target} without its variables names them and registers no source`,
    () =>
      withFixture(create(), async (fixture) => {
        for (const name of required) delete fixture.env[name];

        const result = await fixture.connect(target);

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`❌ ${missingMessage}`);
        // Observed: the sign-in check, token mint, and worker registration run first.
        fixture.expectConnectActions("issue-token");
        expect(fixture.relay.registrations).toHaveLength(1);
        expect(fixture.relay.sourceRegistrations).toEqual([]);
        expect(fixture.tracker.requestCount()).toBe(0);
        expect(fixture.storedSources()).toBeUndefined();
        fixture.expectContained(result);
      }),
    60_000,
  );

  cliTest(
    `worker connect ${target} exits 1 on a ${label} API error and keeps the relay source`,
    () =>
      withFixture(create(), async (fixture) => {
        fixture.tracker.fail();

        const result = await fixture.connect(target);

        expect(result.exitCode).toBe(1);
        fixture.expectConnectActions("issue-token", "register-source");
        const { ingestUrl } = fixture.relay.sourceRegistrations[0]!;
        expect(result.stderr).toContain(fixture.tracker.expectFailed(ingestUrl));
        expect(result.stdout).not.toContain("✅");
        // Observed: the source registered before the webhook call is not rolled back.
        expect(fixture.storedSources()).toEqual([{ source: target }]);
        fixture.expectContained(result);
      }),
    60_000,
  );
}

cliTest(
  "worker connect asana --json fails when the relay does not echo the webhook handshake",
  () => {
    const tracker = asana();
    return withFixture(tracker, async (fixture) => {
      fixture.relay.echoHookSecret = false;

      const result = await fixture.connect("asana", "--json");

      expect(result.exitCode).toBe(1);
      const { ingestUrl } = fixture.relay.sourceRegistrations[0]!;
      expect(fixture.relay.ingestRequests).toEqual([
        { method: "POST", url: ingestUrl, handshake: true, status: 200 },
      ]);
      expect(tracker.fake.webhooks.requests).toEqual([
        { resource: tracker.fake.projectKey(), target: ingestUrl, status: 400 },
      ]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        target: "asana",
        result: "failure",
        code: "connect_failed",
        error: expect.stringContaining("did not complete the handshake"),
      });
      fixture.expectContained(result);
    });
  },
  60_000,
);

/** A Linear fake that only accepts its own per-run API key. */
function linearTracker() {
  const apiKey = `lin_api_e2e/${crypto.randomUUID()}+=`;
  const fake = new FakeLinearTracker({ apiKey });
  return {
    apiKey,
    fake,
    env: fake.environment(),
    // The generated webhook secret is added once a run has produced it.
    secrets: [apiKey],
    unexpectedRequests: fake.unexpectedOperations,
    stop: () => fake.stop(),
  };
}

type LinearTracker = ReturnType<typeof linearTracker>;

async function withLinearFixture(
  body: (fixture: ConnectFixture, tracker: LinearTracker) => Promise<void>,
): Promise<void> {
  const tracker = linearTracker();
  // Linear has its own cases below instead of an entry in TRACKERS.
  await withFixture(
    {
      ...tracker,
      requestCount: () => tracker.fake.operations.length,
      expectCreated: () => "",
      fail: () => {},
      expectFailed: () => "",
    },
    (fixture) => body(fixture, tracker),
  );
}

/**
 * The one registered `linear` source, after checking it got a generated secret.
 * The secret joins the values `expectContained` refuses to see leaked.
 */
function expectLinearSource(fixture: ConnectFixture, tracker: LinearTracker) {
  fixture.expectConnectActions("issue-token", "register-source");
  const { ingestUrl } = fixture.relay.sourceRegistrations[0]!;
  expect(fixture.relay.sourceRegistrations).toEqual([
    { source: "linear", team: null, workerId: FAKE_RELAY_WORKER_ID, ingestUrl },
  ]);
  const secret = fixture.relay.sourceSecret(ingestUrl) ?? "";
  // Compared as a boolean, so a failure does not print the secret.
  expect(/^[0-9a-f]{64}$/.test(secret)).toBe(true);
  tracker.secrets.push(secret);
  return { ingestUrl, secret };
}

/** The single mutation carried the expected input, the relay's secret, and the API key. */
function expectWebhookCreate(tracker: LinearTracker, ingestUrl: string, secret: string): void {
  expect(tracker.fake.operations).toEqual(["CreateWebhook"]);
  expect(tracker.fake.unauthorizedRequests).toBe(0);
  const { requests } = tracker.fake.webhooks;
  expect(requests).toHaveLength(1);
  const { input, authorization } = requests[0]!;
  expect(authorization === tracker.apiKey).toBe(true);
  const { secret: sent, ...rest } = input as Record<string, unknown>;
  expect(sent === secret).toBe(true);
  expect(rest).toEqual({ url: ingestUrl, allPublicTeams: true, resourceTypes: ["Issue"] });
}

function expectSingleFailureLine(result: CommandResult, line: string): void {
  expect(result.exitCode).toBe(1);
  expect(result.stderr.split("\n").filter((text) => text.includes("❌"))).toEqual([line]);
  expect(result.stderr).not.toMatch(/^\s+at /m);
  expect(result.stdout).not.toContain("❌");
  expect(result.stdout).not.toContain("✅");
}

cliTest(
  "worker connect linear --api-key registers the relay source and a Linear webhook",
  () =>
    withLinearFixture(async (fixture, tracker) => {
      const result = await fixture.connect("linear", "--api-key");

      expect(result.exitCode, "connect linear --api-key failed").toBe(0);
      const { ingestUrl, secret } = expectLinearSource(fixture, tracker);
      expectWebhookCreate(tracker, ingestUrl, secret);
      expect(result.stdout).toContain(
        `✅ Linear webhook registered (${tracker.fake.webhooks.requests[0]!.id}); Issue events now relay instantly.\n` +
          "   Undo in Linear: Settings > API > Webhooks.",
      );
      expect(fixture.storedSources()).toEqual([{ source: "linear" }]);
      fixture.expectContained(result);
    }),
  60_000,
);

cliTest(
  "worker connect linear --api-key without LINEAR_API_KEY registers no source",
  () =>
    withLinearFixture(async (fixture, tracker) => {
      delete fixture.env.LINEAR_API_KEY;

      const result = await fixture.connect("linear", "--api-key");

      expectSingleFailureLine(
        result,
        "❌ LINEAR_API_KEY is required to register a Linear webhook.",
      );
      // Observed: the sign-in check, token mint, and worker registration run first.
      fixture.expectConnectActions("issue-token");
      expect(fixture.relay.registrations).toHaveLength(1);
      expect(fixture.relay.sourceRegistrations).toEqual([]);
      expect(tracker.fake.operations).toEqual([]);
      expect(tracker.fake.unauthorizedRequests).toBe(0);
      expect(fixture.storedSources()).toBeUndefined();
      fixture.expectContained(result);
    }),
  60_000,
);

const LINEAR_WEBHOOK_FAILURES: Array<{ failure: FakeLinearWebhookFailure; error: string }> = [
  { failure: "unsuccessful", error: "Linear webhook creation did not succeed" },
  {
    failure: "authentication-error",
    error: "Linear GraphQL error: Authentication required, not authenticated",
  },
];

for (const { failure, error } of LINEAR_WEBHOOK_FAILURES) {
  cliTest(
    `worker connect linear --api-key exits 1 on webhookCreate ${failure} and keeps the relay source`,
    () =>
      withLinearFixture(async (fixture, tracker) => {
        tracker.fake.webhooks.fail(failure);

        const result = await fixture.connect("linear", "--api-key");

        expectSingleFailureLine(result, `❌ Linear connect failed: ${error}`);
        const { ingestUrl, secret } = expectLinearSource(fixture, tracker);
        expectWebhookCreate(tracker, ingestUrl, secret);
        // Observed: the source registered before the webhook call is not rolled back.
        expect(fixture.storedSources()).toEqual([{ source: "linear" }]);
        fixture.expectContained(result);
      }),
    60_000,
  );
}

cliTest(
  "worker connect linear --api-key exits 1 on an HTTP 401 and keeps the relay source",
  () =>
    withLinearFixture(async (fixture, tracker) => {
      const wrongKey = `lin_api_e2e_wrong/${crypto.randomUUID()}+=`;
      tracker.secrets.push(wrongKey);
      fixture.env.LINEAR_API_KEY = wrongKey;

      const result = await fixture.connect("linear", "--api-key");

      const body = await linearAuthenticationError().text();
      expectSingleFailureLine(result, `❌ Linear connect failed: Linear API error (401): ${body}`);
      expectLinearSource(fixture, tracker);
      // The mutation is sent once; the fake refuses the key before reading it.
      expect(tracker.fake.unauthorizedRequests).toBe(1);
      expect(tracker.fake.webhooks.requests).toEqual([]);
      expect(fixture.storedSources()).toEqual([{ source: "linear" }]);
      fixture.expectContained(result);
    }),
  60_000,
);

/** `jira --api-token` talks only to the relay, so there is no tracker fake. */
function jiraTracker(): Tracker {
  const apiToken = `e2e-jira-token/${crypto.randomUUID()}+=`;
  return {
    env: {
      JIRA_BASE_URL: "https://e2e-devintern.atlassian.net",
      JIRA_EMAIL: "e2e@example.invalid",
      JIRA_API_TOKEN: apiToken,
    },
    secrets: [apiToken, Buffer.from(`e2e@example.invalid:${apiToken}`).toString("base64")],
    unexpectedRequests: [],
    requestCount: () => 0,
    expectCreated: () => "",
    fail: () => {},
    expectFailed: () => "",
    stop: () => {},
  };
}

/** No OAuth: no capability probe, no `jira-oauth-*` action, no authorize URL. */
function expectNoJiraOAuth(fixture: ConnectFixture, result: CommandResult): void {
  expect(fixture.relay.received).not.toContain("GET /v1/capabilities");
  const actions = fixture.relay.connectRequests.map(({ action }) => action);
  expect(actions.filter((action) => action?.startsWith("jira-oauth"))).toEqual([]);
  expect(result.stdout + result.stderr).not.toMatch(/auth\.atlassian\.com|\/authorize/);
}

cliTest(
  "worker connect jira --api-token registers the relay source and prints the ingest-URL admin steps",
  () =>
    withFixture(jiraTracker(), async (fixture) => {
      const result = await fixture.connect("jira", "--api-token");

      expect(result.exitCode, result.stderr).toBe(0);
      fixture.expectConnectActions("issue-token", "register-source");
      const { ingestUrl } = fixture.relay.sourceRegistrations[0]!;
      expect(fixture.relay.sourceRegistrations).toEqual([
        { source: "jira", team: null, workerId: FAKE_RELAY_WORKER_ID, ingestUrl },
      ]);
      expect(result.stdout).toContain(
        [
          "✅ Jira ingest URL registered. Jira webhooks need one-time admin setup:",
          "",
          "   1. Open Jira: Settings (gear) > System > WebHooks > Create a WebHook",
          `   2. URL: ${ingestUrl}`,
          "   3. Events: Issue - created, updated (optionally scope with a JQL filter)",
          "   4. Save. Issue events now relay instantly.",
          "",
          "   Keep the URL secret; it authenticates deliveries for your account.",
        ].join("\n"),
      );
      expectNoJiraOAuth(fixture, result);
      expect(fixture.relay.ingestRequests).toEqual([]);
      expect(fixture.storedSources()).toEqual([{ source: "jira" }]);
      fixture.expectContained(result);
    }),
  60_000,
);

cliTest(
  "worker connect jira --api-token exits 1 when the relay refuses register-source",
  () =>
    withFixture(jiraTracker(), async (fixture) => {
      fixture.relay.rejectSourceRegistrations(403, "scripted refusal");

      const result = await fixture.connect("jira", "--api-token");

      expectSingleFailureLine(result, "❌ Jira connect failed: scripted refusal");
      expect(fixture.relay.connectRequests).toEqual([
        { authorized: true, status: 200, action: "issue-token" },
        { authorized: true, status: 403, action: "register-source" },
      ]);
      expect(fixture.relay.sourceRegistrations).toEqual([]);
      expectNoJiraOAuth(fixture, result);
      expect(fixture.storedSources()).toBeUndefined();
      fixture.expectContained(result);
    }),
  60_000,
);
