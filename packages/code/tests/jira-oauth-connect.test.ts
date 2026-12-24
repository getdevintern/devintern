import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  getJiraAccessToken,
  JiraReauthRequiredError,
  loadJiraOAuthCredential,
  saveJiraOAuthCredential,
} from "@devintern/task-trackers";

import { parseConnectArgs, runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import { connectRelayTarget, loadRelayState, saveRelayState } from "../src/lib/relay/connect";
import { loadPendingJiraAuthorization, parseJiraCallback } from "../src/lib/relay/jira-oauth";
import { createRelayJiraRefresh } from "../src/lib/relay/jira-oauth-token";
import { describeWorkerConflicts, takeoverCommand } from "../src/lib/relay/worker-identity";
import { ACME, GLOBEX, mockJiraBackend, relayCalls } from "./helpers/mock-jira-relay";

let workspaceDir: string;
let output: string[];
let spies: Array<{ mockRestore: () => void }>;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "jira-connect-"));
  writeFileSync(
    join(workspaceDir, "workspace.toml"),
    `[defaults]
tracker = "jira"
task_query = "project = DEV"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
`,
  );
  saveRelayState(
    {
      relayUrl: "https://relay.test",
      customerId: "customer-1",
      connectedAt: "2026-01-01T00:00:00.000Z",
      registrations: [],
      relayToken: "drt_test",
    },
    workspaceDir,
  );
  output = [];
  spies = (["log", "warn", "error"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...values: unknown[]) => {
      output.push(values.join(" "));
    }),
  );
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  rmSync(workspaceDir, { recursive: true, force: true });
});

async function runJson(args: string[], fetchImpl: typeof fetch, extra: object = {}) {
  let stdout = "";
  const code = await runWorkerConnectCommand(["jira", ...args, "--json"], {
    workspaceDir,
    relayUrl: "https://relay.test",
    fetchImpl,
    getAccessToken: async () => "session",
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => {
      output.push(text);
    },
    ...extra,
  });
  return { code, doc: JSON.parse(stdout) };
}

const pending = () => loadPendingJiraAuthorization(workspaceDir)!;
const stored = () => loadJiraOAuthCredential({ workspaceDir });

describe("connect jira arguments", () => {
  test("accepts the Jira flags only on the jira target", () => {
    expect(parseConnectArgs(["jira", "--site", "acme.atlassian.net", "--api-token"])).toMatchObject(
      {
        site: "acme.atlassian.net",
        apiToken: true,
      },
    );
    expect(parseConnectArgs(["jira", "--api-token=secret"]).error).toContain("never accepted");
    expect(parseConnectArgs(["jira", "--api-token=secret"]).error).not.toContain("secret");
  });

  test("reads code and state from a pasted address", () => {
    expect(parseJiraCallback("'https://relay.test/v1/jira/callback?code=c&state=s'")).toEqual({
      code: "c",
      state: "s",
    });
  });
});

describe("devintern worker connect jira (OAuth)", () => {
  test("waits for approval, exchanges, saves the credential, and registers", async () => {
    const { fetchImpl, calls } = mockJiraBackend({
      polls: [{ status: "pending" }, { status: "authorized" }],
    });
    const opened: string[] = [];

    const code = await connectRelayTarget("jira", {
      workingDir: workspaceDir,
      relayUrl: "https://relay.test",
      fetchImpl,
      getAccessToken: async () => "session",
      sleep: async () => {},
      openUrl: async (url) => {
        opened.push(url);
      },
    });

    expect(code).toBe(0);
    const start = relayCalls(calls, "jira-oauth-start")[0]!;
    expect(Buffer.from(String(start.state), "base64url")).toHaveLength(32);
    expect(opened[0]).toContain(`state=${String(start.state)}`);
    expect(relayCalls(calls, "jira-oauth-token")[0]).toEqual({
      action: "jira-oauth-token",
      state: start.state,
    });
    expect(calls.directToken).toEqual([]);
    expect(stored()).toMatchObject({
      accessToken: "jira-access",
      refreshToken: "jira-refresh",
      cloudId: ACME.id,
      siteUrl: ACME.url,
      accountId: "acct-1",
      accountName: "DevIntern Bot",
      clientId: "client-1",
    });
    expect(statSync(join(workspaceDir, "credentials", "jira.json")).mode & 0o777).toBe(0o600);
    expect(relayCalls(calls, "register-jira-app")[0]).toMatchObject({
      accessToken: "jira-access",
      cloudId: ACME.id,
      webhookIds: [1000],
    });
    expect(loadRelayState(workspaceDir)?.sources).toEqual([{ source: "jira" }]);
    expect(loadPendingJiraAuthorization(workspaceDir)).toBeNull();
    const text = output.join("\n");
    expect(text).toContain("appear as the Atlassian account that approves");
    expect(text).toContain("Comments and status changes will appear as DevIntern Bot.");
    expect(text).not.toContain("bot account");
    expect(text).not.toContain("jira-access");
    expect(text).not.toContain("jira-refresh");
  });

  test("--no-wait --json exits 2 with a runnable command; --status finishes", async () => {
    const { fetchImpl } = mockJiraBackend({
      polls: [{ status: "pending" }, { status: "authorized" }],
    });

    const started = await runJson(["--no-wait"], fetchImpl);

    expect(started.code).toBe(2);
    expect(started.doc.result).toBe("action_required");
    expect(started.doc.nextSteps).toEqual([
      expect.objectContaining({
        id: "jira_authorize",
        url: pending().authorizeUrl,
        command: expect.stringMatching(
          /^devintern worker connect jira --status --json( --workspace .+)?$/,
        ),
      }),
    ]);

    const waiting = await runJson(["--status"], fetchImpl);
    expect(waiting.code).toBe(0);
    expect(waiting.doc.result).toBe("pending");

    const done = await runJson(["--status"], fetchImpl);
    expect(done.code).toBe(0);
    expect(done.doc).toMatchObject({
      result: "connected",
      credential: { kind: "oauth" },
      site: { url: ACME.url, name: ACME.name, cloudId: ACME.id },
      account: { id: "acct-1", name: "DevIntern Bot" },
    });
    expect(loadPendingJiraAuthorization(workspaceDir)).toBeNull();
    expect(stored()?.accessToken).toBe("jira-access");
  });

  test("--complete finishes from a pasted callback address", async () => {
    const { fetchImpl, calls } = mockJiraBackend();
    await runJson(["--no-wait"], fetchImpl);
    const { state } = pending();

    const wrong = await runJson(
      ["--complete", "https://relay.test/v1/jira/callback?code=c&state=other"],
      fetchImpl,
    );
    expect(wrong.doc.code).toBe("state_mismatch");

    const done = await runJson(
      ["--complete", `https://relay.test/v1/jira/callback?code=c&state=${state}`],
      fetchImpl,
    );
    expect(done.code).toBe(0);
    expect(done.doc.result).toBe("connected");
    expect(relayCalls(calls, "jira-oauth-token")[0]).toMatchObject({ state, code: "c" });
  });

  test("a denied or expired authorization asks to start again", async () => {
    const denied = mockJiraBackend({ polls: [{ status: "denied", error: "access_denied" }] });
    await runJson(["--no-wait"], denied.fetchImpl);
    const first = await runJson(["--status"], denied.fetchImpl);
    expect(first.code).toBe(1);
    expect(first.doc.code).toBe("authorization_denied");
    expect(loadPendingJiraAuthorization(workspaceDir)).toBeNull();

    const expired = mockJiraBackend({ polls: [{ status: "expired" }] });
    await runJson(["--no-wait"], expired.fetchImpl);
    const second = await runJson(["--status"], expired.fetchImpl);
    expect(second.doc.code).toBe("authorization_expired");
    expect(stored()).toBeNull();
  });

  test("several sites without --site exit 2 with a jira_site step; --status --site finishes", async () => {
    const { fetchImpl, calls } = mockJiraBackend({ sites: [ACME, GLOBEX] });
    await runJson(["--no-wait"], fetchImpl);

    const choice = await runJson(["--status"], fetchImpl);

    expect(choice.code).toBe(2);
    expect(choice.doc.result).toBe("action_required");
    expect(choice.doc.nextSteps).toEqual([
      expect.objectContaining({
        id: "jira_site",
        command: expect.stringContaining(
          `devintern worker connect jira --status --site ${ACME.url} --json`,
        ),
      }),
      expect.objectContaining({
        id: "jira_site",
        command: expect.stringContaining(
          `devintern worker connect jira --status --site ${GLOBEX.url} --json`,
        ),
      }),
    ]);
    expect(stored()).toBeNull();

    const done = await runJson(["--status", "--site", "globex.atlassian.net"], fetchImpl);
    expect(done.code).toBe(0);
    expect(done.doc.site).toMatchObject({ cloudId: GLOBEX.id });
    expect(stored()).toMatchObject({ cloudId: GLOBEX.id, siteUrl: GLOBEX.url });
    // The approval was exchanged once; the site choice reused the saved tokens.
    expect(relayCalls(calls, "jira-oauth-token")).toHaveLength(1);
  });

  test("an interactive pick chooses among several sites", async () => {
    const { fetchImpl } = mockJiraBackend({ sites: [ACME, GLOBEX] });
    const code = await connectRelayTarget("jira", {
      workingDir: workspaceDir,
      relayUrl: "https://relay.test",
      fetchImpl,
      getAccessToken: async () => "session",
      sleep: async () => {},
      openUrl: async () => {},
      jiraPickSite: async (sites) => sites.find((site) => site.cloudId === GLOBEX.id),
    });
    expect(code).toBe(0);
    expect(stored()?.cloudId).toBe(GLOBEX.id);
  });

  test("an older relay that rejects the token action is a temporary error, not reauth", async () => {
    const { fetchImpl } = mockJiraBackend({
      token: [{ status: 400, body: { error: "unsupported action: jira-oauth-token" } }],
    });
    await runJson(["--no-wait"], fetchImpl);

    const result = await runJson(["--status"], fetchImpl);

    expect(result.code).toBe(1);
    expect(result.doc.code).toBe("relay_too_old");
    expect(result.doc.error).toContain("approval is saved");
    expect(pending().authorized).toBe(true);
    expect(stored()).toBeNull();
  });
});

describe("fallbacks", () => {
  test.each(["disabled", "older"] as const)(
    "a relay without jiraOAuth (%s) uses the API-token flow with a message",
    async (capabilities) => {
      const { fetchImpl, calls } = mockJiraBackend({ capabilities });

      const result = await runJson([], fetchImpl);

      expect(result.code).toBe(0);
      expect(result.doc).toMatchObject({
        result: "connected",
        credential: { kind: "api-token" },
        warnings: [expect.stringContaining("Jira sign-in isn't available on this relay")],
      });
      expect(relayCalls(calls, "jira-oauth-start")).toEqual([]);
      expect(relayCalls(calls, "register-source")).toHaveLength(1);
      expect(output.join("\n")).toContain("WebHooks");
    },
  );

  test("--api-token keeps the ingest-URL flow without probing the relay", async () => {
    const { fetchImpl, calls } = mockJiraBackend();
    const result = await runJson(["--api-token"], fetchImpl);
    expect(result.doc).toMatchObject({ result: "connected", credential: { kind: "api-token" } });
    expect(result.doc.warnings).toBeUndefined();
    expect(relayCalls(calls, "jira-oauth-start")).toEqual([]);
  });

  test("a non-Cloud Jira site falls back to the API-token flow with a notice", async () => {
    const { fetchImpl, calls } = mockJiraBackend();
    const before = process.env.JIRA_BASE_URL;
    process.env.JIRA_BASE_URL = "https://jira.example.com";
    try {
      const dc = await runJson([], fetchImpl);
      expect(dc.doc.credential.kind).toBe("api-token");
      expect(dc.doc.warnings[0]).toContain("not a Jira Cloud site");
      expect(relayCalls(calls, "jira-oauth-start")).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.JIRA_BASE_URL;
      else process.env.JIRA_BASE_URL = before;
    }
  });

  test("a relay that cannot be asked fails with a retryable code", async () => {
    const { fetchImpl } = mockJiraBackend({ capabilities: "error" });
    const result = await runJson([], fetchImpl);
    expect(result.code).toBe(1);
    expect(result.doc.code).toBe("jira_oauth_unknown");
    expect(result.doc.error).toContain("--api-token");
  });

  test("start refused as unsupported falls back to the API-token flow", async () => {
    const { fetchImpl } = mockJiraBackend({
      start: { status: 400, error: "unsupported action: jira-oauth-start" },
    });
    const result = await runJson([], fetchImpl);
    expect(result.code).toBe(0);
    expect(result.doc.credential.kind).toBe("api-token");
  });
});

describe("refresh through the relay", () => {
  async function connected(options: Parameters<typeof mockJiraBackend>[0] = {}) {
    const backend = mockJiraBackend(options);
    await runJson([], backend.fetchImpl, { sleep: async () => {}, openUrl: async () => {} });
    expect(stored()).not.toBeNull();
    const credential = stored()!;
    await saveJiraOAuthCredential(
      { ...credential, expiresAt: Date.now() + 60_000 },
      { workspaceDir },
    );
    return backend;
  }

  test("refreshes a token that is about to expire and keeps the rotated pair", async () => {
    const { fetchImpl, calls } = await connected();
    const token = await getJiraAccessToken({
      workspaceDir,
      refreshTokens: createRelayJiraRefresh({
        accessToken: "session",
        relayUrl: "https://relay.test",
        fetchImpl,
      }),
    });
    expect(token).toBe("jira-access-2");
    expect(relayCalls(calls, "jira-oauth-refresh")[0]).toEqual({
      action: "jira-oauth-refresh",
      refreshToken: "jira-refresh",
      cloudId: ACME.id,
    });
    expect(stored()).toMatchObject({
      accessToken: "jira-access-2",
      refreshToken: "jira-refresh-2",
    });
    expect(calls.directToken).toEqual([]);
  });

  test("invalid_grant marks the connection for reauthorization", async () => {
    const { fetchImpl } = await connected({
      refresh: [{ status: 400, body: { error: "invalid_grant" } }],
    });
    const refreshTokens = createRelayJiraRefresh({
      accessToken: "session",
      relayUrl: "https://relay.test",
      fetchImpl,
    });

    await expect(getJiraAccessToken({ workspaceDir, refreshTokens })).rejects.toBeInstanceOf(
      JiraReauthRequiredError,
    );
    expect(stored()?.needsReauth).toBe(true);
  });

  test("an older relay answering unsupported action is temporary, not reauth", async () => {
    const { fetchImpl } = await connected({
      refresh: [{ status: 400, body: { error: "unsupported action: jira-oauth-refresh" } }],
    });
    const refreshTokens = createRelayJiraRefresh({
      accessToken: "session",
      relayUrl: "https://relay.test",
      fetchImpl,
    });

    // The current token is still valid for a minute, so the call degrades instead of failing.
    expect(await getJiraAccessToken({ workspaceDir, refreshTokens })).toBe("jira-access");
    expect(stored()?.needsReauth).toBeUndefined();
  });
});

describe("--disconnect", () => {
  test("drops the relay route, then deletes the credential and the source", async () => {
    const { fetchImpl, calls } = mockJiraBackend();
    await runJson([], fetchImpl, { sleep: async () => {}, openUrl: async () => {} });
    expect(stored()).not.toBeNull();

    const result = await runJson(["--disconnect"], fetchImpl);

    expect(result.code).toBe(0);
    expect(result.doc).toMatchObject({ target: "jira", result: "disconnected" });
    expect(result.doc.credential).toBeUndefined();
    expect(relayCalls(calls, "disconnect-jira-app")[0]).toMatchObject({ cloudId: ACME.id });
    expect(stored()).toBeNull();
    expect(existsSync(join(workspaceDir, "credentials", "jira.json"))).toBe(false);
    expect(loadRelayState(workspaceDir)?.sources ?? []).toEqual([]);
  });

  test("refreshes worker.owned after connecting and disconnecting", async () => {
    const workerId = `wkr_${"a".repeat(32)}`;
    const { fetchImpl } = mockJiraBackend({
      workerId,
      register: [
        {
          body: {
            cloudId: ACME.id,
            registrations: [
              {
                kind: "source",
                key: "jira",
                createdAt: 1,
                lastEventAt: null,
                ownerWorkerId: workerId,
              },
            ],
          },
        },
      ],
      disconnect: [{ body: { ok: true, registrations: [] } }],
    });

    expect(
      (
        await runJson([], fetchImpl, {
          sleep: async () => {},
          openUrl: async () => {},
        })
      ).code,
    ).toBe(0);
    expect(loadRelayState(workspaceDir)?.worker?.owned).toEqual([{ kind: "source", key: "jira" }]);

    expect((await runJson(["--disconnect"], fetchImpl)).code).toBe(0);
    expect(loadRelayState(workspaceDir)?.worker?.owned).toEqual([]);
  });

  test("keeps the credential when the relay refuses, so a retry can finish", async () => {
    const { fetchImpl } = mockJiraBackend({
      disconnect: [{ status: 500, body: { error: "down" } }],
    });
    await runJson([], fetchImpl, { sleep: async () => {}, openUrl: async () => {} });

    const result = await runJson(["--disconnect"], fetchImpl);

    expect(result.code).toBe(1);
    expect(stored()).not.toBeNull();
  });

  test("with nothing connected it says so and succeeds", async () => {
    const { fetchImpl, calls } = mockJiraBackend();
    const result = await runJson(["--disconnect"], fetchImpl);
    expect(result.code).toBe(0);
    expect(relayCalls(calls, "disconnect-jira-app")).toEqual([]);
  });
});

describe("takeover hints", () => {
  const ref = { kind: "source", key: "jira", team: "platform" } as const;

  test("repeat the mode that ran", () => {
    expect(takeoverCommand(ref, "oauth")).toBe(
      "devintern worker connect jira --team platform --takeover",
    );
    expect(takeoverCommand(ref, "oauth-status")).toBe(
      "devintern worker connect jira --team platform --status --takeover",
    );
    expect(takeoverCommand(ref, "api-token")).toBe(
      "devintern worker connect jira --team platform --api-token --takeover",
    );
  });

  test("name both forms when the mode is unknown", () => {
    const [line] = describeWorkerConflicts([
      { ...ref, ownerWorkerId: "w1", ownerLabel: "laptop", lastSeenAt: "2026-01-01T00:00:00Z" },
    ] as never);
    expect(line).toContain("(OAuth), or");
    expect(line).toContain("--api-token --takeover");
  });
});
