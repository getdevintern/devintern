/**
 * The worker's startup check of Jira dynamic webhooks: one expiring within 10
 * days is refreshed, a later one is left alone, and a failed refresh is
 * recorded for `worker doctor` while polling carries on. Only the startup check
 * is driven, never the daily interval. Fully offline; see
 * `helpers/jira-oauth-worker.ts`.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { withJiraOAuthWorker } from "../../helpers/jira-oauth-worker";
import { cliPath } from "../../helpers/worker";

const DAY = 86_400_000;

test.skipIf(!existsSync(cliPath))(
  "worker startup refreshes a Jira webhook due within 10 days and records a failed refresh for doctor",
  async () => {
    await withJiraOAuthWorker(async (rig) => {
      const { atlassian, daemon, jira, relay } = rig;
      const url = `${relay.url}/ingest/jira-app`;
      const seedWebhook = (days: number, file: string) => {
        const expiresAt = Date.now() + days * DAY;
        const hook = atlassian.seedWebhook(url, expiresAt);
        const webhook = { ids: [hook.id], projectKeys: [jira.projectKey()], url, expiresAt };
        rig.seedCredential({ webhook }, file);
        return webhook;
      };
      // A team connection sorts first, so the check has passed it by the time
      // the workspace-wide one is refreshed.
      const later = seedWebhook(11, "jira-later.json");
      const due = seedWebhook(9, "jira.json");

      // 1. Success ------------------------------------------------------------
      daemon.start();
      await daemon.waitForReady();
      await daemon.waitForOutput(/Jira: webhook refreshed/, 30_000, "the webhook refresh");
      const waitForPolls = async () => {
        const searches = jira.searches.length;
        await daemon.waitFor("two more poll ticks", () =>
          jira.searches.length >= searches + 2 ? true : undefined,
        );
      };
      await waitForPolls();
      await daemon.stop();

      expect(atlassian.webhookRefreshes).toEqual([due.ids]);
      const extended = Date.parse(atlassian.webhooks.get(due.ids[0]!)!.expirationDate);
      expect(extended).toBeGreaterThan(Date.now() + 29 * DAY);
      expect(rig.readCredential().webhook).toEqual({ ...due, expiresAt: extended });
      expect(rig.readCredential().webhookError).toBeUndefined();
      expect(rig.readCredential("jira-later.json").webhook).toEqual(later);
      rig.expectNoSecrets();

      // 2. Failure ------------------------------------------------------------
      atlassian.webhookRefreshFailure = 500;
      const failing = seedWebhook(2, "jira.json");
      daemon.start();
      await daemon.waitForReady();
      await daemon.waitForOutput(
        /Jira: webhook refresh failed, polling continues: .*HTTP 500/,
        30_000,
        "the failed webhook refresh",
      );
      await waitForPolls();
      // Polling still picks up work.
      const issue = await rig.createReadyIssue();
      const run = await daemon.waitFor(
        `a terminal run for ${issue.key}`,
        () => daemon.runRecords(issue.key).find((record) => record.finished_at !== null),
        90_000,
      );
      expect(run.status, daemon.tail()).toBe("succeeded");
      await daemon.stop();

      expect(atlassian.webhookRefreshes).toEqual([due.ids, failing.ids]);
      const stored = rig.readCredential();
      expect(stored.webhook).toEqual(failing);
      expect(stored.webhookError?.message).toContain("HTTP 500");
      expect(stored.needsReauth).toBeUndefined();

      const doctor = await daemon.runCli(["worker", "doctor"]);
      expect(doctor.stdout).toContain("Jira webhook refresh failed, polling continues");
      const json = await daemon.runCli(["worker", "doctor", "--json"]);
      const credentials = (
        JSON.parse(json.stdout) as {
          checks: Array<{ name: string; status: string; hint?: string }>;
        }
      ).checks.find((check) => check.name === "credentials");
      expect(credentials?.status, json.stdout).toBe("warn");
      expect(credentials?.hint).toContain("Jira webhook refresh failed");
      expect(credentials?.hint).toContain("HTTP 500");

      rig.expectNoSecrets(doctor.stdout, doctor.stderr, json.stdout, json.stderr);
      expect(atlassian.relayActions).toEqual([]);
      expect(atlassian.unauthorizedRequests).toEqual([]);
      rig.expectContained();
    });
  },
  180_000,
);
