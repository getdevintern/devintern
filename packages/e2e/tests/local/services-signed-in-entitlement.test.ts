/**
 * Proves what `devintern worker` does for a signed-in user with no
 * `LICENSE_KEY`: paid entitlement and Worker Pilot verdicts from
 * `GET /api/license/check`, the 72-hour offline grace cache, and the refresh of
 * an expired Supabase session.
 *
 * The fixture (fakes, preloads, stored session, leak checks) is
 * `helpers/signed-in-worker.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
  storeSession,
  withSignedInWorker,
} from "../../helpers/signed-in-worker";
import type { Session } from "../../helpers/signed-in-worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const HOUR_MS = 60 * 60 * 1000;
/** `ENTITLEMENT_TOTAL_ATTEMPTS` (packages/license-check/src/index.ts). */
const TOTAL_ATTEMPTS = 3;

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
