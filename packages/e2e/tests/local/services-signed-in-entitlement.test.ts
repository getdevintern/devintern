/**
 * Proves what `devintern worker` does for a signed-in user with no
 * `LICENSE_KEY`: paid entitlement and Worker Pilot verdicts from
 * `GET /api/license/check`, the 72-hour offline grace cache, and the refresh of
 * an expired Supabase session.
 *
 * `DEVINTERN_SKIP_LICENSE_CHECK` is removed, and two preloads (through
 * `BUN_OPTIONS`, so the daemon's task subprocess gets them too) send the
 * hardcoded Supabase origin to `providers/fake-supabase-auth.ts` and
 * `devintern.com` to `providers/fake-license.ts`. Every other HTTP(S) request
 * goes to a refusing recording proxy, which must see none. Session tokens are
 * fake and must appear in no output and in no file but the session file.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { releaseAll } from "../../helpers/tracker-forge-pr";
import { WorkerFixture } from "../../helpers/worker";
import type { WorkerInjectedTask } from "../../helpers/worker";
import type { EntitlementAnswer, FakeLicenseServer } from "../../providers/fake-license";
import { startFakeLicenseServer } from "../../providers/fake-license";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const cliTest = test.skipIf(!existsSync(cliPath));

const HOUR_MS = 60 * 60 * 1000;
/** `ENTITLEMENT_TOTAL_ATTEMPTS` (packages/license-check/src/index.ts). */
const TOTAL_ATTEMPTS = 3;

const PRELOADS = ["supabase-redirect-preload.cjs", "license-api-redirect-preload.cjs"]
  .map((name) => `--preload ${resolve(import.meta.dir, "../../helpers", name)}`)
  .join(" ");

const PAID: EntitlementAnswer = {
  kind: "verdict",
  body: { entitled: true, source: "team-automation", productName: "DevIntern Team" },
};

function pilot(endsAt: string): EntitlementAnswer {
  return {
    kind: "verdict",
    body: { entitled: true, source: "worker-trial", trial: { status: "active", endsAt } },
  };
}

function refusal(reason: string): EntitlementAnswer {
  return { kind: "verdict", body: { entitled: false, reason } };
}

interface Session {
  accessToken: string;
  refreshToken: string;
}

/** A signed-in workspace worker with its fake services. */
interface SignedIn {
  worker: WorkerFixture;
  license: FakeLicenseServer;
  auth: FakeSupabaseAuth;
  session: Session;
  /** `.auth-session.json`, where `devintern worker login` saves the session. */
  sessionPath: string;
  /** `license-cache.json`, next to the session file. */
  cachePath: string;
  /** Every token the test created; none may leak. */
  secrets: string[];
}

function newSession(secrets: string[], lifetimeSeconds = 3_600): Session {
  const session = {
    accessToken: fakeAccessToken("e2e-user", lifetimeSeconds),
    refreshToken: `e2e-refresh-${crypto.randomUUID()}`,
  };
  secrets.push(session.accessToken, session.refreshToken);
  return session;
}

/** Write the session file in the format `devintern worker login` saves. */
function storeSession(path: string, session: Session, expiresInSeconds = 3_600): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      ...session,
      expiresAt: Math.floor(Date.now() / 1000) + expiresInSeconds,
      user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
    }),
    { mode: 0o600 },
  );
}

async function withSignedInWorker(body: (context: SignedIn) => Promise<void>): Promise<void> {
  const secrets: string[] = [];
  let proxy: RecordingProxy | undefined;
  let license: FakeLicenseServer | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    // No LICENSE_KEY is ever set, so the key routes must stay unused.
    license = await startFakeLicenseServer("e2e-unused-license-key");
    const session = newSession(secrets);
    auth = new FakeSupabaseAuth(session.accessToken);
    worker = new WorkerFixture({ rootPrefix: "devintern-e2e-signed-in-" });
    await worker.prepare();
    delete worker.env.DEVINTERN_SKIP_LICENSE_CHECK;
    Object.assign(worker.env, proxyEnvironment(proxy.url), {
      BUN_OPTIONS: PRELOADS,
      E2E_SUPABASE_URL: auth.url,
      E2E_DEVINTERN_URL: license.websiteUrl,
    });
    const stateDir = join(worker.workspaceDir, "state", "code");
    const sessionPath = join(stateDir, ".auth-session.json");
    storeSession(sessionPath, session);
    const cachePath = join(stateDir, "license-cache.json");
    await body({ worker, license, auth, session, sessionPath, cachePath, secrets });
    expect(proxy.requests()).toEqual([]);
    expect(license.requests().filter((request) => !request.wellFormed)).toEqual([]);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["worker", async () => await worker?.dispose()],
      ["fake license server", async () => await license?.close()],
      ["fake Supabase auth", () => auth?.stop()],
      ["recording proxy", async () => await proxy?.close()],
    ],
    failure,
    secrets,
  );
  if (failure) throw failure;
}

/**
 * No token, raw or URL-encoded, is in the given output or in any fixture file
 * (worker logs, run records, the state database, task output) except the
 * session file itself.
 */
function expectNoTokenLeak({ worker, sessionPath, secrets }: SignedIn, ...output: string[]): void {
  const forms = secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  const leaks = (text: string) => forms.some((form) => text.includes(form));
  const files = readdirSync(worker.root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => path !== sessionPath);
  // Booleans and paths only, so a failure cannot print a token.
  expect([worker.logs, ...output].map(leaks)).not.toContain(true);
  expect(files.filter((path) => leaks(readFileSync(path, "latin1")))).toEqual([]);
}

/**
 * Queue a task with the gate off: `worker add` checks the license itself, which
 * would add requests to the log and refuse the accounts the daemon must refuse.
 */
async function enqueue(worker: WorkerFixture, title: string): Promise<WorkerInjectedTask> {
  worker.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
  try {
    return await worker.addTask({
      title,
      body: "Change the greeting to Hello, world! and run bun test.",
    });
  } finally {
    delete worker.env.DEVINTERN_SKIP_LICENSE_CHECK;
  }
}

/** Start the daemon, let it run `task` to a pushed branch, and stop it. */
async function expectWorkerRunsTask(context: SignedIn, task: WorkerInjectedTask): Promise<void> {
  const { worker } = context;
  const agentRunsBefore = worker.agentInvocations().length;
  worker.start();
  await worker.waitForReady();
  const { runs } = await worker.waitForSettled(task.id, 60_000);
  const branch = runs.at(-1)?.branch;
  expect(branch, worker.tail()).toBeTruthy();
  expect(await worker.remoteBranches()).toContain(branch!);
  expect(
    worker
      .agentInvocations()
      .slice(agentRunsBefore)
      .map((invocation) => invocation.mode),
  ).toEqual(["implement"]);
  expectNoTokenLeak(context);
  await worker.stop();
}

/**
 * Start the daemon and expect it to exit at the license gate: no agent run, no
 * new branch, and `task` left in the queue.
 *
 * The exit code is 1, not the 78 of a signed-out worker: a signed-in denial can
 * pass later, so a service manager keeps retrying.
 */
async function expectWorkerRefusesToStart(
  context: SignedIn,
  task: WorkerInjectedTask,
): Promise<void> {
  const { worker } = context;
  const branchesBefore = await worker.remoteBranches();
  const agentRunsBefore = worker.agentInvocations().length;
  worker.start();
  const deadline = Date.now() + 30_000;
  while (worker.exitStatus === undefined && Date.now() < deadline) await Bun.sleep(100);
  expect(worker.exitStatus, worker.tail()).toBe(1);
  // `stop` drains the output pipes of the exited process before the log is read.
  await worker.stop();
  expect(worker.logs).toContain("❌ License check failed");
  expect(worker.logs).not.toContain("The worker will not retry until this is fixed");
  expect(worker.logs).not.toContain("Draining injected tasks");
  expect(worker.agentInvocations()).toHaveLength(agentRunsBefore);
  expect(await worker.remoteBranches()).toEqual(branchesBefore);
  expect(worker.injectedTask(task.id)?.status).toBe("pending");
  expectNoTokenLeak(context);
}

/** `[status, trial=1]` per entitlement request, in arrival order. */
function checks(license: FakeLicenseServer): Array<[number, boolean | undefined]> {
  return license.requests().map((request) => [request.status, request.trial]);
}

function readCache(cachePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
}

/** A fresh cache from an earlier paid check, which a definitive answer must remove. */
function seedCache(cachePath: string): void {
  writeFileSync(
    cachePath,
    JSON.stringify({
      productKey: "devintern/code",
      automation: true,
      source: "entitlement",
      entitlementSource: "team-automation",
      checkedAt: new Date().toISOString(),
    }),
  );
}

/** Move the recorded check into the past; the clock is left alone. */
function ageCache(cachePath: string, hours: number): Record<string, unknown> {
  const aged = {
    ...readCache(cachePath),
    checkedAt: new Date(Date.now() - hours * HOUR_MS).toISOString(),
  };
  writeFileSync(cachePath, JSON.stringify(aged));
  return aged;
}

cliTest(
  "a signed-in paid entitlement starts the worker, runs the task, and is cached",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, session, cachePath } = context;
      license.answerCheck(session.accessToken, PAID);
      const task = await enqueue(worker, "Paid task");
      const startedAt = Date.now();
      await expectWorkerRunsTask(context, task);
      expect(worker.logs).toContain("✅ Entitlement confirmed via DevIntern Team.");
      const cached = readCache(cachePath);
      expect(cached).toMatchObject({
        productKey: "devintern/code",
        automation: true,
        source: "entitlement",
        entitlementSource: "team-automation",
      });
      expect(Date.parse(String(cached.checkedAt))).toBeGreaterThanOrEqual(startedAt);
      // One request per check: the daemon asks for a Pilot too, its task
      // subprocess (not a trial run) does not.
      expect(checks(license)).toEqual([
        [200, true],
        [200, false],
      ]);
    }),
  90_000,
);

cliTest(
  "an active Worker Pilot starts the worker and reports its end date",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, session, cachePath } = context;
      const endsAt = new Date(Date.now() + 72 * HOUR_MS).toISOString();
      license.answerCheck(session.accessToken, pilot(endsAt));
      seedCache(cachePath);
      const task = await enqueue(worker, "Pilot task");
      await expectWorkerRunsTask(context, task);
      expect(worker.logs).toContain(`⏳ Free Worker Pilot active until ${endsAt}.`);
      // A Pilot is never cached, so it gets no offline grace.
      expect(existsSync(cachePath)).toBe(false);
      // The task subprocess inherits the Pilot and asks for it too.
      expect(checks(license)).toEqual([
        [200, true],
        [200, true],
      ]);
    }),
  90_000,
);

cliTest.each([
  [
    "an active Worker Pilot whose end date has passed",
    pilot(new Date(Date.now() - HOUR_MS).toISOString()),
    "The license server returned an invalid or expired Worker Pilot response.",
    // This message carries no next step or docs link.
    false,
  ],
  [
    "an ended Worker Pilot",
    refusal("Worker Pilot has ended"),
    "Your free Worker Pilot is over and this account has no automation license. Set LICENSE_KEY in the workspace .env",
    true,
  ],
  [
    "an account that is not entitled",
    refusal("Account is suspended"),
    "This account has no automation license, and the license server did not grant a Worker Pilot (Account is suspended).",
    true,
  ],
])(
  "the worker refuses to start for %s",
  (_label, answer, message, linksDocs) =>
    withSignedInWorker(async (context) => {
      const { worker, license, session, cachePath } = context;
      license.answerCheck(session.accessToken, answer);
      seedCache(cachePath);
      const task = await enqueue(worker, "Denied task");
      await expectWorkerRefusesToStart(context, task);
      expect(worker.logs).toContain(message);
      if (linksDocs) {
        expect(worker.logs).toContain(
          "https://devintern.com/docs/code/worker#worker-pilot-and-licenses",
        );
      }
      expect(existsSync(cachePath)).toBe(false);
      expect(checks(license)).toEqual([[200, true]]);
    }),
  60_000,
);

cliTest(
  "a 401 from the license check is a rejected session, with no retries and no grace",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, auth, session, cachePath } = context;
      license.answerCheck(session.accessToken, { kind: "unauthorized" });
      seedCache(cachePath);
      const task = await enqueue(worker, "Rejected session task");
      await expectWorkerRefusesToStart(context, task);
      expect(worker.logs).toContain(
        "The license server rejected your session (HTTP 401: Invalid session). Sign in again: `devintern worker login",
      );
      expect(worker.logs).not.toContain("License entitlement check failed");
      expect(worker.logs).not.toContain("Using cached entitlement");
      expect(existsSync(cachePath)).toBe(false);
      expect(checks(license)).toEqual([[401, true]]);
      // The product tries one refresh before giving up; this fake refuses it.
      expect(auth.requests.filter((request) => request.path === "/auth/v1/token")).toHaveLength(1);
    }),
  60_000,
);

cliTest.each([
  ["answers 500", false, "HTTP 500"],
  ["refuses connections", true, "ECONNREFUSED"],
])(
  "when the license check %s, the cached entitlement starts the worker for 72 hours and no longer",
  (_label, refused, cause) =>
    withSignedInWorker(async (context) => {
      const { worker, license, session, cachePath } = context;
      // The product writes the cache itself, from a real entitled start.
      license.answerCheck(session.accessToken, PAID);
      await expectWorkerRunsTask(context, await enqueue(worker, "Online task"));
      if (refused) await license.answer("website", { kind: "refused" });
      else license.answerCheck(session.accessToken, { kind: "error", status: 500 });

      // Just inside the window.
      const inside = ageCache(cachePath, 71);
      license.reset();
      await expectWorkerRunsTask(context, await enqueue(worker, "Grace task"));
      expect(worker.logs).toContain(`License server unreachable (${cause}`);
      expect(worker.logs).toContain(
        `Using cached entitlement from ${String(inside.checkedAt).slice(0, 10)}; ` +
          "valid for up to 72 hours after the last successful check.",
      );
      // A grace start is not a successful check, so it does not extend the window.
      expect(readCache(cachePath)).toEqual(inside);
      // Two checks (daemon, then task subprocess), each retried to the bound.
      expect(license.requests()).toHaveLength(refused ? 0 : 2 * TOTAL_ATTEMPTS);

      // Just outside it.
      ageCache(cachePath, 73);
      license.reset();
      await expectWorkerRefusesToStart(context, await enqueue(worker, "Expired grace task"));
      expect(worker.logs).toContain(`License entitlement check failed: ${cause}`);
      expect(worker.logs).not.toContain("Using cached entitlement");
      expect(license.requests()).toHaveLength(refused ? 0 : TOTAL_ATTEMPTS);
    }),
  180_000,
);

cliTest(
  "an expired session is refreshed once, saved, and used for whoami and the license check",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, auth, sessionPath, secrets } = context;
      const expired = newSession(secrets, -60);
      const rotated = newSession(secrets);
      storeSession(sessionPath, expired, -60);
      auth.allowRefresh({ from: expired.refreshToken, ...rotated });
      license.answerCheck(rotated.accessToken, PAID);

      const whoami = await worker.runCli(["whoami"]);
      expect(whoami.exitCode, whoami.stderr).toBe(0);
      expect(whoami.stdout.trim()).toBe("Signed in as e2e@example.invalid");
      expectNoTokenLeak(context, whoami.stdout, whoami.stderr);
      const saved = JSON.parse(readFileSync(sessionPath, "utf8")) as Session;
      // Compared as booleans so a failure cannot print a token.
      expect(saved.accessToken === rotated.accessToken).toBe(true);
      expect(saved.refreshToken === rotated.refreshToken).toBe(true);

      await expectWorkerRunsTask(context, await enqueue(worker, "Refreshed session task"));
      // Every license request carried the new bearer (the fake rejects others).
      expect(checks(license)).toEqual([
        [200, true],
        [200, false],
      ]);
      // One refresh across whoami, the daemon, and its task subprocess.
      expect(auth.requests.filter((request) => request.path === "/auth/v1/token")).toEqual([
        { method: "POST", path: "/auth/v1/token", authorized: true },
      ]);
      expect(auth.requests.every((request) => request.authorized)).toBe(true);
    }),
  90_000,
);
