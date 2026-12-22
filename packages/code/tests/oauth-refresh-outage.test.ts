import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  getGitHubAccessToken,
  loadGitHubOAuthCredential,
  saveGitHubOAuthCredential,
} from "@devintern/task-trackers";
import type { GitHubOAuthCredential } from "@devintern/task-trackers";

import { createRelayGitHubRefresh } from "../src/lib/relay/github-oauth-token";
import { createRelayJiraRefresh } from "../src/lib/relay/jira-oauth-token";
import { createRelayLinearRefresh } from "../src/lib/relay/linear-oauth-token";
import { createRelaySentryRefresh } from "../src/lib/relay/sentry-oauth-token";
import { authSessionPath } from "../src/lib/relay/state";

const MINUTE = 60 * 1000;
const relayUrl = "https://relay.test";
const originalFetch = globalThis.fetch;
let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "oauth-outage-"));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** A stored DevIntern session that needs no refresh, so one request checks it. */
function signIn(): void {
  const path = authSessionPath(workspaceDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      accessToken: "session-access",
      refreshToken: "session-refresh",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      user: { id: "user-1", email: null, createdAt: null },
    }),
  );
}

/** Every request fails as it does without DNS. */
function goOffline(): void {
  globalThis.fetch = (async () => {
    throw new TypeError("getaddrinfo EAI_AGAIN auth.test");
  }) as unknown as typeof fetch;
}

function githubCredential(overrides: Partial<GitHubOAuthCredential> = {}): GitHubOAuthCredential {
  return {
    version: 1,
    accessToken: "ghu_stored",
    refreshToken: "ghr_stored",
    expiresAt: Date.now() - MINUTE,
    clientId: "Iv1.test",
    ...overrides,
  };
}

type Refresh = () => Promise<unknown>;

/** Each provider's relay refresh; only the fields a refresh reads are filled in. */
const providers: Array<[string, Refresh]> = [
  ["GitHub", () => createRelayGitHubRefresh({ relayUrl })(githubCredential(), { workspaceDir })],
  [
    "Jira",
    () =>
      createRelayJiraRefresh({ relayUrl })({ refreshToken: "r", cloudId: "c" } as never, {
        workspaceDir,
      }),
  ],
  [
    "Linear",
    () =>
      createRelayLinearRefresh({ relayUrl })({ refreshToken: "r", organizationId: "o" } as never, {
        workspaceDir,
      }),
  ],
  [
    "Sentry",
    () =>
      createRelaySentryRefresh({ relayUrl })(
        { refreshToken: "r", installationId: "i" } as never,
        workspaceDir,
      ),
  ],
];

describe.each(providers)("%s refresh", (provider, refresh) => {
  test("reports an unreachable sign-in server as transient", async () => {
    signIn();
    goOffline();

    const error = (await refresh().catch((thrown: unknown) => thrown)) as Error;

    expect(error).toMatchObject({ status: 503, code: "auth_unreachable" });
    expect(error.message).toContain(
      `Could not refresh the ${provider} token: the DevIntern sign-in server is unreachable`,
    );
    expect(error.message).toContain("EAI_AGAIN");
    expect(error.message).not.toMatch(/worker (login|connect)|_TOKEN|_API_KEY|session-/);
  });

  test("still asks to sign in when there is no session", async () => {
    goOffline();

    await expect(refresh()).rejects.toMatchObject({
      status: 503,
      code: "relay_unavailable",
      message: expect.stringContaining("devintern worker login"),
    });
  });
});

describe("GitHub refresh during an outage", () => {
  const token = () =>
    getGitHubAccessToken({
      workspaceDir,
      refreshTokens: createRelayGitHubRefresh({ relayUrl }),
    });

  test("does not mark an expired connection for re-authorization", async () => {
    signIn();
    goOffline();
    await saveGitHubOAuthCredential(githubCredential(), { workspaceDir });

    await expect(token()).rejects.toMatchObject({ code: "auth_unreachable" });
    expect(loadGitHubOAuthCredential({ workspaceDir })?.needsReauth).toBeUndefined();
  });

  test("still returns a token inside the refresh margin", async () => {
    signIn();
    goOffline();
    await saveGitHubOAuthCredential(
      githubCredential({ expiresAt: Date.now() + 5 * MINUTE, login: "octocat", userId: 7 }),
      { workspaceDir },
    );

    expect(await token()).toBe("ghu_stored");
    expect(loadGitHubOAuthCredential({ workspaceDir })?.needsReauth).toBeUndefined();
  });
});
