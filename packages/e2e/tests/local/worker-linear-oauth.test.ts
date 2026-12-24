/**
 * Linear OAuth through the relay end to end, fully offline: connecting with
 * `devintern worker connect linear`, the worker refreshing an expired access
 * token, and a revoked grant.
 *
 * - `FakeRelay` answers `/v1/capabilities` (`linearOAuth`) and the Linear
 *   `/v1/connect` actions through `FakeLinearOAuth.relayAction`.
 * - `FakeLinearTracker` is the GraphQL API (`LINEAR_API_URL`) and accepts only
 *   the bearer token that is current at the OAuth fake. No `LINEAR_API_KEY`.
 * - The DevIntern sign-in is a stored session checked against `FakeSupabaseAuth`.
 * - A recording proxy refuses and records any other request that leaves the machine.
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FAKE_RELAY_WORKER_ID, FakeRelay } from "../../helpers/fake-relay";
import {
  linearCredentialPath,
  writeLinearOAuthCredential,
} from "../../helpers/linear-oauth-credential";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { redactSecrets, releaseAll } from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerAddResult } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeLinearTracker } from "../../providers/fake-linear";
import { FAKE_LINEAR_EXPIRES_IN_SECONDS, FakeLinearOAuth } from "../../providers/fake-linear-oauth";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const SUPABASE_PRELOAD = resolve(import.meta.dir, "../../helpers/supabase-redirect-preload.cjs");
const REAUTH_ERROR = "Linear authorization expired or was revoked";

interface Scenario {
  oauth: FakeLinearOAuth;
  relay: FakeRelay;
  linear: FakeLinearTracker;
  worker: WorkerFixture;
  /** A ready issue that matches the worker's `task_query`. */
  key: string;
  /** Run the built CLI and keep its output for the leak check. */
  devintern: (args: string[]) => Promise<WorkerAddResult>;
  readCredential: () => Record<string, unknown>;
  detail: () => string;
}

/**
 * A signed-in workspace whose only Linear access is OAuth, with one ready
 * issue. After `body`, assert that nothing leaked or left the machine, and
 * release everything, attempting every step.
 */
async function withScenario(
  pollIntervalSeconds: number,
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const marker = `E2ELINEAROAUTH${nonce}`;
  const relayToken = randomToken("drt_e2e");
  const signInToken = fakeAccessToken("e2e-user");
  const signInRefreshToken = randomToken("E2ESIGNINREFRESH");
  const oauth = new FakeLinearOAuth();
  const outputs: WorkerAddResult[] = [];
  /** Every credential in play, including the PKCE verifier and tokens issued later. */
  const secrets = () => [
    relayToken,
    signInToken,
    signInRefreshToken,
    oauth.code,
    ...oauth.issued.flatMap((pair) => [pair.accessToken, pair.refreshToken]),
    ...oauth.requests("linear-oauth-token").map((request) => String(request.codeVerifier)),
  ];

  let relay: FakeRelay | undefined;
  let linear: FakeLinearTracker | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    relay = new FakeRelay({
      token: relayToken,
      holdMs: 1_000,
      accessToken: signInToken,
      capabilities: { linearOAuth: true, jiraOAuth: false },
      connectActions: oauth.relayAction,
    });
    const fakeRelay = relay;
    linear = new FakeLinearTracker({ clock: "wall", oauthToken: oauth.bearer });
    const tracker = linear;
    auth = new FakeSupabaseAuth(signInToken);
    proxy = await startRecordingProxy();
    const { LINEAR_API_KEY: _key, ...linearEnv } = tracker.environment();
    worker = new WorkerFixture({
      tracker: "linear",
      rootPrefix: "devintern-e2e-worker-linear-oauth-",
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(JSON.stringify({ title: { containsIgnoreCase: marker } }))}`,
        `poll_interval = ${pollIntervalSeconds}`,
      ].join("\n"),
      env: {
        ...linearEnv,
        WORKER_RELAY_URL: fakeRelay.url,
        E2E_SUPABASE_URL: auth.url,
        BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD}`,
        ...proxyEnvironment(proxy.url),
      },
    });
    const daemon = worker;
    const issue = await tracker.createTicket({
      title: `Expand the greeting ${marker}`,
      body: "# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.",
    });

    await daemon.prepare();
    // The session `devintern worker login` would have saved.
    const sessionDir = join(daemon.workspaceDir, "state", "code");
    mkdirSync(sessionDir, { recursive: true });
    const sessionPath = join(sessionDir, ".auth-session.json");
    writeFileSync(
      sessionPath,
      JSON.stringify({
        accessToken: signInToken,
        refreshToken: signInRefreshToken,
        expiresAt: Math.floor(Date.now() / 1000) + 3_600,
        user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
      }),
      { mode: 0o600 },
    );
    chmodSync(sessionPath, 0o600);

    const detail = () =>
      redactSecrets(
        [
          `relay connect: ${JSON.stringify(fakeRelay.connectRequests)}`,
          `relay unexpected: ${JSON.stringify(fakeRelay.unexpectedRequests)}`,
          `linear operations: ${JSON.stringify(tracker.operations)}`,
          `linear refused: ${tracker.unauthorizedRequests}`,
          `linear unexpected: ${JSON.stringify(tracker.unexpectedOperations)}`,
          `runs: ${JSON.stringify(daemon.runRecords())}`,
          ...outputs.map((output) => `cli: ${output.stdout}${output.stderr}`),
          daemon.tail(),
        ].join("\n"),
        secrets(),
      );

    await body({
      oauth,
      relay: fakeRelay,
      linear: tracker,
      worker: daemon,
      key: issue.key,
      devintern: async (args) => {
        const output = await daemon.runCli(args);
        outputs.push(output);
        return output;
      },
      readCredential: () =>
        JSON.parse(readFileSync(linearCredentialPath(daemon.workspaceDir), "utf8")),
      detail,
    });

    const printed = [
      daemon.logs,
      existsSync(daemon.dbPath) ? JSON.stringify(daemon.runRecords()) : "",
      ...outputs.flatMap((output) => [output.stdout, output.stderr]),
    ].join("\n");
    for (const secret of secrets()) {
      expect(printed.includes(secret), "output contains a credential").toBe(false);
      expect(printed.includes(encodeURIComponent(secret)), "output contains a credential").toBe(
        false,
      );
    }
    expect(fakeRelay.unexpectedRequests, detail()).toEqual([]);
    expect(tracker.unexpectedOperations, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake relay", () => relay?.cleanup()],
        ["fake Linear server", () => linear?.cleanup()],
        ["fake Supabase auth", () => auth?.stop()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets(),
    );
  }
  if (failure) throw failure;
}

/** The polled run for the ready issue succeeded and pushed the agent's change. */
async function expectIssueImplemented(s: Scenario): Promise<void> {
  const run = await s.worker.waitFor(
    `the polled run for ${s.key} to settle`,
    () => s.worker.runRecords(s.key).find((record) => record.status !== "in_progress"),
    90_000,
  );
  const branch = `feature/${s.key.toLowerCase()}`;
  expect(run.status, s.detail()).toBe("succeeded");
  expect(await s.worker.remoteBranches(), s.detail()).toContain(branch);
  expect(await s.worker.branchFile(branch, "src/greeting.ts"), s.detail()).toContain(
    "Hello, world!",
  );
}

test.skipIf(!existsSync(cliPath))(
  "connect linear --no-wait --json exits 2 with a runnable step, completes, and the worker runs an issue with the stored token",
  async () => {
    await withScenario(3600, async (s) => {
      const { oauth, worker, linear } = s;
      const credentialPath = linearCredentialPath(worker.workspaceDir);

      // 1. Headless start: nothing to do but approve.
      const started = await s.devintern(["worker", "connect", "linear", "--no-wait", "--json"]);
      expect(started.exitCode, s.detail()).toBe(2);
      const pending = JSON.parse(started.stdout);
      expect(pending).toMatchObject({ target: "linear", result: "action_required" });
      const [authorize] = pending.nextSteps;
      expect(authorize.id).toBe("linear_authorize");
      expect(authorize.url).toStartWith("https://linear.app/oauth/authorize");
      expect(authorize.command).toStartWith("devintern worker connect linear --status --json");
      /** The printed command, run as printed. */
      const finish = () => s.devintern(authorize.command.split(" ").slice(1));

      // Not approved yet: still pending, nothing stored.
      const waiting = await finish();
      expect(waiting.exitCode, s.detail()).toBe(0);
      expect(JSON.parse(waiting.stdout)).toMatchObject({ result: "pending" });
      expect(existsSync(credentialPath)).toBe(false);

      // 2. Approve, then finish with the same command.
      oauth.approve();
      const before = Date.now();
      const finished = await finish();
      const after = Date.now();
      expect(finished.exitCode, s.detail()).toBe(0);
      expect(JSON.parse(finished.stdout)).toMatchObject({ target: "linear", result: "connected" });

      expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
      const credential = s.readCredential();
      expect(credential).toMatchObject({
        ...oauth.current,
        organizationId: "e2e-org",
        organizationName: "E2E Org",
        clientId: "e2e-linear-client",
      });
      const lifetime = FAKE_LINEAR_EXPIRES_IN_SECONDS * 1000;
      expect(credential.expiresAt).toBeGreaterThanOrEqual(before + lifetime);
      expect(credential.expiresAt).toBeLessThanOrEqual(after + lifetime);

      // The CLI sends its PKCE verifier; the client secret lives only at the relay.
      const [exchange] = oauth.requests("linear-oauth-token");
      expect(Object.keys(exchange!).sort()).toEqual([
        "action",
        "code",
        "codeVerifier",
        "state",
        "workerId",
      ]);
      expect(JSON.stringify(oauth.relayActions)).not.toMatch(/client_?secret/i);
      expect(oauth.requests("register-linear-app")).toMatchObject([
        { accessToken: oauth.current.accessToken, workerId: FAKE_RELAY_WORKER_ID },
      ]);

      // 3. The worker polls Linear with the stored token and runs the ready issue.
      const searchesBefore = linear.searchRequests.length;
      worker.start();
      await worker.waitForReady();
      await expectIssueImplemented(s);
      expect(linear.searchRequests.length, s.detail()).toBeGreaterThan(searchesBefore);
      // Every GraphQL request carried `Bearer <access token>`.
      expect(linear.unauthorizedRequests, s.detail()).toBe(0);
      expect(oauth.requests("linear-oauth-refresh"), s.detail()).toEqual([]);
    });
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker refreshes an expired Linear token once through the relay, stores the rotated pair, and uses only the new one",
  async () => {
    await withScenario(1, async (s) => {
      const { oauth, worker, linear } = s;
      const seeded = oauth.current;
      oauth.expireAccessToken();
      writeLinearOAuthCredential(worker.workspaceDir, seeded.accessToken, {
        refreshToken: seeded.refreshToken,
        expiresAt: Date.now() - 60_000,
      });

      worker.start();
      await worker.waitForReady();
      await expectIssueImplemented(s);
      // Later ticks reuse the stored token.
      const searches = linear.searchRequests.length;
      await worker.waitFor("two more poll ticks", () =>
        linear.searchRequests.length >= searches + 2 ? true : undefined,
      );

      expect(oauth.requests("linear-oauth-refresh"), s.detail()).toEqual([
        {
          action: "linear-oauth-refresh",
          refreshToken: seeded.refreshToken,
          organizationId: "e2e-org",
        },
      ]);
      expect(oauth.current.accessToken).not.toBe(seeded.accessToken);
      const credential = s.readCredential();
      expect(credential).toMatchObject(oauth.current);
      expect(credential.needsReauth).toBeUndefined();
      // Refreshed ahead of the one-hour margin, so the next tick has nothing to do.
      expect(credential.expiresAt).toBeGreaterThan(Date.now() + 3_600_000);
      // The fake accepts nothing but the rotated token, so the old one was never sent.
      expect(linear.unauthorizedRequests, s.detail()).toBe(0);
      expect(worker.runRecords(s.key), s.detail()).toHaveLength(1);
    });
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "a revoked Linear grant marks the credential for re-authorization, keeps the worker running, and doctor says how to reconnect",
  async () => {
    await withScenario(1, async (s) => {
      const { oauth, worker, linear } = s;
      const seeded = oauth.current;
      oauth.revoke();
      writeLinearOAuthCredential(worker.workspaceDir, seeded.accessToken, {
        refreshToken: seeded.refreshToken,
        expiresAt: Date.now() - 60_000,
      });

      worker.start();
      await worker.waitForReady();
      // Several failed ticks: the worker keeps polling instead of exiting.
      await worker.waitFor("three ticks refused for re-authorization", () =>
        worker.logs.split(REAUTH_ERROR).length > 3 ? true : undefined,
      );

      expect(worker.running, s.detail()).toBe(true);
      expect(worker.agentInvocations(), s.detail()).toEqual([]);
      expect(worker.runRecords(), s.detail()).toEqual([]);
      // The refusal is remembered: later ticks do not retry the dead refresh token.
      expect(oauth.requests("linear-oauth-refresh"), s.detail()).toHaveLength(1);
      expect(linear.operations, s.detail()).toEqual([]);
      expect(linear.unauthorizedRequests, s.detail()).toBe(0);
      expect(s.readCredential()).toMatchObject({ ...seeded, needsReauth: true });

      const doctor = await s.devintern(["worker", "doctor", "--json"]);
      expect(doctor.exitCode, s.detail()).toBe(1);
      const report = JSON.parse(doctor.stdout);
      const credentials = report.checks.find(
        (check: { name: string }) => check.name === "credentials",
      );
      expect(credentials, s.detail()).toMatchObject({ status: "fail" });
      expect(credentials.message).toContain("needs re-authorization");
      expect(credentials.hint).toContain("devintern worker connect linear");
      const step = report.nextSteps.find((next: { id: string }) => next.id === "linear_authorize");
      expect(step?.command, s.detail()).toStartWith(
        "devintern worker connect linear --no-wait --json",
      );
    });
  },
  120_000,
);
