import { describe, expect, test } from "bun:test";

import { describeJiraOutcome } from "../src/lib/init/worker-connect-json-jira";
import type { ConnectOutcome } from "../src/lib/relay/connect";

const base = {
  kind: "connected",
  target: "jira",
  relayUrl: "https://relay.example",
  jira: {
    credentialKind: "oauth",
    siteUrl: "https://acme.atlassian.net",
    siteName: "Acme",
    cloudId: "cloud-1",
    accountId: "acc-1",
    accountName: "Bot",
  },
} as unknown as ConnectOutcome;

describe("describeJiraOutcome webhook field", () => {
  test("includes the webhook sync result when present", () => {
    const withWebhook = structuredClone(base) as ConnectOutcome & { jira: Record<string, unknown> };
    withWebhook.jira.webhook = { status: "registered", expiresAt: 1_800_000_000_000 };
    const doc = describeJiraOutcome([withWebhook], "");
    expect(doc).toMatchObject({
      target: "jira",
      result: "connected",
      webhook: { status: "registered", expiresAt: 1_800_000_000_000 },
    });
  });

  test("omits the webhook field when none was attempted", () => {
    const doc = describeJiraOutcome([base], "");
    expect(doc).toMatchObject({ result: "connected" });
    expect(doc).not.toHaveProperty("webhook");
  });
});
