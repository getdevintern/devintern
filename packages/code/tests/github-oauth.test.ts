import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  getGitHubAccessToken,
  getGitHubIdentity,
  GitHubClient,
  githubOAuthCredentialPath,
  GitHubReauthRequiredError,
  GitHubTokenError,
  loadGitHubOAuthCredential,
  resolveGitHubAuth,
  saveGitHubOAuthCredential,
  withoutOAuthSatisfiedKeys,
} from "@devintern/task-trackers";
import type { GitHubOAuthCredential, GitHubTokenRefresh } from "@devintern/task-trackers";

import {
  githubClientToken,
  githubTokenEnv,
  withAgentGitHubToken,
} from "../src/lib/code-host/github/auth";
import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import {
  createRelayGitHubRefresh,
  exchangeGitHubOAuthToken,
} from "../src/lib/relay/github-oauth-token";
import { gitCredentialEnv } from "../src/lib/utils/git-credentials";
import { parseGitHubUser, resolveCommitIdentity } from "../src/lib/utils/git-identity";
import { buildRepoRunEnv } from "../src/lib/workspace/env";
import { createFleetGitHubClientResolver } from "../src/lib/workspace/fleet-event-acquirers";

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

let workspaceDir: string;

function credential(overrides: Partial<GitHubOAuthCredential> = {}): GitHubOAuthCredential {
  return {
    version: 1,
    accessToken: "ghu_stored_access_token",
    refreshToken: "ghr_stored_refresh_token",
    expiresAt: Date.now() + 8 * HOUR,
    userId: 7,
    login: "octocat",
    clientId: "Iv1.test",
    ...overrides,
  };
}

/** A refresh that rotates the pair and records which refresh tokens it spent. */
function rotatingRefresh(delayMs = 0): { spent: string[]; refresh: GitHubTokenRefresh } {
  const spent: string[] = [];
  return {
    spent,
    refresh: async (current) => {
      spent.push(current.refreshToken ?? "");
      await Bun.sleep(delayMs);
      return {
        accessToken: `ghu_rotated_${spent.length}`,
        refreshToken: `ghr_rotated_${spent.length}`,
        expiresAt: Date.now() + 8 * HOUR,
      };
    },
  };
}

/** An environment pointing at the test workspace, with no GitHub token. */
function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { DEVINTERN_WORKSPACE_DIR: workspaceDir, ...extra };
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "devintern-github-oauth-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("credential store", () => {
  test("writes owner-only files, one per team", async () => {
    await saveGitHubOAuthCredential(credential(), { workspaceDir });
    await saveGitHubOAuthCredential(credential({ login: "team-user" }), {
      workspaceDir,
      team: "platform",
    });
    const path = githubOAuthCredentialPath({ workspaceDir });
    expect(path).toBe(join(workspaceDir, "credentials", "github.json"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadGitHubOAuthCredential({ workspaceDir })?.login).toBe("octocat");
    expect(loadGitHubOAuthCredential({ workspaceDir, team: "platform" })?.login).toBe("team-user");
  });

  test("rejects a team name that is not a file name", () => {
    expect(() => githubOAuthCredentialPath({ workspaceDir, team: "../x" })).toThrow(
      "Invalid team name",
    );
  });

  test("reads an incomplete file as no connection", () => {
    mkdirSync(join(workspaceDir, "credentials"), { recursive: true });
    writeFileSync(githubOAuthCredentialPath({ workspaceDir }), '{"version":1}');
    expect(loadGitHubOAuthCredential({ workspaceDir })).toBeNull();
  });
});

describe("precedence", () => {
  test("an explicit GITHUB_TOKEN beats a stored connection", async () => {
    await saveGitHubOAuthCredential(credential(), { workspaceDir });
    expect(resolveGitHubAuth(env({ GITHUB_TOKEN: "ghp_explicit" }))).toEqual({
      kind: "token",
      token: "ghp_explicit",
    });
  });

  test("without a token the stored connection is used", async () => {
    await saveGitHubOAuthCredential(credential(), { workspaceDir });
    const auth = resolveGitHubAuth(env());
    expect(auth?.kind).toBe("oauth");
    expect(auth?.kind === "oauth" && (await auth.getToken())).toBe("ghu_stored_access_token");
  });

  test("resolves nothing without either", () => {
    expect(resolveGitHubAuth(env())).toBeNull();
  });

  test("DEVINTERN_GITHUB_OAUTH=off ignores the stored connection", async () => {
    await saveGitHubOAuthCredential(credential(), { workspaceDir });
    expect(resolveGitHubAuth(env({ DEVINTERN_GITHUB_OAUTH: "off" }))).toBeNull();
  });

  test("a connection satisfies the GitHub tracker's GITHUB_TOKEN requirement", async () => {
    expect(withoutOAuthSatisfiedKeys("github", ["GITHUB_TOKEN"], env())).toEqual(["GITHUB_TOKEN"]);
    await saveGitHubOAuthCredential(credential(), { workspaceDir });
    expect(withoutOAuthSatisfiedKeys("github", ["GITHUB_TOKEN", "GITHUB_REPO"], env())).toEqual([
      "GITHUB_REPO",
    ]);
  });
});

describe("team scoping", () => {
  beforeEach(async () => {
    await saveGitHubOAuthCredential(credential({ login: "workspace-user" }), { workspaceDir });
    await saveGitHubOAuthCredential(credential({ login: "platform-user" }), {
      workspaceDir,
      team: "platform",
    });
  });

  const loginFor = (environment: Record<string, string | undefined>) => {
    const auth = resolveGitHubAuth(environment);
    return auth?.kind === "oauth" ? auth.credential.login : undefined;
  };

  test("a team's own connection wins for its runs", () => {
    expect(loginFor(env({ DEVINTERN_WORKSPACE_TEAM: "platform" }))).toBe("platform-user");
    expect(loginFor(env({ DEVINTERN_GITHUB_CREDENTIAL_TEAM: "platform" }))).toBe("platform-user");
  });

  test("a team without a connection falls back to the workspace one", () => {
    expect(loginFor(env({ DEVINTERN_WORKSPACE_TEAM: "growth" }))).toBe("workspace-user");
    expect(loginFor(env())).toBe("workspace-user");
  });

  test("a repo run uses the team fixed to the repo", () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      '[[teams]]\nname = "platform"\ntracker = "jira"\nrepo = "web"\n',
    );
    expect(loginFor(env({ DEVINTERN_WORKSPACE_REPO: "web" }))).toBe("platform-user");
    expect(loginFor(env({ DEVINTERN_WORKSPACE_REPO: "api" }))).toBe("workspace-user");
  });

  test("a run borrowing a team's credentials names it for the connection", () => {
    const repo = { name: "web", remote: "https://github.com/acme/web.git", env: {} };
    const team = { name: "platform", tracker: "jira", env: {} };
    const runEnv = buildRepoRunEnv(repo as never, team as never, workspaceDir);
    delete runEnv.GITHUB_TOKEN;
    expect(loginFor(runEnv)).toBe("platform-user");
  });
});

describe("refresh", () => {
  test("keeps a token with at least 15 minutes left", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: Date.now() + 16 * MINUTE }), {
      workspaceDir,
    });
    const { spent, refresh } = rotatingRefresh();
    expect(await getGitHubAccessToken({ workspaceDir, refreshTokens: refresh })).toBe(
      "ghu_stored_access_token",
    );
    expect(spent).toEqual([]);
  });

  test("refreshes with less than 15 minutes left and persists the rotated pair", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: Date.now() + 14 * MINUTE }), {
      workspaceDir,
    });
    const { refresh } = rotatingRefresh();
    expect(await getGitHubAccessToken({ workspaceDir, refreshTokens: refresh })).toBe(
      "ghu_rotated_1",
    );
    expect(loadGitHubOAuthCredential({ workspaceDir })).toMatchObject({
      accessToken: "ghu_rotated_1",
      refreshToken: "ghr_rotated_1",
      login: "octocat",
    });
  });

  test("two concurrent refreshes spend the refresh token once", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: Date.now() - MINUTE }), {
      workspaceDir,
    });
    const { spent, refresh } = rotatingRefresh(100);
    const tokens = await Promise.all([
      getGitHubAccessToken({ workspaceDir, refreshTokens: refresh }),
      getGitHubAccessToken({ workspaceDir, refreshTokens: refresh }),
    ]);
    expect(tokens).toEqual(["ghu_rotated_1", "ghu_rotated_1"]);
    expect(spent).toEqual(["ghr_stored_refresh_token"]);
  });

  test.each(["reauth_required", "bad_refresh_token"])("%s sets needsReauth", async (code) => {
    await saveGitHubOAuthCredential(credential({ expiresAt: Date.now() - MINUTE }), {
      workspaceDir,
      team: "platform",
    });
    const refreshTokens: GitHubTokenRefresh = async () => {
      throw new GitHubTokenError(400, code);
    };
    const attempt = getGitHubAccessToken({ workspaceDir, team: "platform", refreshTokens });
    await expect(attempt).rejects.toThrow("devintern worker connect github --team platform");
    expect(loadGitHubOAuthCredential({ workspaceDir, team: "platform" })?.needsReauth).toBe(true);
    // Later calls fail without spending anything.
    await expect(getGitHubAccessToken({ workspaceDir, team: "platform" })).rejects.toBeInstanceOf(
      GitHubReauthRequiredError,
    );
  });

  test("a dead grant is the user's to fix and opts out of error tracking", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: 0 }), { workspaceDir });
    const refreshTokens: GitHubTokenRefresh = async () => {
      throw new GitHubTokenError(400, "bad_refresh_token");
    };
    // Both ways in: the refusal that marks the connection, and the stored mark.
    for (const options of [{ workspaceDir, refreshTokens }, { workspaceDir }]) {
      await expect(getGitHubAccessToken(options)).rejects.toMatchObject({
        name: "GitHubReauthRequiredError",
        reportToErrorTracking: false,
      });
    }
  });

  test("a transient failure keeps a still-valid token and the connection", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: Date.now() + 5 * MINUTE }), {
      workspaceDir,
    });
    const refreshTokens: GitHubTokenRefresh = async () => {
      throw new GitHubTokenError(502, "upstream_error");
    };
    expect(await getGitHubAccessToken({ workspaceDir, refreshTokens })).toBe(
      "ghu_stored_access_token",
    );
    expect(loadGitHubOAuthCredential({ workspaceDir })?.needsReauth).toBeUndefined();
  });
});

describe("relay refresh", () => {
  const relay = (status: number, body: unknown) => {
    const requests: unknown[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return Response.json(body, { status });
    }) as unknown as typeof fetch;
    return {
      requests,
      refresh: createRelayGitHubRefresh({
        accessToken: "session",
        relayUrl: "https://relay.test",
        fetchImpl,
        now: () => 1_000,
      }),
    };
  };

  /** The relay's token body. */
  const relayBody = {
    accessToken: "ghu_new",
    expiresAt: 28_801_000,
    refreshToken: "ghr_new",
    refreshTokenExpiresAt: 101_000,
    login: "octocat",
    userId: 7,
  };

  test("calls github-oauth-refresh and reads the token set", async () => {
    const { requests, refresh } = relay(200, relayBody);
    expect(await refresh(credential(), { workspaceDir })).toEqual({
      accessToken: "ghu_new",
      refreshToken: "ghr_new",
      expiresAt: 28_801_000,
      refreshTokenExpiresAt: 101_000,
    });
    expect(requests[0]).toMatchObject({
      action: "github-oauth-refresh",
      refreshToken: "ghr_stored_refresh_token",
    });
  });

  test("accepts accessTokenExpiresAt from an older relay", async () => {
    const { expiresAt, ...body } = relayBody;
    const { refresh } = relay(200, { ...body, accessTokenExpiresAt: expiresAt });
    expect(await refresh(credential(), { workspaceDir })).toMatchObject({ expiresAt });
  });

  test("reads a non-expiring token", async () => {
    const { refresh } = relay(200, { accessToken: "ghu_forever", login: "octocat", userId: 7 });
    expect(await refresh(credential(), { workspaceDir })).toEqual({ accessToken: "ghu_forever" });
  });

  test("a non-expiring response drops the old expiry and refresh token", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: 0 }), { workspaceDir });
    const { refresh } = relay(200, { accessToken: "ghu_forever", login: "octocat", userId: 7 });
    expect(await getGitHubAccessToken({ workspaceDir, refreshTokens: refresh })).toBe(
      "ghu_forever",
    );
    const stored = loadGitHubOAuthCredential({ workspaceDir });
    expect(stored?.accessToken).toBe("ghu_forever");
    expect(stored?.refreshToken).toBeUndefined();
    expect(stored?.expiresAt).toBeUndefined();
    expect(stored?.refreshTokenExpiresAt).toBeUndefined();
  });

  test("passes reauth_required through so the connection is marked", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: 0 }), { workspaceDir });
    const { refresh } = relay(400, { error: "reauth_required" });
    await expect(
      getGitHubAccessToken({ workspaceDir, refreshTokens: refresh }),
    ).rejects.toBeInstanceOf(GitHubReauthRequiredError);
    expect(loadGitHubOAuthCredential({ workspaceDir })?.needsReauth).toBe(true);
  });

  test("an older relay is a transient failure", async () => {
    const { refresh } = relay(400, { error: "unsupported action" });
    await expect(refresh(credential(), { workspaceDir })).rejects.toMatchObject({
      code: "relay_too_old",
    });
  });
});

describe("non-expiring token", () => {
  const nonExpiring = () => credential({ refreshToken: undefined, expiresAt: undefined });
  let originalFetch: typeof fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    await saveGitHubOAuthCredential(nonExpiring(), { workspaceDir });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const respondWith = (status: number) => {
    globalThis.fetch = (async () =>
      Response.json({ message: "x" }, { status })) as unknown as typeof fetch;
  };

  const needsReauth = () => loadGitHubOAuthCredential({ workspaceDir })?.needsReauth;

  const issuesClient = () => {
    const auth = resolveGitHubAuth(env());
    if (!auth) throw new Error("no connection");
    return new GitHubClient({ token: githubClientToken(auth), owner: "acme", repo: "web" });
  };

  test("is stored and never refreshed", async () => {
    const { spent, refresh } = rotatingRefresh();
    expect(
      await getGitHubAccessToken({
        workspaceDir,
        refreshTokens: refresh,
        minValidityMs: 24 * HOUR,
      }),
    ).toBe("ghu_stored_access_token");
    expect(spent).toEqual([]);
  });

  test("a 401 to the Issues client sets needsReauth", async () => {
    respondWith(401);
    await expect(issuesClient().getIssue(1)).rejects.toThrow("401");
    expect(needsReauth()).toBe(true);
    await expect(getGitHubAccessToken({ workspaceDir })).rejects.toBeInstanceOf(
      GitHubReauthRequiredError,
    );
  });

  test("a 401 to the reviews client sets needsReauth", async () => {
    respondWith(401);
    const client = new GitHubReviewsClient({ authMode: "token-only", env: env() });
    await expect(client.getPullRequest("acme", "web", 1)).rejects.toThrow("401");
    expect(needsReauth()).toBe(true);
  });

  test("a 403 keeps the connection", async () => {
    respondWith(403);
    await expect(issuesClient().getIssue(1)).rejects.toThrow("403");
    expect(needsReauth()).toBeUndefined();
  });

  test("a 401 to a token with a refresh token keeps the connection", async () => {
    await saveGitHubOAuthCredential(credential(), { workspaceDir });
    respondWith(401);
    await expect(issuesClient().getIssue(1)).rejects.toThrow("401");
    expect(needsReauth()).toBeUndefined();
  });

  test("a 401 to a replaced token keeps the new connection", async () => {
    const auth = resolveGitHubAuth(env());
    await saveGitHubOAuthCredential(
      { ...nonExpiring(), accessToken: "ghu_reconnected" },
      { workspaceDir },
    );
    if (auth?.kind === "oauth") await auth.reportRejected("ghu_stored_access_token");
    expect(needsReauth()).toBeUndefined();
  });
});

describe("fleet client resolver", () => {
  const keys = ["GITHUB_TOKEN", "DEVINTERN_WORKSPACE_TEAM", "DEVINTERN_GITHUB_OAUTH"] as const;
  let saved: Array<string | undefined>;

  beforeEach(() => {
    saved = keys.map((key) => process.env[key]);
    for (const key of keys) delete process.env[key];
  });

  afterEach(() => {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
  });

  test("picks up connections made after the first resolve", async () => {
    process.env.DEVINTERN_WORKSPACE_TEAM = "platform";
    const resolve = createFleetGitHubClientResolver(
      { repos: [], teams: [] } as unknown as Parameters<typeof createFleetGitHubClientResolver>[0],
      workspaceDir,
      true,
      GitHubReviewsClient,
    );
    const token = () => resolve("acme/web").getToken("acme", "web");
    await expect(token()).rejects.toThrow("No GitHub authentication configured");

    await saveGitHubOAuthCredential(credential({ accessToken: "ghu_workspace" }), { workspaceDir });
    expect(await token()).toBe("ghu_workspace");
    const connected = resolve("acme/web");
    expect(resolve("acme/web")).toBe(connected);

    await saveGitHubOAuthCredential(credential({ accessToken: "ghu_team" }), {
      workspaceDir,
      team: "platform",
    });
    expect(await token()).toBe("ghu_team");
  });
});

describe("consumers", () => {
  beforeEach(async () => {
    await saveGitHubOAuthCredential(credential(), { workspaceDir });
  });

  test("git gets the token in memory, never in argv or config values", () => {
    const result = gitCredentialEnv(["push", "origin", "main"], env(), { hasHelper: () => false });
    expect(result.GITHUB_TOKEN).toBe("ghu_stored_access_token");
    expect(result.GIT_CONFIG_KEY_0).toBe("credential.https://github.com.helper");
    expect(result.GIT_CONFIG_VALUE_0).not.toContain("ghu_");
  });

  test("a user's own git credential helper is left alone", () => {
    const base = env();
    expect(gitCredentialEnv(["fetch"], base, { hasHelper: () => true })).toBe(base);
  });

  test("an injected token is resolved from the store again by a nested process", async () => {
    const child = await githubTokenEnv(env());
    expect(child.GITHUB_TOKEN).toBe("ghu_stored_access_token");
    expect(resolveGitHubAuth(child)?.kind).toBe("oauth");
    // A value the user sets afterwards is explicit again.
    expect(resolveGitHubAuth({ ...child, GITHUB_TOKEN: "ghp_mine" })?.kind).toBe("token");
  });

  test("agent spawns get the token; an explicit one leaves them untouched", async () => {
    const options = { spawnOptions: { env: { PATH: "/bin" } } };
    const added = await withAgentGitHubToken(options, env());
    expect(added.spawnOptions.env).toMatchObject({
      PATH: "/bin",
      GITHUB_TOKEN: "ghu_stored_access_token",
    });
    expect(await withAgentGitHubToken(options, env({ GITHUB_TOKEN: "ghp_mine" }))).toBe(options);
  });

  test("the reviews client asks the store before each request", async () => {
    const client = new GitHubReviewsClient({ authMode: "token-only", env: env() });
    expect(await client.getToken("acme", "web")).toBe("ghu_stored_access_token");
    await saveGitHubOAuthCredential(credential({ accessToken: "ghu_later" }), { workspaceDir });
    expect(await client.getToken("acme", "web")).toBe("ghu_later");
  });

  test("the Issues client calls its token getter for every request", async () => {
    const seen: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).Authorization ?? "");
      return Response.json({ number: 1 });
    }) as unknown as typeof fetch;
    try {
      let next = 0;
      const client = new GitHubClient({
        token: async () => `ghu_${++next}`,
        owner: "acme",
        repo: "web",
      });
      await client.getIssue(1);
      await client.getIssue(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(seen).toEqual(["Bearer ghu_1", "Bearer ghu_2"]);
  });
});

/** A connection saved while GitHub's `GET /user` was failing. */
function anonymousCredential(
  overrides: Partial<GitHubOAuthCredential> = {},
): GitHubOAuthCredential {
  const { login: _login, userId: _userId, ...rest } = credential(overrides);
  return rest;
}

/** The relay's token response body, minus the identity it may omit. */
const relayTokens = {
  accessToken: "ghu_new",
  expiresAt: 28_801_000,
  refreshToken: "ghr_new",
  refreshTokenExpiresAt: 15_897_601_000,
};

/** A `GET /user` stub that records the Authorization header of each call. */
function userApi(respond: () => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push((init.headers as Record<string, string>).Authorization ?? "");
    return respond();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const octocat = () => Response.json({ id: 7, login: "octocat" });
const unavailable = () => new Response("", { status: 502 });

describe("optional identity", () => {
  const stored = () => loadGitHubOAuthCredential({ workspaceDir });

  test("a token response without login/userId is parsed and saved", async () => {
    const requests: unknown[] = [];
    const tokens = await exchangeGitHubOAuthToken(
      { state: "state-1", relayUrl: "https://relay.test" },
      {
        accessToken: "session",
        fetchImpl: (async (_url: string, init: RequestInit) => {
          requests.push(JSON.parse(String(init.body)));
          return Response.json(relayTokens);
        }) as unknown as typeof fetch,
      },
    );
    expect(requests).toEqual([{ action: "github-oauth-token", state: "state-1" }]);
    expect(tokens).not.toHaveProperty("login");
    expect(tokens).not.toHaveProperty("userId");

    await saveGitHubOAuthCredential(
      { version: 1, clientId: "Iv1.test", ...tokens },
      { workspaceDir },
    );
    expect(stored()?.accessToken).toBe("ghu_new");
    expect(stored()?.refreshToken).toBe("ghr_new");
    expect(resolveGitHubAuth(env())?.kind).toBe("oauth");
  });

  test("a token response with login/userId keeps them", async () => {
    const tokens = await exchangeGitHubOAuthToken(
      { state: "state-1", relayUrl: "https://relay.test" },
      {
        accessToken: "session",
        fetchImpl: (async () =>
          Response.json({
            ...relayTokens,
            login: "octocat",
            userId: 7,
          })) as unknown as typeof fetch,
      },
    );
    expect(tokens).toEqual({ ...relayTokens, login: "octocat", userId: 7 });
  });

  test("token resolution backfills the identity and persists it", async () => {
    await saveGitHubOAuthCredential(anonymousCredential(), { workspaceDir });
    const api = userApi(octocat);
    const options = { workspaceDir, fetchImpl: api.fetchImpl };
    expect(await getGitHubAccessToken(options)).toBe("ghu_stored_access_token");
    expect(stored()).toMatchObject({ login: "octocat", userId: 7 });
    expect(await getGitHubIdentity(options)).toEqual({ login: "octocat", userId: 7 });
    expect(api.calls).toEqual(["Bearer ghu_stored_access_token"]);
  });

  test("a failed backfill leaves the tokens usable and is tried again later", async () => {
    await saveGitHubOAuthCredential(anonymousCredential(), { workspaceDir });
    let respond: () => Response = () => {
      throw new Error("network down");
    };
    const api = userApi(() => respond());
    let time = Date.now();
    const options = { workspaceDir, fetchImpl: api.fetchImpl, now: () => time };

    expect(await getGitHubAccessToken(options)).toBe("ghu_stored_access_token");
    respond = unavailable;
    expect(await getGitHubIdentity(options)).toBeNull();
    expect(stored()).toEqual(anonymousCredential({ expiresAt: stored()?.expiresAt }));

    // Not on every request, but again once the retry interval has passed.
    respond = octocat;
    await getGitHubAccessToken(options);
    expect(api.calls).toHaveLength(2);
    time += 6 * MINUTE;
    await getGitHubAccessToken(options);
    expect(stored()?.login).toBe("octocat");
  });

  test.each([{ id: 7 }, { login: "octocat" }, { id: 7, login: "" }])(
    "an incomplete GET /user response (%j) is not an identity",
    async (body) => {
      await saveGitHubOAuthCredential(anonymousCredential(), { workspaceDir });
      const api = userApi(() => Response.json(body));
      expect(await getGitHubIdentity({ workspaceDir, fetchImpl: api.fetchImpl })).toBeNull();
      expect(stored()).not.toHaveProperty("login");
      expect(stored()).not.toHaveProperty("userId");
    },
  );

  test("backfill keeps tokens rotated while GET /user was in flight", async () => {
    await saveGitHubOAuthCredential(anonymousCredential(), { workspaceDir });
    const api = userApi(async () => {
      await saveGitHubOAuthCredential(
        anonymousCredential({ accessToken: "ghu_rotated", refreshToken: "ghr_rotated" }),
        { workspaceDir },
      );
      return octocat();
    });
    await getGitHubIdentity({ workspaceDir, fetchImpl: api.fetchImpl });
    expect(stored()).toMatchObject({
      accessToken: "ghu_rotated",
      refreshToken: "ghr_rotated",
      login: "octocat",
      userId: 7,
    });
  });

  test("backfill does not label a newer authorization with the old user", async () => {
    await saveGitHubOAuthCredential(anonymousCredential({ authorizationState: "first" }), {
      workspaceDir,
    });
    const api = userApi(async () => {
      await saveGitHubOAuthCredential(anonymousCredential({ authorizationState: "second" }), {
        workspaceDir,
      });
      return octocat();
    });
    expect(await getGitHubIdentity({ workspaceDir, fetchImpl: api.fetchImpl })).toBeNull();
    expect(stored()).not.toHaveProperty("login");
  });

  test("a refresh keeps a stored identity", async () => {
    await saveGitHubOAuthCredential(credential({ expiresAt: Date.now() + MINUTE }), {
      workspaceDir,
    });
    const { refresh } = rotatingRefresh();
    await getGitHubAccessToken({ workspaceDir, refreshTokens: refresh });
    expect(stored()).toMatchObject({
      refreshToken: "ghr_rotated_1",
      login: "octocat",
      userId: 7,
    });
  });

  test("no commit identity is built from missing values", async () => {
    expect(parseGitHubUser({ id: 7 })).toBeUndefined();
    expect(parseGitHubUser({ id: 7, login: "", name: "Octo Cat" })).toBeUndefined();
    expect(parseGitHubUser({ login: "octocat", name: "Octo Cat" })).toBeUndefined();

    await saveGitHubOAuthCredential(anonymousCredential(), { workspaceDir });
    const api = userApi(unavailable);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = api.fetchImpl;
    try {
      const identity = await resolveCommitIdentity(env(), {
        deps: {
          fetch: api.fetchImpl,
          cachePath: join(workspaceDir, "git-identity.json"),
          remoteUrl: () => undefined,
        },
      });
      expect(identity.source).toBe("fallback");
      expect(`${identity.name} ${identity.email}`).not.toContain("undefined");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
