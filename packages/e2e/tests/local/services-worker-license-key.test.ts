/**
 * Proves what `devintern worker` does with a `LICENSE_KEY` when nobody is
 * signed in: a granted Solo or Team key starts the worker, runs a task to a
 * pushed branch, and shows up as a licensed state in `worker doctor`; a revoked
 * or unknown key stops it before any work; and a key revoked while it runs
 * pauses new pickup at the periodic access check while in-flight work
 * finishes, with pickup resuming once the key is granted again. One-shot task
 * runs with a key are in `services-license-key.test.ts`; the signed-in worker
 * is in `services-signed-in-entitlement.test.ts`.
 *
 * The key lives only in the workspace `.env` (never in the process
 * environment), as the docs tell users to set it. `DEVINTERN_SKIP_LICENSE_CHECK`
 * is removed, and a preload (through `BUN_OPTIONS`, so the daemon's task
 * subprocess gets it too) sends `api.polar.sh` and `devintern.com` to
 * `providers/fake-license.ts`. Every other HTTP(S) request goes to a refusing
 * recording proxy, which must see none. The key is a fake value that must
 * appear in no output and in no file but the `.env` itself.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { enqueue } from "../../helpers/signed-in-worker";
import { releaseAll } from "../../helpers/tracker-forge-pr";
import { WorkerFixture } from "../../helpers/worker";
import type { FakeLicenseServer, LicenseAnswer } from "../../providers/fake-license";
import {
  SOLO_BENEFIT_ID,
  TEAM_BENEFIT_ID,
  startFakeLicenseServer,
} from "../../providers/fake-license";

const cliTest = test.skipIf(!existsSync(cliPath));

/** `WORKER_CONFIG_EXIT_CODE` (packages/code/src/lib/worker/startup.ts): do not restart. */
const PERMANENT_STARTUP_EXIT_CODE = 78;

/** `+`, `/`, and `=` make the URL-encoded form differ from the raw one. */
const LICENSE_KEY = "E2E+FAKE/WORKER=KEY-not-a-real-key-0000";

const REDIRECT = `--preload ${resolve(import.meta.dir, "../../helpers/license-api-redirect-preload.cjs")}`;
const FAST_ACCESS_CHECK = [
  "--preload",
  resolve(import.meta.dir, "../../helpers/fast-access-check-tick-preload.cjs"),
];

const SOLO: LicenseAnswer = { kind: "granted", benefitId: SOLO_BENEFIT_ID };
const REVOKED: LicenseAnswer = { kind: "revoked" };

interface KeyedWorker {
  worker: WorkerFixture;
  license: FakeLicenseServer;
  envPath: string;
}

/** A worker whose workspace `.env` holds the key, on fake license services. */
async function withKeyedWorker(
  daemonBunArgs: string[],
  body: (context: KeyedWorker) => Promise<void>,
): Promise<void> {
  let proxy: RecordingProxy | undefined;
  let license: FakeLicenseServer | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    license = await startFakeLicenseServer(LICENSE_KEY);
    worker = new WorkerFixture({ rootPrefix: "devintern-e2e-license-key-", daemonBunArgs });
    await worker.prepare();
    delete worker.env.DEVINTERN_SKIP_LICENSE_CHECK;
    Object.assign(worker.env, proxyEnvironment(proxy.url), {
      BUN_OPTIONS: REDIRECT,
      E2E_POLAR_API_URL: license.polarUrl,
      E2E_DEVINTERN_URL: license.websiteUrl,
    });
    // The key comes from the workspace .env, not from the process environment.
    expect(worker.env.LICENSE_KEY).toBeUndefined();
    const envPath = join(worker.workspaceDir, ".env");
    writeFileSync(envPath, `LICENSE_KEY=${LICENSE_KEY}\n`, { mode: 0o600 });
    await body({ worker, license, envPath });
    // Both license hosts are redirected, so nothing else may be contacted.
    expect(proxy.requests()).toEqual([]);
    expect(license.requests().filter((request) => !request.wellFormed)).toEqual([]);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["worker", async () => await worker?.dispose()],
      ["fake license server", async () => await license?.close()],
      ["recording proxy", async () => await proxy?.close()],
    ],
    failure,
    [LICENSE_KEY],
  );
  if (failure) throw failure;
}

/** The key, raw or URL-encoded, is in no output and in no file but the `.env`. */
function expectKeyNotLeaked({ worker, envPath }: KeyedWorker, ...output: string[]): void {
  const forms = [LICENSE_KEY, encodeURIComponent(LICENSE_KEY)];
  const leaks = (text: string) => forms.some((form) => text.includes(form));
  const files = readdirSync(worker.root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => path !== envPath);
  // Booleans and paths only, so a failure cannot print the key.
  expect([worker.logs, ...output].map(leaks)).not.toContain(true);
  expect(files.filter((path) => leaks(readFileSync(path, "latin1")))).toEqual([]);
}

/** Wait for the daemon to exit by itself (the license gate), without stopping it. */
async function waitForExit(worker: WorkerFixture): Promise<number> {
  const deadline = Date.now() + 30_000;
  while (worker.exitStatus === undefined && Date.now() < deadline) await Bun.sleep(100);
  expect(worker.exitStatus, worker.tail()).toBeDefined();
  // `stop` drains the output pipes of the exited process before the log is read.
  await worker.stop();
  return worker.exitStatus!;
}

cliTest.each([
  ["Solo", SOLO_BENEFIT_ID, "Solo license"],
  ["Team/Business", TEAM_BENEFIT_ID, "Team/Business license"],
])(
  "a granted %s LICENSE_KEY in the workspace .env starts a signed-out worker and runs the task",
  (_plan, benefitId, sku) =>
    withKeyedWorker([], async (context) => {
      const { worker, license } = context;
      await license.answer("polar", { kind: "granted", benefitId });
      const task = await enqueue(worker, "Keyed task");

      const doctor = await worker.runCli(["worker", "doctor", "--json"]);
      expect(doctor.exitCode, `${doctor.stdout}\n${doctor.stderr}`).toBe(0);
      const entitlement = (
        JSON.parse(doctor.stdout) as { checks: Array<Record<string, unknown>> }
      ).checks.find((check) => check.name === "entitlement");
      expect(entitlement, doctor.stdout).toMatchObject({ status: "pass" });
      expect(JSON.stringify(entitlement)).toContain(`LICENSE_KEY (${sku})`);
      expect(doctor.stdout).not.toContain("Worker Pilot");
      expectKeyNotLeaked(context, doctor.stdout, doctor.stderr);

      worker.start();
      await worker.waitForReady();
      const { runs } = await worker.waitForSettled(task.id, 60_000);
      const branch = runs.at(-1)?.branch;
      expect(branch, worker.tail()).toBeTruthy();
      expect(await worker.remoteBranches()).toContain(branch!);
      expect(worker.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
      expect(worker.logs).toContain("✅ License key is valid.");
      expect(worker.logs).not.toContain("Worker Pilot");
      await worker.stop();

      // Only Polar was asked, and every request carried exactly the key.
      const requests = license.requests();
      expect(requests.length).toBeGreaterThanOrEqual(3);
      expect(requests.map((request) => `${request.service} ${request.status}`)).toEqual(
        requests.map(() => "polar 200"),
      );
      expectKeyNotLeaked(context);
    }),
  120_000,
);

cliTest.each([
  ["revoked", REVOKED satisfies LicenseAnswer, 200],
  ["unknown (404)", { kind: "not-found" } satisfies LicenseAnswer, 404],
])(
  "a %s LICENSE_KEY keeps the worker from starting: no agent, no branch",
  (_label, answer, status) =>
    withKeyedWorker([], async (context) => {
      const { worker, license } = context;
      await license.answer("polar", answer);
      const task = await enqueue(worker, "Refused task");
      const branches = await worker.remoteBranches();

      worker.start();
      const exitCode = await waitForExit(worker);

      // A bad key needs the user, so the exit tells a service manager not to retry.
      expect(exitCode, worker.tail()).toBe(PERMANENT_STARTUP_EXIT_CODE);
      expect(worker.logs).toContain("❌ License check failed");
      expect(worker.logs).toContain("LICENSE_KEY is invalid or revoked.");
      expect(worker.logs).toContain(
        "https://devintern.com/docs/code/worker#worker-pilot-and-licenses",
      );
      expect(worker.logs).toContain("Set LICENSE_KEY in the workspace .env");
      expect(worker.logs).toContain("The worker will not retry until this is fixed");
      expect(worker.logs).not.toContain("Draining injected tasks");
      expect(worker.agentInvocations()).toEqual([]);
      expect(await worker.remoteBranches()).toEqual(branches);
      expect(worker.injectedTask(task.id)?.status).toBe("pending");
      // A verdict from Polar is final: devintern.com is not asked.
      expect(license.requests().map((request) => `${request.service} ${request.status}`)).toEqual([
        `polar ${status}`,
      ]);
      expectKeyNotLeaked(context);
    }),
  60_000,
);

cliTest(
  "a LICENSE_KEY revoked while the worker runs pauses new pickup, lets in-flight work finish, and resumes when granted again",
  () =>
    withKeyedWorker(FAST_ACCESS_CHECK, async (context) => {
      const { worker, license } = context;
      await license.answer("polar", SOLO);
      // The agent holds the first task in flight until the test opens the gate.
      const gate = join(worker.root, "agent-gate");
      worker.env.E2E_AGENT_GATE = gate;
      const first = await enqueue(worker, "In-flight task");
      worker.start();
      await worker.waitForReady();
      await worker.waitFor(
        "the first task to reach the agent",
        () => (worker.agentInvocations().length === 1 ? true : undefined),
        60_000,
      );

      await license.answer("polar", REVOKED);
      await worker.waitForOutput(
        /In-flight work may finish; no new work will be acquired\./,
        20_000,
        "the access pause",
      );
      expect(worker.logs).toContain(
        "⚠️  Automation access paused: LICENSE_KEY is invalid or revoked.",
      );

      // A task queued while paused stays queued across several drain intervals
      // and further rechecks, while the first is still in flight.
      const second = await enqueue(worker, "Task queued while revoked");
      const asked = license.requests().length;
      await worker.waitFor(
        "two more access rechecks while paused",
        () => (license.requests().length >= asked + 2 ? true : undefined),
        20_000,
      );
      expect(worker.running, worker.tail()).toBe(true);
      expect(worker.injectedTask(second.id)?.status).toBe("pending");
      expect(worker.agentInvocations()).toHaveLength(1);
      // A repeated denial neither pauses again nor exits.
      expect(worker.logs.split("Automation access paused")).toHaveLength(2);

      // The in-flight task finishes and delivers although the key is revoked.
      writeFileSync(gate, "");
      const { runs } = await worker.waitForSettled(first.id, 60_000);
      expect(await worker.remoteBranches()).toContain(runs.at(-1)!.branch!);
      // Settling the first task did not hand the paused worker the second.
      await Bun.sleep(3_000);
      expect(worker.injectedTask(second.id)?.status).toBe("pending");
      expect(worker.agentInvocations()).toHaveLength(1);

      // Granting the key again resumes pickup without a restart.
      await license.answer("polar", SOLO);
      await worker.waitForOutput(
        /✅ Automation access restored; worker acquisition resumed\./,
        20_000,
        "access restored",
      );
      const resumed = await worker.waitForSettled(second.id, 60_000);
      expect(await worker.remoteBranches()).toContain(resumed.runs.at(-1)!.branch!);
      expect(worker.agentInvocations()).toHaveLength(2);
      await worker.stop();
      expectKeyNotLeaked(context);
    }),
  240_000,
);
