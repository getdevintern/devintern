/**
 * The Sentry integration token goes through the relay's `sentry-oauth-refresh`
 * action while a real `devintern worker` polls an error monitor, fully offline.
 * The monitor has no `SENTRY_AUTH_TOKEN`; it uses the installation seeded in
 * `credentials/sentry.json`. Proven here:
 *
 * - rotation: a token inside the ten-minute margin is refreshed once, the new
 *   bearer is the one Sentry sees, the pair is stored (0600), and the next poll
 *   does not refresh again;
 * - dead grant: `reauth_required` marks the installation `needsReauth` with
 *   `recoveryCheckedAt`, Sentry is not called, the log names the reconnect
 *   command, and polls inside the 15-minute window ask nothing; a 5xx while the
 *   old token is still valid keeps using it and marks nothing;
 * - recovery: a dead installation whose last check is older than 15 minutes is
 *   refreshed once and cleared; one checked a minute ago is left alone.
 *
 * See `helpers/sentry-refresh-worker.ts` for the fakes.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readSentryInstallationDetails, tokenDigest } from "../../helpers/sentry-installation";
import {
  INSTALLATION_ID,
  newTokenPair,
  SentryRefreshRig,
} from "../../helpers/sentry-refresh-worker";
import { cliPath } from "../../helpers/worker";

const MINUTE = 60_000;
/** The acquirer waits 5s before a requested poll; the pause adds slack for a slow host. */
const POLL_SETTLE_MS = 9_000;

async function withRig(body: (rig: SentryRefreshRig) => Promise<void>): Promise<void> {
  const rig = new SentryRefreshRig();
  let failure: unknown;
  try {
    await body(rig);
  } catch (error) {
    failure = error;
  }
  try {
    await rig.release();
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
}

const stored = (rig: SentryRefreshRig) =>
  readSentryInstallationDetails(rig.worker.workspaceDir, INSTALLATION_ID);

function expectOneRefresh(rig: SentryRefreshRig): void {
  // Exactly these fields: the client secret stays on the relay.
  expect(rig.refreshes, rig.diagnostics).toEqual([
    {
      action: "sentry-oauth-refresh",
      refreshToken: rig.oldRefreshToken,
      installationId: INSTALLATION_ID,
    },
  ]);
}

test.skipIf(!existsSync(cliPath))(
  "a Sentry token inside the refresh margin is rotated once through the relay and the new bearer polls Sentry",
  async () => {
    await withRig(async (rig) => {
      const pair = newTokenPair();
      rig.answerWith(pair, pair);
      const seededExpiry = Date.now() + 2 * MINUTE;
      await rig.startUp({ expiresAt: seededExpiry });
      await rig.worker.waitFor("the startup poll", () =>
        rig.sentry.issueReadCount >= 1 ? true : undefined,
      );

      expectOneRefresh(rig);
      expect(rig.sentry.receivedBearer(pair.accessToken), rig.diagnostics).toBe(true);
      expect(rig.sentry.receivedBearer(rig.oldAccessToken), rig.diagnostics).toBe(false);
      const after = stored(rig);
      expect(after.accessTokenDigest === tokenDigest(pair.accessToken), "new access token").toBe(
        true,
      );
      expect(after.refreshTokenDigest === tokenDigest(pair.refreshToken), "new refresh token").toBe(
        true,
      );
      expect(after.expiresAt).toBe(pair.expiresAt);
      expect(after.expiresAt).toBeGreaterThan(seededExpiry);
      expect(after.needsReauth).toBe(false);
      expect(after.fileMode).toBe(0o600);

      // A second poll inside the margin reuses the stored token.
      const reads = rig.sentry.issueReadCount;
      await rig.requestPoll();
      await rig.worker.waitFor(
        "the second poll",
        () => (rig.sentry.issueReadCount > reads ? true : undefined),
        30_000,
      );
      expect(rig.refreshes, rig.diagnostics).toHaveLength(1);
      expect(rig.sentry.receivedBearer(rig.oldAccessToken)).toBe(false);
      rig.expectContained();
      expect(rig.worker.running).toBe(true);
    });
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "a dead grant is stored as needing re-authorization, Sentry is not called, and polls in the recovery window ask nothing",
  async () => {
    await withRig(async (rig) => {
      rig.answer = { status: 400, body: { error: "reauth_required" } };
      const before = Date.now();
      await rig.startUp({ expiresAt: before + 2 * MINUTE });
      await rig.worker.waitForOutput(
        /devintern worker connect sentry --org e2e-org/,
        30_000,
        "the reconnect hint",
      );

      expectOneRefresh(rig);
      const dead = stored(rig);
      expect(dead.needsReauth).toBe(true);
      expect(dead.hasRecoveryCheckedAt).toBe(true);
      expect(dead.recoveryCheckedAt).toBeGreaterThanOrEqual(before);
      // The old tokens stay; no read used the expiring one.
      expect(dead.accessTokenDigest === tokenDigest(rig.oldAccessToken)).toBe(true);
      expect(rig.sentry.issueListRequests, rig.diagnostics).toEqual([]);
      expect(rig.sentry.receivedBearer(rig.oldAccessToken)).toBe(false);
      expect(rig.worker.logs).toContain("authentication failed");

      await rig.requestPoll();
      await Bun.sleep(POLL_SETTLE_MS);
      expect(rig.refreshes, rig.diagnostics).toHaveLength(1);
      expect(stored(rig).recoveryCheckedAt).toBe(dead.recoveryCheckedAt);
      expect(rig.sentry.issueListRequests, rig.diagnostics).toEqual([]);
      rig.expectContained();
      expect(rig.worker.running).toBe(true);
    });
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "a relay outage while the old token is still valid keeps using it and does not mark the grant dead",
  async () => {
    await withRig(async (rig) => {
      rig.answer = { status: 503, body: { error: "relay_unavailable" } };
      await rig.startUp({ expiresAt: Date.now() + 5 * MINUTE });
      await rig.worker.waitFor("the startup poll", () =>
        rig.sentry.issueReadCount >= 1 ? true : undefined,
      );

      expectOneRefresh(rig);
      expect(rig.sentry.receivedBearer(rig.oldAccessToken), rig.diagnostics).toBe(true);
      const after = stored(rig);
      expect(after.needsReauth).toBe(false);
      expect(after.hasRecoveryCheckedAt).toBe(false);
      expect(after.accessTokenDigest === tokenDigest(rig.oldAccessToken)).toBe(true);
      expect(after.refreshTokenDigest === tokenDigest(rig.oldRefreshToken)).toBe(true);
      expect(rig.worker.logs).not.toContain("devintern worker connect sentry");
      rig.expectContained();
    });
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "a dead grant whose last recovery check is over 15 minutes old is refreshed once and recovers",
  async () => {
    await withRig(async (rig) => {
      const pair = newTokenPair();
      rig.answerWith(pair, pair);
      await rig.startUp({
        needsReauth: true,
        expiresAt: Date.now() - MINUTE,
        recoveryCheckedAt: Date.now() - 20 * MINUTE,
      });
      await rig.worker.waitFor("the startup poll", () =>
        rig.sentry.issueReadCount >= 1 ? true : undefined,
      );

      expectOneRefresh(rig);
      expect(rig.sentry.receivedBearer(pair.accessToken), rig.diagnostics).toBe(true);
      expect(rig.sentry.receivedBearer(rig.oldAccessToken)).toBe(false);
      const after = stored(rig);
      expect(after.needsReauth).toBe(false);
      expect(after.hasRecoveryCheckedAt).toBe(false);
      expect(after.accessTokenDigest === tokenDigest(pair.accessToken)).toBe(true);
      expect(after.expiresAt).toBe(pair.expiresAt);
      expect(after.fileMode).toBe(0o600);
      rig.expectContained();
    });
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "a dead grant checked a minute ago sends no refresh and no Sentry request",
  async () => {
    await withRig(async (rig) => {
      const pair = newTokenPair();
      rig.answerWith(pair, pair);
      const checkedAt = Date.now() - MINUTE;
      await rig.startUp({
        needsReauth: true,
        expiresAt: Date.now() - MINUTE,
        recoveryCheckedAt: checkedAt,
      });
      await rig.worker.waitForOutput(
        /devintern worker connect sentry --org e2e-org/,
        30_000,
        "the reconnect hint",
      );
      await rig.requestPoll();
      await Bun.sleep(POLL_SETTLE_MS);

      expect(rig.refreshes, rig.diagnostics).toEqual([]);
      expect(rig.sentry.issueListRequests, rig.diagnostics).toEqual([]);
      const after = stored(rig);
      expect(after.needsReauth).toBe(true);
      expect(after.recoveryCheckedAt).toBe(checkedAt);
      expect(after.accessTokenDigest === tokenDigest(rig.oldAccessToken)).toBe(true);
      rig.expectContained();
    });
  },
  120_000,
);
