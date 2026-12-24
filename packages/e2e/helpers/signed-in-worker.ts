/**
 * A signed-in `devintern worker` with no `LICENSE_KEY`, on loopback fakes.
 *
 * `DEVINTERN_SKIP_LICENSE_CHECK` is removed, and two preloads (through
 * `BUN_OPTIONS`, so the daemon's task subprocess gets them too) send the
 * hardcoded Supabase origin to `providers/fake-supabase-auth.ts` and
 * `devintern.com` to `providers/fake-license.ts`. Every other HTTP(S) request
 * goes to a refusing recording proxy, which must see none. Session tokens are
 * fake and must appear in no output and in no file but the session file.
 */

import { expect } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { EntitlementAnswer, FakeLicenseServer } from "../providers/fake-license";
import { startFakeLicenseServer } from "../providers/fake-license";
import { FakeSupabaseAuth, fakeAccessToken } from "../providers/fake-supabase-auth";
import type { RecordingProxy } from "./recording-proxy";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import { releaseAll } from "./tracker-forge-pr";
import { WorkerFixture } from "./worker";
import type { WorkerFixtureOptions, WorkerInjectedTask } from "./worker";

const PRELOADS = ["supabase-redirect-preload.cjs", "license-api-redirect-preload.cjs"]
  .map((name) => `--preload ${resolve(import.meta.dir, name)}`)
  .join(" ");

export const PAID: EntitlementAnswer = {
  kind: "verdict",
  body: { entitled: true, source: "team-automation", productName: "DevIntern Team" },
};

export function pilot(endsAt: string): EntitlementAnswer {
  return {
    kind: "verdict",
    body: { entitled: true, source: "worker-trial", trial: { status: "active", endsAt } },
  };
}

export function refusal(reason: string): EntitlementAnswer {
  return { kind: "verdict", body: { entitled: false, reason } };
}

export interface Session {
  accessToken: string;
  refreshToken: string;
}

/** A signed-in workspace worker with its fake services. */
export interface SignedIn {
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

export function newSession(secrets: string[], lifetimeSeconds = 3_600): Session {
  const session = {
    accessToken: fakeAccessToken("e2e-user", lifetimeSeconds),
    refreshToken: `e2e-refresh-${crypto.randomUUID()}`,
  };
  secrets.push(session.accessToken, session.refreshToken);
  return session;
}

/** Write the session file in the format `devintern worker login` saves. */
export function storeSession(path: string, session: Session, expiresInSeconds = 3_600): void {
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

export async function withSignedInWorker(
  body: (context: SignedIn) => Promise<void>,
  options: WorkerFixtureOptions = {},
): Promise<void> {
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
    worker = new WorkerFixture({ rootPrefix: "devintern-e2e-signed-in-", ...options });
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
export function expectNoTokenLeak(
  { worker, sessionPath, secrets }: SignedIn,
  ...output: string[]
): void {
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
export async function enqueue(worker: WorkerFixture, title: string): Promise<WorkerInjectedTask> {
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
export async function expectWorkerRunsTask(
  context: SignedIn,
  task: WorkerInjectedTask,
): Promise<void> {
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
export async function expectWorkerRefusesToStart(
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
export function checks(license: FakeLicenseServer): Array<[number, boolean | undefined]> {
  return license.requests().map((request) => [request.status, request.trial]);
}
