/**
 * Proves what `devintern worker` does for a signed-in user with no
 * `LICENSE_KEY`: paid entitlement and Worker Pilot verdicts from
 * `GET /api/license/check`, the 72-hour offline grace cache, and the refresh of
 * an expired Supabase session, including servers that accept a request and
 * never answer it.
 *
 * The fixture (fakes, preloads, stored session, leak checks) is
 * `helpers/signed-in-worker.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { FixtureWorkspace, cliPath } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand } from "../../helpers/process";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { filesWithSecrets } from "../../helpers/secret-scan";
import {
  PAID,
  checks,
  enqueue,
  expectNoTokenLeak,
  expectWorkerRefusesToStart,
  expectWorkerRunsTask,
  newSession,
  pilot,
  refusal,
  storeSession,
  withSignedInWorker,
} from "../../helpers/signed-in-worker";
import type { Session } from "../../helpers/signed-in-worker";
import { releaseAll } from "../../helpers/tracker-forge-pr";
import type { FakeLicenseServer } from "../../providers/fake-license";
import { startFakeLicenseServer } from "../../providers/fake-license";
import { FakeSupabaseAuth } from "../../providers/fake-supabase-auth";

const cliTest = test.skipIf(!existsSync(cliPath));

const HOUR_MS = 60 * 60 * 1000;
/** `ENTITLEMENT_TOTAL_ATTEMPTS` (packages/license-check/src/index.ts). */
const TOTAL_ATTEMPTS = 3;

/** `AUTOMATION_ACCESS_EXIT_CODE` (packages/code/src/lib/worker/usage-limit-protocol.ts). */
const AUTOMATION_ACCESS_EXIT_CODE = 77;

const SIGNED_IN_PRELOADS = [
  "supabase-redirect-preload.cjs",
  "license-api-redirect-preload.cjs",
].map((name) => resolve(import.meta.dir, "../../helpers", name));

interface SignedInRun {
  run: FixtureWorkspace;
  license: FakeLicenseServer;
  auth: FakeSupabaseAuth;
  sessionPath: string;
  secrets: string[];
}

const TIMEOUT_PRELOAD = resolve(import.meta.dir, "../../helpers/request-timeout-preload.cjs");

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

cliTest(
  "when the license check never answers, the cached entitlement starts the worker and runs the task",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, session, cachePath } = context;
      // Six stalled requests of 15 s each would take 90 s; each gets 2 s here.
      worker.env.BUN_OPTIONS += ` --preload ${TIMEOUT_PRELOAD}`;
      worker.env.E2E_REQUEST_TIMEOUT_MS = "2000";
      license.answerCheck(session.accessToken, { kind: "stall" });
      seedCache(cachePath);
      const cached = ageCache(cachePath, 71);
      await expectWorkerRunsTask(context, await enqueue(worker, "Stalled check task"));
      expect(worker.logs).toContain(
        "License server unreachable (Request to https://devintern.com timed out",
      );
      expect(worker.logs).toContain(
        `Using cached entitlement from ${String(cached.checkedAt).slice(0, 10)}; `,
      );
      expect(readCache(cachePath)).toEqual(cached);
      // Two checks (daemon, then task subprocess), each retried to the bound.
      expect(checks(license)).toEqual([
        ...Array.from({ length: TOTAL_ATTEMPTS }, (): [number, boolean] => [0, true]),
        ...Array.from({ length: TOTAL_ATTEMPTS }, (): [number, boolean] => [0, false]),
      ]);
    }),
  150_000,
);

/** One-shot task run by a signed-in user with no `LICENSE_KEY`, on the same fakes. */
async function withSignedInTaskRun(body: (context: SignedInRun) => Promise<void>): Promise<void> {
  const secrets: string[] = [];
  let proxy: RecordingProxy | undefined;
  let license: FakeLicenseServer | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let run: FixtureWorkspace | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    license = await startFakeLicenseServer("e2e-unused-license-key");
    auth = new FakeSupabaseAuth(newSession(secrets).accessToken);
    run = new FixtureWorkspace();
    const remote = join(run.root, "remote.git");
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, "test-token", {});
    delete run.env.DEVINTERN_SKIP_LICENSE_CHECK;
    Object.assign(run.env, proxyEnvironment(proxy.url), {
      E2E_SUPABASE_URL: auth.url,
      E2E_DEVINTERN_URL: license.websiteUrl,
    });
    const sessionPath = join(
      run.env.DEVINTERN_WORKSPACE_DIR,
      "state",
      "code",
      ".auth-session.json",
    );
    await body({ run, license, auth, sessionPath, secrets });
    expect(proxy.requests()).toEqual([]);
    expect(license.requests().filter((request) => !request.wellFormed)).toEqual([]);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["fixture workspace", () => run?.dispose()],
      ["fake license server", async () => await license?.close()],
      ["fake Supabase auth", () => auth?.stop()],
      ["recording proxy", async () => await proxy?.close()],
    ],
    failure,
    secrets,
  );
  if (failure) throw failure;
}

cliTest(
  "a token refresh that never answers ends the task run without signing the user out",
  () =>
    withSignedInTaskRun(async ({ run, license, auth, sessionPath, secrets }) => {
      const expired = newSession(secrets, -60);
      const rotated = newSession(secrets);
      storeSession(sessionPath, expired, -60);
      const stored = readFileSync(sessionPath, "utf8");
      auth.allowRefresh({ from: expired.refreshToken, ...rotated });
      auth.stallRefresh(true);
      license.answerCheck(rotated.accessToken, PAID);
      const bunArgs = SIGNED_IN_PRELOADS.flatMap((path) => ["--preload", path]);
      // Booleans only, so a failure cannot print a token.
      const leaks = (text: string) =>
        secrets.some((s) => text.includes(s) || text.includes(encodeURIComponent(s)));

      // supabase-js tries the refresh twice, 15 s each, so this takes over 30 s.
      const result = await run.runTask({ bunArgs });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(leaks(output)).toBe(false);
      expect(result.exitCode, output).toBe(AUTOMATION_ACCESS_EXIT_CODE);
      expect(result.stderr).toContain("Could not reach the sign-in server (Request to ");
      expect(result.stderr).toContain("timed out after 15 seconds");
      expect(output).not.toMatch(/not signed in|sign in again|devintern (worker )?login/i);
      // The requests arrived, each with the stored refresh token.
      const refreshes = () => auth.requests.filter((request) => request.path === "/auth/v1/token");
      expect(refreshes().length).toBeGreaterThan(0);
      expect(refreshes().every((request) => request.authorized)).toBe(true);
      expect(readFileSync(sessionPath, "utf8") === stored).toBe(true);
      expect(license.requests()).toEqual([]);
      expect(run.agentInvocations()).toEqual([]);

      auth.stallRefresh(false);
      const recovered = await run.runTask({ bunArgs });
      const recoveredOutput = `${recovered.stdout}\n${recovered.stderr}`;
      expect(leaks(recoveredOutput)).toBe(false);
      expect(recovered.exitCode, recoveredOutput).toBe(0);
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
      expect(await run.remoteSha(run.head)).toBeDefined();
      const saved = JSON.parse(readFileSync(sessionPath, "utf8")) as Session;
      expect(saved.accessToken === rotated.accessToken).toBe(true);
      expect(saved.refreshToken === rotated.refreshToken).toBe(true);
      expect(filesWithSecrets(run.root, secrets)).toEqual([relative(run.root, sessionPath)]);
    }),
  AGENT_TEST_TIMEOUT_MS,
);
