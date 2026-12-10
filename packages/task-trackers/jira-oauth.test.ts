import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JiraClient } from "./src/clients/jira.ts";
import type { JiraAttachment } from "./src/clients/jira.ts";
import { withoutOAuthSatisfiedKeys } from "./src/config/tracker-meta.ts";
import {
  getJiraAccessToken,
  JiraReauthRequiredError,
  jiraOAuthCredentialPath,
  JiraTokenError,
  loadJiraOAuthCredential,
  resolveJiraAuth,
  saveJiraOAuthCredential,
} from "./src/jira-oauth/index.ts";
import type {
  JiraOAuthCredential,
  JiraTokenRefresh,
  JiraTokenSet,
} from "./src/jira-oauth/index.ts";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "jira-oauth-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function credential(overrides: Partial<JiraOAuthCredential> = {}): JiraOAuthCredential {
  return {
    version: 1,
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: Date.now() + HOUR,
    cloudId: "cloud-1",
    siteUrl: "https://acme.atlassian.net",
    siteName: "Acme",
    accountId: "acct-1",
    accountName: "Bot",
    scopes: ["read:jira-work"],
    clientId: "client-1",
    ...overrides,
  };
}

const REFRESHED: JiraTokenSet = {
  accessToken: "access-2",
  refreshToken: "refresh-2",
  expiresAt: Date.now() + HOUR,
  scopes: [],
};

function refreshing(tokens: JiraTokenSet | (() => Promise<JiraTokenSet>) = REFRESHED) {
  const calls: JiraOAuthCredential[] = [];
  const refreshTokens: JiraTokenRefresh = async (stored) => {
    calls.push(stored);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return typeof tokens === "function" ? tokens() : tokens;
  };
  return { refreshTokens, calls };
}

function attachment(content: string): JiraAttachment {
  return {
    id: "1",
    filename: "a.txt",
    size: 2,
    mimeType: "text/plain",
    content,
    created: "2026-01-01T00:00:00.000Z",
    author: { displayName: "Bot" },
  };
}

describe("Jira OAuth token store", () => {
  test("round-trips an owner-only file and leaves no temp or lock files", async () => {
    const stored = credential();
    await saveJiraOAuthCredential(stored, { workspaceDir });
    await saveJiraOAuthCredential(stored, { workspaceDir, team: "growth" });

    expect(loadJiraOAuthCredential({ workspaceDir })).toEqual(stored);
    const path = jiraOAuthCredentialPath({ workspaceDir, team: "growth" });
    expect(path).toBe(join(workspaceDir, "credentials", "jira-growth.json"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(workspaceDir, "credentials")).sort()).toEqual([
      "jira-growth.json",
      "jira.json",
    ]);
  });

  test("rejects team names that are not file-name safe", () => {
    expect(() => jiraOAuthCredentialPath({ workspaceDir, team: "../x" })).toThrow(
      "Invalid team name",
    );
  });

  test("ignores a malformed file", async () => {
    await saveJiraOAuthCredential(credential(), { workspaceDir });
    await Bun.write(jiraOAuthCredentialPath({ workspaceDir }), '{"version":1}');
    expect(loadJiraOAuthCredential({ workspaceDir })).toBeNull();
  });
});

describe("getJiraAccessToken", () => {
  test("uses a token with more than ten minutes left without refreshing", async () => {
    await saveJiraOAuthCredential(credential({ expiresAt: Date.now() + 11 * MINUTE }), {
      workspaceDir,
    });
    const { refreshTokens, calls } = refreshing();

    expect(await getJiraAccessToken({ workspaceDir, refreshTokens })).toBe("access-1");
    expect(calls).toHaveLength(0);
  });

  test("refreshes inside the margin and persists the rotated pair", async () => {
    await saveJiraOAuthCredential(credential({ expiresAt: Date.now() + 5 * MINUTE }), {
      workspaceDir,
    });
    const { refreshTokens, calls } = refreshing();

    expect(await getJiraAccessToken({ workspaceDir, refreshTokens })).toBe("access-2");
    expect(calls[0]!.refreshToken).toBe("refresh-1");
    expect(loadJiraOAuthCredential({ workspaceDir })).toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      scopes: ["read:jira-work"],
      cloudId: "cloud-1",
    });
  });

  test("two concurrent accessors refresh only once", async () => {
    await saveJiraOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { refreshTokens, calls } = refreshing();

    const tokens = await Promise.all([
      getJiraAccessToken({ workspaceDir, refreshTokens }),
      getJiraAccessToken({ workspaceDir, refreshTokens }),
    ]);

    expect(tokens).toEqual(["access-2", "access-2"]);
    expect(calls).toHaveLength(1);
  });

  test("invalid_grant sets needsReauth and says how to reconnect", async () => {
    await saveJiraOAuthCredential(credential({ expiresAt: Date.now() - 1 }), {
      workspaceDir,
      team: "growth",
    });
    const { refreshTokens, calls } = refreshing(async () => {
      throw new JiraTokenError(400, "invalid_grant");
    });
    const options = { workspaceDir, team: "growth", refreshTokens };

    const error = await getJiraAccessToken(options).catch((e) => e);
    expect(error).toBeInstanceOf(JiraReauthRequiredError);
    expect(error.message).toContain("devintern worker connect jira --team growth");
    expect(loadJiraOAuthCredential({ workspaceDir, team: "growth" })?.needsReauth).toBe(true);

    await expect(getJiraAccessToken(options)).rejects.toBeInstanceOf(JiraReauthRequiredError);
    expect(calls).toHaveLength(1);
  });

  test("a 403 without invalid_grant is transient and does not lock the connection", async () => {
    await saveJiraOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { refreshTokens } = refreshing(async () => {
      throw new JiraTokenError(403, "license_required");
    });

    const error = await getJiraAccessToken({ workspaceDir, refreshTokens }).catch((e) => e);
    expect(error).toBeInstanceOf(JiraTokenError);
    expect(loadJiraOAuthCredential({ workspaceDir })?.needsReauth).toBeUndefined();

    const recovered = refreshing();
    expect(await getJiraAccessToken({ workspaceDir, refreshTokens: recovered.refreshTokens })).toBe(
      "access-2",
    );
  });

  test("a transient failure keeps using a token that has not expired", async () => {
    await saveJiraOAuthCredential(credential({ expiresAt: Date.now() + 5 * MINUTE }), {
      workspaceDir,
    });
    const { refreshTokens } = refreshing(async () => {
      throw new JiraTokenError(502, "jira_unavailable");
    });

    expect(await getJiraAccessToken({ workspaceDir, refreshTokens })).toBe("access-1");
    expect(loadJiraOAuthCredential({ workspaceDir })?.needsReauth).toBeUndefined();
  });

  test("an expired token with no refresh available throws", async () => {
    await saveJiraOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    await expect(getJiraAccessToken({ workspaceDir })).rejects.toBeInstanceOf(JiraTokenError);
  });
});

describe("JiraClient OAuth mode", () => {
  async function capture(run: (client: JiraClient) => Promise<unknown>) {
    const original = globalThis.fetch;
    const seen: { url: string; headers: Headers }[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      return Response.json({ key: "ACME-1" });
    }) as unknown as typeof fetch;
    try {
      const client = new JiraClient({
        getAccessToken: async () => "tok-1",
        cloudId: "cloud-1",
        siteUrl: "https://acme.atlassian.net/",
      });
      expect(client.baseUrl).toBe("https://acme.atlassian.net");
      await run(client);
    } finally {
      globalThis.fetch = original;
    }
    return seen;
  }

  test("rewrites requests to the Atlassian gateway with a Bearer header", async () => {
    const seen = await capture((client) => client.jiraApiCall("GET", "/rest/api/3/issue/ACME-1"));
    expect(seen[0]!.url).toBe("https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/ACME-1");
    expect(seen[0]!.headers.get("Authorization")).toBe("Bearer tok-1");
  });

  test("never logs any part of an auth header, even when verbose", async () => {
    const logs: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    const original = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
    try {
      const oauth = new JiraClient({
        getAccessToken: async () => "secret-bearer-value",
        cloudId: "c",
        siteUrl: "https://acme.atlassian.net",
        verbose: true,
      });
      await oauth.jiraApiCall("GET", "/rest/api/3/myself");
      const basic = new JiraClient({
        baseUrl: "https://acme.atlassian.net",
        email: "a@b.c",
        apiToken: "secret-basic-token",
        verbose: true,
      });
      await basic.jiraApiCall("GET", "/rest/api/3/myself");
    } finally {
      console.log = log;
      globalThis.fetch = original;
    }
    const output = logs.join("\n");
    expect(output).not.toContain("secret-bearer-value");
    expect(output).not.toContain("Basic");
    expect(output).not.toContain(Buffer.from("a@b.c:secret-basic-token").toString("base64"));
  });

  test("uploads attachments through the gateway", async () => {
    const path = join(workspaceDir, "a.txt");
    await Bun.write(path, "hi");
    const seen = await capture((client) => client.uploadAttachment("ACME-1", path));
    expect(seen[0]!.url).toBe(
      "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/ACME-1/attachments",
    );
    expect(seen[0]!.headers.get("Authorization")).toBe("Bearer tok-1");
  });

  test("downloads site attachment URLs through the gateway", async () => {
    const seen = await capture((client) =>
      client.downloadAttachment(
        attachment("https://acme.atlassian.net/rest/api/3/attachment/content/1"),
        workspaceDir,
      ),
    );
    expect(seen[0]!.url).toBe(
      "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/attachment/content/1",
    );
    expect(seen[0]!.headers.get("Authorization")).toBe("Bearer tok-1");
  });

  test("never sends the token outside this site's gateway path", async () => {
    const seen = await capture(async (client) => {
      for (const url of [
        "https://evil.example/rest/api/3/attachment/content/1",
        "https://api.atlassian.com/ex/jira/cloud-2/rest/api/3/attachment/content/1",
      ]) {
        await expect(client.downloadAttachment(attachment(url), workspaceDir)).rejects.toThrow(
          "outside the Jira site",
        );
      }
    });
    expect(seen).toEqual([]);
  });

  test("basic mode is unchanged", async () => {
    const original = globalThis.fetch;
    let seen: { url: string; auth: string | null } | undefined;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen = { url: String(url), auth: new Headers(init?.headers).get("Authorization") };
      return Response.json({});
    }) as unknown as typeof fetch;
    try {
      await new JiraClient("https://acme.atlassian.net", "a@b.c", "tok").jiraApiCall(
        "GET",
        "/rest/api/3/myself",
      );
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toEqual({
      url: "https://acme.atlassian.net/rest/api/3/myself",
      auth: `Basic ${Buffer.from("a@b.c:tok").toString("base64")}`,
    });
  });
});

describe("resolveJiraAuth precedence", () => {
  const env = (extra: Record<string, string> = {}) => ({
    DEVINTERN_WORKSPACE_DIR: workspaceDir,
    ...extra,
  });
  const token = {
    JIRA_BASE_URL: "https://tok.atlassian.net",
    JIRA_EMAIL: "a@b.c",
    JIRA_API_TOKEN: "t",
  };

  test("team OAuth, then team token, then workspace OAuth, then workspace token", async () => {
    const team = { DEVINTERN_WORKSPACE_TEAM: "growth" };
    const siteOf = (e: Record<string, string>) => {
      const auth = resolveJiraAuth(env(e));
      if (!auth) return null;
      return auth.kind === "oauth" ? auth.credential.siteName : "token";
    };

    expect(siteOf(token)).toBe("token");
    expect(siteOf({ ...team, ...token })).toBe("token");

    await saveJiraOAuthCredential(credential({ siteName: "Workspace" }), { workspaceDir });
    // Without a team, the workspace connection beats the workspace token.
    expect(siteOf(token)).toBe("Workspace");
    // A team's token beats the workspace-wide connection.
    expect(siteOf({ ...team, ...token })).toBe("token");
    // A team without a token falls back to the workspace connection.
    expect(siteOf(team)).toBe("Workspace");

    await saveJiraOAuthCredential(credential({ siteName: "Growth" }), {
      workspaceDir,
      team: "growth",
    });
    expect(siteOf({ ...team, ...token })).toBe("Growth");
  });

  test("an OAuth credential supplies the site and a bearer accessor", async () => {
    await saveJiraOAuthCredential(credential(), { workspaceDir });
    const auth = resolveJiraAuth(env());
    expect(auth?.kind).toBe("oauth");
    expect(auth?.clientAuth).toMatchObject({
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    if (auth?.kind === "oauth") expect(await auth.clientAuth.getAccessToken()).toBe("access-1");
  });

  test("a partial token set is not a credential", () => {
    expect(resolveJiraAuth(env({ JIRA_BASE_URL: "https://x.atlassian.net" }))).toBeNull();
  });
});

describe("Jira readiness", () => {
  const keys = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN", "JIRA_DEFAULT_PROJECT_KEY"];

  test("passes with only an OAuth credential plus the project key", async () => {
    const env = { DEVINTERN_WORKSPACE_DIR: workspaceDir, JIRA_DEFAULT_PROJECT_KEY: "ACME" };
    expect(withoutOAuthSatisfiedKeys("jira", keys, env)).toEqual(keys);

    await saveJiraOAuthCredential(credential(), { workspaceDir });
    expect(withoutOAuthSatisfiedKeys("jira", keys, env)).toEqual(["JIRA_DEFAULT_PROJECT_KEY"]);
    expect(withoutOAuthSatisfiedKeys("jira", ["JIRA_DEFAULT_PROJECT_KEY"], env)).toEqual([
      "JIRA_DEFAULT_PROJECT_KEY",
    ]);
  });

  test("a stored credential leaves other trackers alone", async () => {
    await saveJiraOAuthCredential(credential(), { workspaceDir });
    expect(
      withoutOAuthSatisfiedKeys("github", ["GITHUB_TOKEN"], {
        DEVINTERN_WORKSPACE_DIR: workspaceDir,
      }),
    ).toEqual(["GITHUB_TOKEN"]);
  });
});
