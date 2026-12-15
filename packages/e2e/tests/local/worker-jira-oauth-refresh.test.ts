/**
 * An expired Jira OAuth access token is refreshed through the relay while the
 * worker polls, and the rotated pair replaces the old one. Fully offline; see
 * `helpers/jira-oauth-worker.ts` for the fakes.
 */
import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { withJiraOAuthWorker } from "../../helpers/jira-oauth-worker";
import { cliPath } from "../../helpers/worker";

test.skipIf(!existsSync(cliPath))(
  "an expired Jira access token is refreshed once through the relay and polling runs a ready issue",
  async () => {
    await withJiraOAuthWorker(async (rig) => {
      const { atlassian, daemon, jira } = rig;
      // An access token the gateway rejects, so any use of it shows up as a 401.
      const stale = rig.seedCredential({
        accessToken: `e2e-jira-stale-${crypto.randomUUID()}`,
        expiresAt: Date.now() - 60_000,
      });
      const issue = await rig.createReadyIssue();

      daemon.start();
      await daemon.waitForReady();
      const run = await daemon.waitFor(
        `a terminal run for ${issue.key}`,
        () => daemon.runRecords(issue.key).find((record) => record.finished_at !== null),
        90_000,
      );
      expect(run.status, daemon.tail()).toBe("succeeded");
      expect(await daemon.branchFile(run.branch!, "src/greeting.ts")).toContain("Hello, world!");

      // Exactly these fields: the client secret stays on the relay.
      const refreshes = () =>
        atlassian.relayActions.filter((body) => body.action === "jira-oauth-refresh");
      expect(refreshes()).toEqual([
        {
          action: "jira-oauth-refresh",
          refreshToken: stale.refreshToken,
          cloudId: atlassian.site.id,
        },
      ]);

      const stored = rig.readCredential();
      expect(stored.accessToken === atlassian.accessToken, "rotated access token stored").toBe(
        true,
      );
      expect(stored.refreshToken === atlassian.refreshToken, "rotated refresh token stored").toBe(
        true,
      );
      expect(stored.refreshToken === stale.refreshToken, "old refresh token replaced").toBe(false);
      expect(stored.expiresAt).toBe(atlassian.refreshedExpiresAt!);
      expect(stored.needsReauth).toBeUndefined();
      expect(statSync(join(daemon.workspaceDir, "credentials", "jira.json")).mode & 0o777).toBe(
        0o600,
      );

      // Later ticks reuse the fresh token.
      const searches = jira.searches.length;
      await daemon.waitFor("two more poll ticks", () =>
        jira.searches.length >= searches + 2 ? true : undefined,
      );
      expect(refreshes()).toHaveLength(1);
      expect(atlassian.gatewayRequests.length).toBeGreaterThan(0);
      expect(atlassian.unauthorizedRequests).toEqual([]);

      await daemon.stop();
      rig.expectNoSecrets();
      rig.expectContained();
    });
  },
  150_000,
);
