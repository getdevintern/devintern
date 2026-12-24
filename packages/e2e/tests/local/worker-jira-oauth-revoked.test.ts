/**
 * What happens when the relay cannot refresh a Jira OAuth token: a revoked
 * grant marks the stored connection for re-authorization, while a relay too old
 * to refresh does not. Fully offline; see `helpers/jira-oauth-worker.ts`.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { withJiraOAuthWorker } from "../../helpers/jira-oauth-worker";
import type { JiraOAuthWorker } from "../../helpers/jira-oauth-worker";
import { cliPath } from "../../helpers/worker";

/** `worker doctor` as text and as `--json`, with the credentials row of the latter. */
async function doctor(rig: JiraOAuthWorker) {
  const text = await rig.daemon.runCli(["worker", "doctor"]);
  const json = await rig.daemon.runCli(["worker", "doctor", "--json"]);
  const document = JSON.parse(json.stdout) as {
    checks: Array<{ name: string; status: string; message: string; hint?: string }>;
    nextSteps: Array<{ id: string; command?: string }>;
  };
  rig.expectNoSecrets(text.stdout, text.stderr, json.stdout, json.stderr);
  return {
    text,
    json,
    document,
    credentials: document.checks.find((check) => check.name === "credentials"),
  };
}

const refreshCount = (rig: JiraOAuthWorker): number =>
  rig.atlassian.relayActions.filter((body) => body.action === "jira-oauth-refresh").length;

const expired = () => ({
  accessToken: `e2e-jira-stale-${crypto.randomUUID()}`,
  expiresAt: Date.now() - 60_000,
});

test.skipIf(!existsSync(cliPath))(
  "a revoked Jira grant marks the credential needsReauth, runs nothing, and doctor asks to reconnect",
  async () => {
    await withJiraOAuthWorker(async (rig) => {
      const { atlassian, daemon } = rig;
      const seeded = rig.seedCredential(expired());
      atlassian.refreshFailure = { status: 400, error: "invalid_grant" };
      await rig.createReadyIssue();

      daemon.start();
      await daemon.waitForReady();
      await daemon.waitFor("the credential to be marked for re-authorization", () =>
        rig.readCredential().needsReauth ? true : undefined,
      );
      // Two later ticks report the same problem without asking the relay again.
      const reports = () =>
        daemon.logs.split("Jira authorization expired or was revoked").length - 1;
      const before = reports();
      await daemon.waitFor("two more failed poll ticks", () =>
        reports() >= before + 2 ? true : undefined,
      );
      expect(daemon.running).toBe(true);
      expect(daemon.logs).toContain("devintern worker connect jira");
      expect(refreshCount(rig)).toBe(1);
      expect(daemon.runRecords()).toEqual([]);
      expect(daemon.agentInvocations()).toEqual([]);
      // No Jira API call was made with the dead connection.
      expect(atlassian.gatewayRequests).toEqual([]);
      expect(atlassian.unauthorizedRequests).toEqual([]);
      await daemon.stop();

      // Marked, not deleted or rewritten.
      expect(rig.readCredential()).toEqual({ ...seeded, needsReauth: true });

      const report = await doctor(rig);
      expect(report.text.exitCode, report.text.stdout).toBe(1);
      expect(report.text.stdout).toContain("needs re-authorization");
      expect(report.text.stdout).toContain("devintern worker connect jira");
      expect(report.json.exitCode, report.json.stdout).toBe(1);
      expect(report.credentials?.status).toBe("fail");
      expect(report.credentials?.message).toContain("needs re-authorization");
      expect(report.credentials?.hint).toContain("devintern worker connect jira");
      const step = report.document.nextSteps.find((entry) => entry.id === "jira_authorize");
      expect(step?.command).toStartWith("devintern worker connect jira --no-wait --json");
      expect(refreshCount(rig)).toBe(1);
      rig.expectContained();
    });
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "a relay without the Jira refresh action says to update it and leaves the credential usable",
  async () => {
    await withJiraOAuthWorker(async (rig) => {
      const seeded = rig.seedCredential(expired());
      rig.atlassian.refreshFailure = {
        status: 400,
        error: "unsupported action: jira-oauth-refresh",
      };

      const report = await doctor(rig);
      expect(report.credentials?.status, report.json.stdout).toBe("fail");
      expect(report.credentials?.message).toContain("Update the relay, or use JIRA_API_TOKEN");
      expect(report.text.stdout).toContain("Update the relay, or use JIRA_API_TOKEN");
      expect(report.text.stdout).not.toContain("needs re-authorization");
      expect(report.document.nextSteps.map((step) => step.id)).not.toContain("jira_authorize");
      expect(refreshCount(rig)).toBeGreaterThan(0);
      expect(rig.readCredential()).toEqual(seeded);
      rig.expectContained();
    });
  },
  60_000,
);
