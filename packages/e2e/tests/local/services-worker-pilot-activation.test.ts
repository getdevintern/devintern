/**
 * Proves how a signed-in `devintern worker` with no `LICENSE_KEY` changes
 * entitlement state: it activates an `available` Worker Pilot once it is ready
 * (`POST /api/license/trial`), refreshes its session when the license check
 * answers 401, and pauses when access is lost while it runs.
 *
 * The fixture (fakes, preloads, stored session, leak checks) is
 * `helpers/signed-in-worker.ts`.
 */

import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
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
  withSignedInWorker,
} from "../../helpers/signed-in-worker";
import type { Session, SignedIn } from "../../helpers/signed-in-worker";
import type { EntitlementAnswer, FakeLicenseServer } from "../../providers/fake-license";

const cliTest = test.skipIf(!existsSync(cliPath));

const HOUR_MS = 60 * 60 * 1000;

const AVAILABLE_PILOT: EntitlementAnswer = {
  kind: "verdict",
  body: { entitled: true, source: "worker-trial", trial: { status: "available" } },
};

const FAST_ACCESS_CHECK = [
  "--preload",
  resolve(import.meta.dir, "../../helpers/fast-access-check-tick-preload.cjs"),
];

/** The stored `worker_access` notifications, oldest first. */
function accessNotices({ worker }: SignedIn): Array<{ title: string; resolved: boolean }> {
  const db = new Database(worker.dbPath, { readonly: true });
  try {
    return db
      .query<{ title: string; resolved_at: number | null }, []>(
        "SELECT title, resolved_at FROM notifications WHERE kind = 'worker_access' ORDER BY id",
      )
      .all()
      .map((row) => ({ title: row.title, resolved: row.resolved_at !== null }));
  } finally {
    db.close();
  }
}

/** `METHOD path status` per license request, in arrival order. */
function routes(license: FakeLicenseServer): string[] {
  return license.requests().map((r) => `${r.method} ${r.path} ${r.status}`);
}

cliTest(
  "an available Worker Pilot is activated once, after the worker is ready, then runs the task",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, session } = context;
      const endsAt = new Date(Date.now() + 14 * 24 * HOUR_MS).toISOString();
      license.answerCheck(session.accessToken, AVAILABLE_PILOT);
      const atActivation: Array<{ locked: boolean; agentRuns: number }> = [];
      license.answerTrial({ kind: "activated", endsAt }, () => {
        atActivation.push({
          locked: existsSync(worker.lockFile),
          agentRuns: worker.agentInvocations().length,
        });
      });
      const task = await enqueue(worker, "First Pilot task");

      await expectWorkerRunsTask(context, task);

      // The activation came after lock acquisition and before any work.
      expect(atActivation).toEqual([{ locked: true, agentRuns: 0 }]);
      const logged = [
        "⏳ Free Worker Pilot available; it starts after the worker is ready.",
        `⏳ Free Worker Pilot active until ${endsAt}.`,
        "Draining injected tasks",
      ].map((line) => worker.logs.indexOf(line));
      expect(logged, worker.tail()).not.toContain(-1);
      expect(logged).toEqual([...logged].sort((a, b) => a - b));
      // One activation; the task subprocess then finds the Pilot active.
      expect(routes(license)).toEqual([
        "GET /api/license/check 200",
        "POST /api/license/trial 200",
        "GET /api/license/check 200",
      ]);
    }),
  90_000,
);

cliTest(
  "a Worker Pilot close to its end stores one notification, also across a restart",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, session } = context;
      const endsAt = new Date(Date.now() + 48 * HOUR_MS).toISOString();
      license.answerCheck(session.accessToken, pilot(endsAt));

      for (const title of ["First Pilot task", "Task after a restart"]) {
        const task = await enqueue(worker, title);
        worker.start();
        await worker.waitForReady();
        await worker.waitForSettled(task.id, 60_000);
        await worker.stop();
      }

      expect(accessNotices(context)).toEqual([
        { title: expect.stringMatching(/^Your Worker Pilot ends in 2 days \(/), resolved: false },
      ]);
    }),
  180_000,
);

cliTest.each([
  // A 409 is a verdict; a 500 is retried twice before the worker gives up.
  [409, "Pilot could not be started", 1],
  [500, "Fake outage", 3],
])(
  "a Worker Pilot activation answering %i stops the worker before any work",
  (status, reason, attempts) =>
    withSignedInWorker(async (context) => {
      const { worker, license, session, cachePath } = context;
      license.answerCheck(session.accessToken, AVAILABLE_PILOT);
      license.answerTrial({ kind: "error", status, reason });
      const task = await enqueue(worker, "Unstarted Pilot task");

      await expectWorkerRefusesToStart(context, task);

      expect(worker.logs).toContain(
        `Could not start the free Worker Pilot (HTTP ${status}: ${reason}).`,
      );
      expect(existsSync(cachePath)).toBe(false);
      expect(routes(license)).toEqual([
        "GET /api/license/check 200",
        ...Array<string>(attempts).fill(`POST /api/license/trial ${status}`),
      ]);
    }),
  60_000,
);

cliTest(
  "a 401 from the license check refreshes the session once and retries with the new token",
  () =>
    withSignedInWorker(async (context) => {
      const { worker, license, auth, session, sessionPath, secrets } = context;
      const rotated = newSession(secrets);
      auth.allowRefresh({ from: session.refreshToken, ...rotated });
      // The stored token is unexpired and Supabase accepts it, but the license
      // server only accepts the rotated one, so the old bearer gets a 401.
      license.answerCheck(rotated.accessToken, PAID);
      const task = await enqueue(worker, "Retried check task");

      await expectWorkerRunsTask(context, task);

      expect(worker.logs).toContain("✅ Entitlement confirmed via DevIntern Team.");
      expect(worker.logs).not.toContain("The license server rejected your session");
      // Old token, then the daemon's retry, then the task subprocess.
      expect(checks(license)).toEqual([
        [401, true],
        [200, true],
        [200, false],
      ]);
      expect(license.requests().map((r) => r.wellFormed)).toEqual([false, true, true]);
      expect(auth.requests.filter((r) => r.path === "/auth/v1/token")).toEqual([
        { method: "POST", path: "/auth/v1/token", authorized: true },
      ]);
      const saved = JSON.parse(readFileSync(sessionPath, "utf8")) as Session;
      // Compared as booleans so a failure cannot print a token.
      expect(saved.accessToken === rotated.accessToken).toBe(true);
      expect(saved.refreshToken === rotated.refreshToken).toBe(true);
      // The fixture rejects malformed requests at teardown; the 401 was intended.
      license.reset();
    }),
  90_000,
);

cliTest(
  "access lost while the worker runs pauses new work until a later check restores it",
  () =>
    withSignedInWorker(
      async (context) => {
        const { worker, license, session, cachePath } = context;
        license.answerCheck(session.accessToken, PAID);
        const before = await enqueue(worker, "Entitled task");
        worker.start();
        await worker.waitForReady();
        await worker.waitForSettled(before.id, 60_000);
        expect(existsSync(cachePath)).toBe(true);

        license.answerCheck(session.accessToken, refusal("Subscription canceled"));
        await worker.waitForOutput(
          /In-flight work may finish; no new work will be acquired\./,
          20_000,
          "the access pause",
        );
        expect(worker.logs).toContain(
          "⚠️  Automation access paused: This account has no automation license, " +
            "and the license server did not grant a Worker Pilot (Subscription canceled).",
        );
        expect(existsSync(cachePath)).toBe(false);
        // This denial is retryable, so the notice waits for the next check to deny too.
        await worker.waitFor(
          "the paused notice",
          () => (accessNotices(context).length > 0 ? true : undefined),
          20_000,
        );
        expect(accessNotices(context)).toEqual([
          { title: "The worker is not taking new work", resolved: false },
        ]);

        const agentRuns = worker.agentInvocations().length;
        const branches = await worker.remoteBranches();
        const after = await enqueue(worker, "Task queued after the refusal");
        license.reset();
        // Two more daemon rechecks (`trial`) span several of the 1 s drain intervals.
        await worker.waitFor(
          "two daemon rechecks while paused",
          () => (checks(license).filter(([, trial]) => trial).length >= 2 ? true : undefined),
          20_000,
        );
        expect(worker.running, worker.tail()).toBe(true);
        // A started task subprocess would have checked the license without `trial`.
        expect(checks(license).filter(([, trial]) => !trial)).toEqual([]);
        expect(worker.injectedTask(after.id)?.status).toBe("pending");
        expect(worker.agentInvocations()).toHaveLength(agentRuns);
        expect(await worker.remoteBranches()).toEqual(branches);
        // A repeated denial neither pauses again nor exits.
        expect(worker.logs.split("Automation access paused")).toHaveLength(2);

        // The same queued task runs once access is back: only the pause held it.
        license.answerCheck(session.accessToken, PAID);
        await worker.waitForOutput(
          /✅ Automation access restored; worker acquisition resumed\./,
          20_000,
          "access restored",
        );
        const { runs } = await worker.waitForSettled(after.id, 60_000);
        expect(accessNotices(context)).toEqual([
          { title: "The worker is not taking new work", resolved: true },
        ]);
        expect(await worker.remoteBranches()).toContain(runs.at(-1)!.branch!);
        expect(worker.agentInvocations()).toHaveLength(agentRuns + 1);
        await worker.stop();
        expectNoTokenLeak(context);
      },
      { daemonBunArgs: FAST_ACCESS_CHECK },
    ),
  180_000,
);
