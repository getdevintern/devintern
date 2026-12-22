import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { JiraTokenError, saveJiraOAuthCredential } from "@devintern/task-trackers";
import type { JiraOAuthCredential } from "@devintern/task-trackers";

import { authUnreachable } from "../src/lib/relay/oauth-relay-common";
import { credentialCheck } from "../src/lib/observability/tracker-credential-readiness";
import type { PolledSource } from "../src/lib/observability/polled-sources";
import { resolveJiraSiteUrl } from "../src/lib/trackers/jira/auth";

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "jira-doctor-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function credential(overrides: Partial<JiraOAuthCredential> = {}): JiraOAuthCredential {
  return {
    version: 1,
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3_600_000,
    cloudId: "cloud-1",
    siteUrl: "https://acme.atlassian.net",
    siteName: "Acme",
    accountId: "acct-1",
    accountName: "DevIntern Bot",
    scopes: ["read:jira-work"],
    clientId: "client-1",
    ...overrides,
  };
}

function source(): PolledSource {
  return {
    tracker: "jira",
    query: "project = ENG",
    env: { DEVINTERN_WORKSPACE_DIR: workspaceDir },
    name: "jira ([defaults])",
    credentialHint: "hint",
    credentialLocation: "the workspace .env",
  };
}

function check(probe?: () => Promise<void>, offline = false) {
  return credentialCheck(source(), {
    workspaceDir,
    offline,
    timeoutMs: 1000,
    deps: { probeCredentials: probe },
  });
}

describe("Jira credential doctor row", () => {
  test("reports the kind, site and account of a working connection without JIRA_API_TOKEN", async () => {
    await saveJiraOAuthCredential(credential(), { workspaceDir });

    const { check: row, outcome } = await check(async () => {});

    expect(outcome).toBe("ok");
    expect(row.status).toBe("ok");
    expect(row.detail).toContain("OAuth, site Acme (https://acme.atlassian.net)");
    expect(row.detail).toContain("account DevIntern Bot");
  });

  test("a connection that needs reauthorization names the command and skips the probe", async () => {
    await saveJiraOAuthCredential(credential({ needsReauth: true }), { workspaceDir });
    let probed = false;

    const { check: row, outcome } = await check(async () => {
      probed = true;
    });

    expect(probed).toBe(false);
    expect(outcome).toBe("rejected");
    expect(row.status).toBe("fail");
    expect(row.detail).toContain("needs re-authorization");
    expect(row.hint).toContain("devintern worker connect jira");
    expect(row.nextStep?.id).toBe("jira_authorize");
    expect(row.nextStep?.command).toContain("devintern worker connect jira --no-wait --json");
  });

  test("a token refresh that needs the relay asks for a sign-in, not a retry", async () => {
    await saveJiraOAuthCredential(credential(), { workspaceDir });

    const { check: row } = await check(async () => {
      throw new JiraTokenError(503, "relay_unavailable", "needs the relay");
    });

    expect(row.status).toBe("fail");
    expect(row.nextStep?.id).toBe("jira-relay-login");
    expect(row.hint).not.toContain("reachable");
  });

  test("an unreachable sign-in server asks for a retry, not a sign-in", async () => {
    await saveJiraOAuthCredential(credential(), { workspaceDir });

    const { check: row } = await check(async () => {
      throw new JiraTokenError(...authUnreachable("Jira", "fetch failed"));
    });

    expect(row.status).toBe("fail");
    expect(row.hint).not.toContain("worker login");
    expect(row.nextStep?.id).toBe("retry-credentials");
  });

  test("a genuine network failure asks for a retry", async () => {
    await saveJiraOAuthCredential(credential(), { workspaceDir });

    const { check: row } = await check(async () => {
      throw new Error("fetch failed");
    });

    expect(row.hint).toContain("Check that Jira is reachable");
    expect(row.nextStep?.id).toBe("retry-credentials");
  });
});

describe("resolveJiraSiteUrl", () => {
  test("prefers the connected site and falls back to JIRA_BASE_URL", async () => {
    const env = { DEVINTERN_WORKSPACE_DIR: workspaceDir, JIRA_BASE_URL: "https://old.example.com" };
    expect(resolveJiraSiteUrl(env)).toBe("https://old.example.com");

    await saveJiraOAuthCredential(credential(), { workspaceDir });
    expect(resolveJiraSiteUrl({ DEVINTERN_WORKSPACE_DIR: workspaceDir })).toBe(
      "https://acme.atlassian.net",
    );
  });
});
