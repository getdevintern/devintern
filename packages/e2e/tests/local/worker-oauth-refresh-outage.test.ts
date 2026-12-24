/**
 * A stored tracker or code-host OAuth token has expired, so has the DevIntern
 * session the relay refresh needs, and the sign-in server refuses connections.
 * That must read as a temporary network problem, never as a dead grant. Fully
 * offline; see `helpers/jira-oauth-worker.ts` and `helpers/github-oauth-worker.ts`.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeRelay } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { readGitHubOAuthCredential } from "../../helpers/github-oauth-credential";
import {
  fakeGitHubToken,
  tokenDigest,
  withGitHubOAuthWorker,
} from "../../helpers/github-oauth-worker";
import { withJiraOAuthWorker } from "../../helpers/jira-oauth-worker";
import type { JiraOAuthWorker } from "../../helpers/jira-oauth-worker";
import {
  linearCredentialPath,
  writeLinearOAuthCredential,
} from "../../helpers/linear-oauth-credential";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { newSession, storeSession } from "../../helpers/signed-in-worker";
import { releaseAll } from "../../helpers/tracker-forge-pr";
import { WorkerFixture } from "../../helpers/worker";
import type { WorkerAddResult } from "../../helpers/worker";
import { FakeLinearTracker } from "../../providers/fake-linear";
import { FakeSupabaseAuth } from "../../providers/fake-supabase-auth";

const cliTest = test.skipIf(!existsSync(cliPath));

const UNREACHABLE = "the DevIntern sign-in server is unreachable";
const NETWORK_HINT = "Check this machine's network connection";
/** Advice that would send the operator through a needless re-authorization. */
const RECONNECT_ADVICE = /worker login|worker connect|authorize again|needs re-authorization/i;

/** An expired Jira token the gateway would reject, so any use of it shows up. */
function seedExpiredJira(rig: JiraOAuthWorker) {
  return rig.seedCredential({
    accessToken: `e2e-jira-stale-${crypto.randomUUID()}`,
    expiresAt: Date.now() - 60_000,
  });
}

/** The `credentials` row of `doctor --json` blames the network and offers a retry. */
function expectNetworkFailure(result: WorkerAddResult, provider: string): void {
  const report = JSON.parse(result.stdout) as {
    checks: Array<{ name: string; status: string; message: string; hint?: string }>;
    nextSteps: Array<{ id: string }>;
  };
  const row = report.checks.find((check) => check.name === "credentials");
  expect(result.exitCode, result.stdout).not.toBe(0);
  expect(row?.status, result.stdout).toBe("fail");
  expect(row?.message).toContain(`Could not refresh the ${provider} token: ${UNREACHABLE}`);
  expect(row?.hint).toContain(NETWORK_HINT);
  expect(JSON.stringify(row)).not.toMatch(RECONNECT_ADVICE);
  const steps = report.nextSteps.map((step) => step.id);
  expect(steps, result.stdout).toContain("retry-credentials");
  expect(steps.filter((id) => /authorize|reauthorize|login/.test(id))).toEqual([]);
}

async function expectRefused(url: string): Promise<void> {
  await expect(fetch(url)).rejects.toThrow();
}

cliTest(
  "a sign-in outage pauses Jira polling without asking to sign in, and the worker recovers on its own",
  async () => {
    await withJiraOAuthWorker(
      async (rig) => {
        const { atlassian, auth, daemon } = rig;
        const stale = seedExpiredJira(rig);
        const issue = await rig.createReadyIssue();
        auth.goDown();
        await expectRefused(auth.url);

        daemon.start();
        // Two reports: the worker outlived one failed tick and tried again.
        await daemon.waitFor(
          "two reports of the outage",
          () => (daemon.logs.split(UNREACHABLE).length > 2 ? true : undefined),
          60_000,
        );
        expect(daemon.running, daemon.tail()).toBe(true);
        expect(daemon.logs).toContain("This is temporary");
        expect(daemon.logs).not.toMatch(RECONNECT_ADVICE);
        expect(rig.relay.connectRequests).toEqual([]);
        expect(atlassian.relayActions).toEqual([]);
        expect(atlassian.gatewayRequests).toEqual([]);
        expect(daemon.runRecords(issue.key)).toEqual([]);
        expect(daemon.agentInvocations()).toEqual([]);
        const kept = rig.readCredential();
        expect(kept.refreshToken === stale.refreshToken, "refresh token kept").toBe(true);
        expect(kept.needsReauth).toBeUndefined();

        rig.restoreSignIn();
        const run = await daemon.waitFor(
          `a terminal run for ${issue.key}`,
          () => daemon.runRecords(issue.key).find((record) => record.finished_at !== null),
          90_000,
        );
        expect(run.status, daemon.tail()).toBe("succeeded");
        expect(await daemon.branchFile(run.branch!, "src/greeting.ts")).toContain("Hello, world!");
        // One session refresh, then one Jira refresh with the kept token.
        expect(
          auth.requests.filter((r) => r.path === "/auth/v1/token").map((r) => r.authorized),
        ).toEqual([true]);
        expect(
          atlassian.relayActions.filter((body) => body.action === "jira-oauth-refresh"),
        ).toEqual([
          {
            action: "jira-oauth-refresh",
            refreshToken: stale.refreshToken,
            cloudId: atlassian.site.id,
          },
        ]);
        expect(atlassian.unauthorizedRequests).toEqual([]);

        await daemon.stop();
        rig.expectNoSecrets();
        rig.expectContained();
      },
      { expiredSession: true },
    );
  },
  180_000,
);

cliTest(
  "during a sign-in outage doctor fails the Jira credentials with a network hint, not a reconnect",
  async () => {
    await withJiraOAuthWorker(
      async (rig) => {
        const stale = seedExpiredJira(rig);
        rig.auth.goDown();
        await expectRefused(rig.auth.url);

        const result = await rig.daemon.runCli(["worker", "doctor", "--json"]);
        expectNetworkFailure(result, "Jira");
        expect(rig.atlassian.relayActions).toEqual([]);
        expect(rig.atlassian.gatewayRequests).toEqual([]);
        const kept = rig.readCredential();
        expect(kept.refreshToken === stale.refreshToken, "refresh token kept").toBe(true);
        expect(kept.needsReauth).toBeUndefined();
        rig.expectNoSecrets(result.stdout, result.stderr);
        rig.expectContained();
      },
      { expiredSession: true },
    );
  },
  150_000,
);

/**
 * A signed-in Linear OAuth workspace whose Linear token and DevIntern session
 * have both expired, with the sign-in server down. Doctor only; the worker is
 * never started.
 */
async function withLinearOutage(
  body: (worker: WorkerFixture, secrets: string[]) => Promise<void>,
): Promise<void> {
  const secrets = [`drt_e2e${crypto.randomUUID()}`, `e2e-linear-stale-${crypto.randomUUID()}`];
  const [relayToken, linearToken] = secrets as [string, string];
  secrets.push(`${linearToken}-refresh`);
  const session = newSession(secrets, -60);
  let relay: FakeRelay | undefined;
  let linear: FakeLinearTracker | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    relay = new FakeRelay({ token: relayToken, accessToken: session.accessToken });
    linear = new FakeLinearTracker({ clock: "wall" });
    auth = new FakeSupabaseAuth(session.accessToken);
    proxy = await startRecordingProxy();
    const { LINEAR_API_KEY: _key, ...linearEnv } = linear.environment();
    const preloads = ["supabase-redirect-preload.cjs", "fast-auth-backoff-preload.cjs"]
      .map((name) => `--preload ${resolve(import.meta.dir, "../../helpers", name)}`)
      .join(" ");
    worker = new WorkerFixture({
      tracker: "linear",
      rootPrefix: "devintern-e2e-oauth-outage-linear-",
      workspaceTomlExtra: `task_query = ${JSON.stringify(
        JSON.stringify({ title: { containsIgnoreCase: "E2EOUTAGE" } }),
      )}`,
      env: {
        ...linearEnv,
        WORKER_RELAY_URL: relay.url,
        E2E_SUPABASE_URL: auth.url,
        BUN_OPTIONS: preloads,
        ...proxyEnvironment(proxy.url),
      },
    });
    await worker.prepare();
    storeSession(join(worker.workspaceDir, "state", "code", ".auth-session.json"), session, -60);
    writeLinearOAuthCredential(worker.workspaceDir, linearToken, {
      expiresAt: Date.now() - 60_000,
    });
    auth.goDown();
    await expectRefused(auth.url);
    await body(worker, secrets);
    expect(relay.connectRequests).toEqual([]);
    expect(linear.operations).toEqual([]);
    expect(proxy.requests()).toEqual([]);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["worker", async () => await worker?.dispose()],
      ["fake relay", async () => await relay?.cleanup()],
      ["fake Linear", async () => await linear?.cleanup()],
      ["fake Supabase auth", () => auth?.stop()],
      ["recording proxy", async () => await proxy?.close()],
    ],
    failure,
    secrets,
  );
  if (failure) throw failure;
}

cliTest(
  "during a sign-in outage doctor fails the Linear credentials with a network hint, not a reconnect",
  async () => {
    await withLinearOutage(async (worker, secrets) => {
      const path = linearCredentialPath(worker.workspaceDir);
      const before = readFileSync(path, "utf8");
      const result = await worker.runCli(["worker", "doctor", "--json"]);
      expectNetworkFailure(result, "Linear");
      expect(readFileSync(path, "utf8") === before, "stored connection untouched").toBe(true);
      const output = result.stdout + result.stderr;
      expect(secrets.some((secret) => output.includes(secret))).toBe(false);
    });
  },
  150_000,
);

cliTest(
  "a sign-in outage fails a GitHub run without a PR and keeps the connection",
  async () => {
    const stale = {
      accessToken: fakeGitHubToken("ghu"),
      refreshToken: fakeGitHubToken("ghr"),
      expiresAt: Date.now() - 60_000,
    };
    await withGitHubOAuthWorker(
      {
        acceptedToken: fakeGitHubToken("ghu"),
        user: { login: "e2e-outage", id: 5151, name: "E2E Outage" },
        expiredSession: true,
      },
      async (rig) => {
        rig.seedCredential(stale);
        rig.auth.goDown();
        await expectRefused(rig.auth.url);
        const { task, run } = await rig.runTask();

        expect(task.status, rig.detail()).toBe("failed");
        expect(run.status, rig.detail()).toBe("failed");
        expect(run.outcome_class, rig.detail()).toBe("environment");
        expect(run.outcome_reason).toContain(UNREACHABLE);
        expect(run.outcome_reason).not.toMatch(RECONNECT_ADVICE);
        expect(run.pr_url).toBeNull();
        expect(rig.github.pullCreateAttempts).toEqual([]);
        expect(rig.github.sawToken(stale.accessToken)).toBe(false);
        expect(rig.refreshRequests).toEqual([]);
        expect(rig.relay.connectRequests).toEqual([]);
        // No ambient or replacement credential. Git is currently offered the
        // expired stored token, which is deliberately not pinned here.
        const probes = rig.gitProbes();
        expect(probes.length, rig.detail()).toBeGreaterThan(0);
        const allowed = [tokenDigest(stale.accessToken), "none"];
        expect(probes.filter((probe) => !allowed.includes(probe.password))).toEqual([]);

        await rig.worker.stop();
        const doctor = await rig.worker.runCli(["worker", "doctor", "--json"]);
        const report = JSON.parse(doctor.stdout) as {
          checks: Array<{ name: string; status: string; message: string; hint?: string }>;
        };
        const row = report.checks.find((check) => check.name === "github-credential");
        expect(row?.status, doctor.stdout).toBe("warn");
        expect(row?.message).toContain(UNREACHABLE);
        expect(row?.hint).toContain(NETWORK_HINT);

        const stored = readGitHubOAuthCredential(rig.worker.workspaceDir);
        expect(stored.refreshToken === stale.refreshToken, "refresh token kept").toBe(true);
        expect(stored.needsReauth).toBeUndefined();
        expect(rig.worker.logs).not.toContain("devintern worker connect github");
        rig.expectNoSecrets(doctor.stdout, doctor.stderr);
      },
    );
  },
  180_000,
);
