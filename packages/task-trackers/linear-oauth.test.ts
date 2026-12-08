import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LinearClient } from "./src/clients/linear.ts";
import { parseTrackerConfigFromEnv } from "./src/config/load-tracker-config.ts";
import { getMissingRequiredEnv } from "./src/config/tracker-meta.ts";
import {
  getLinearAccessToken,
  LINEAR_TOKEN_URL,
  LinearReauthRequiredError,
  linearOAuthCredentialPath,
  loadLinearOAuthCredential,
  resolveLinearAuth,
  saveLinearOAuthCredential,
} from "./src/linear-oauth/index.ts";
import type { LinearOAuthCredential } from "./src/linear-oauth/index.ts";

const HOUR = 60 * 60 * 1000;
let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "linear-oauth-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function credential(overrides: Partial<LinearOAuthCredential> = {}): LinearOAuthCredential {
  return {
    version: 1,
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: Date.now() + 24 * HOUR,
    organizationId: "org-1",
    organizationName: "Acme",
    appUserId: "app-user-1",
    scopes: ["read", "write"],
    clientId: "client-1",
    ...overrides,
  };
}

/** A token endpoint that records each form body it receives. */
function tokenEndpoint(status = 200, body?: unknown) {
  const requests: URLSearchParams[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe(LINEAR_TOKEN_URL);
    requests.push(new URLSearchParams(String(init?.body)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json(
      body ?? { access_token: "access-2", refresh_token: "refresh-2", expires_in: 86_400 },
      { status },
    );
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe("Linear OAuth token store", () => {
  test("round-trips an owner-only file and leaves no temp or lock files", async () => {
    const stored = credential();
    await saveLinearOAuthCredential(stored, { workspaceDir });
    await saveLinearOAuthCredential(stored, { workspaceDir, team: "growth" });

    expect(loadLinearOAuthCredential({ workspaceDir })).toEqual(stored);
    const path = linearOAuthCredentialPath({ workspaceDir, team: "growth" });
    expect(path).toBe(join(workspaceDir, "credentials", "linear-growth.json"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(workspaceDir, "credentials")).sort()).toEqual([
      "linear-growth.json",
      "linear.json",
    ]);
  });

  test("rejects team names that are not file-name safe", () => {
    expect(() => linearOAuthCredentialPath({ workspaceDir, team: "../x" })).toThrow(
      "Invalid team name",
    );
  });

  test("uses a token with more than an hour left without refreshing", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() + 2 * HOUR }), {
      workspaceDir,
    });
    const { fetchImpl, requests } = tokenEndpoint();

    expect(await getLinearAccessToken({ workspaceDir, fetchImpl })).toBe("access-1");
    expect(requests).toHaveLength(0);
  });

  test("persists the rotated pair before the access token is used", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() + HOUR / 2 }), {
      workspaceDir,
    });
    const { fetchImpl, requests } = tokenEndpoint();
    let storedAtUse: LinearOAuthCredential | null = null;
    const client = new LinearClient({
      getAccessToken: () => getLinearAccessToken({ workspaceDir, fetchImpl }),
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        storedAtUse = loadLinearOAuthCredential({ workspaceDir });
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer access-2");
        return Response.json({ data: { viewer: { id: "u", organization: { id: "o" } } } });
      }) as typeof fetch,
    });

    await client.getViewer();

    expect(storedAtUse!).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    expect(Object.fromEntries(requests[0]!)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
      client_id: "client-1",
    });
  });

  test("two concurrent refreshes make one network refresh", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl, requests } = tokenEndpoint();

    const tokens = await Promise.all([
      getLinearAccessToken({ workspaceDir, fetchImpl }),
      getLinearAccessToken({ workspaceDir, fetchImpl }),
    ]);

    expect(tokens).toEqual(["access-2", "access-2"]);
    expect(requests).toHaveLength(1);
  });

  test("invalid_grant marks the credential and says how to reconnect", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), {
      workspaceDir,
      team: "growth",
    });
    const { fetchImpl, requests } = tokenEndpoint(400, { error: "invalid_grant" });
    const refresh = () => getLinearAccessToken({ workspaceDir, team: "growth", fetchImpl });

    await expect(refresh()).rejects.toThrow("devintern worker connect linear --team growth");
    expect(loadLinearOAuthCredential({ workspaceDir, team: "growth" })?.needsReauth).toBe(true);
    await expect(refresh()).rejects.toBeInstanceOf(LinearReauthRequiredError);
    expect(requests).toHaveLength(1);
  });

  test("a transient refresh failure keeps a still-valid token", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() + HOUR / 2 }), {
      workspaceDir,
    });
    const { fetchImpl } = tokenEndpoint(503, {});

    expect(await getLinearAccessToken({ workspaceDir, fetchImpl })).toBe("access-1");
    expect(loadLinearOAuthCredential({ workspaceDir })?.needsReauth).toBeUndefined();
  });
});

describe("Linear credential precedence", () => {
  const env = (extra: Record<string, string> = {}) => ({
    DEVINTERN_WORKSPACE_DIR: workspaceDir,
    ...extra,
  });

  test("OAuth wins over LINEAR_API_KEY", async () => {
    expect(resolveLinearAuth(env({ LINEAR_API_KEY: "key" }))?.kind).toBe("api-key");
    await saveLinearOAuthCredential(credential(), { workspaceDir });
    expect(resolveLinearAuth(env({ LINEAR_API_KEY: "key" }))?.kind).toBe("oauth");
  });

  test("a team prefers its own connection, then its key, then the workspace one", async () => {
    await saveLinearOAuthCredential(credential(), { workspaceDir });
    const team = env({ DEVINTERN_WORKSPACE_TEAM: "growth", LINEAR_API_KEY: "key" });

    expect(resolveLinearAuth(team)?.kind).toBe("api-key");
    expect(resolveLinearAuth(env({ DEVINTERN_WORKSPACE_TEAM: "growth" }))?.kind).toBe("oauth");

    await saveLinearOAuthCredential(credential({ organizationName: "Growth" }), {
      workspaceDir,
      team: "growth",
    });
    const auth = resolveLinearAuth(team);
    expect(auth?.kind === "oauth" && auth.credential.organizationName).toBe("Growth");
  });

  test("a run without a team finds the only or repo-fixed Linear team's connection", async () => {
    const config = (teams: string) => writeFileSync(join(workspaceDir, "workspace.toml"), teams);
    const team = (name: string, repo?: string) =>
      `[[teams]]\nname = "${name}"\ntracker = "linear"\n${repo ? `repo = "${repo}"\n` : ""}`;
    await saveLinearOAuthCredential(credential(), { workspaceDir, team: "growth" });

    config(team("growth"));
    expect(resolveLinearAuth(env({ LINEAR_API_KEY: "key" }))?.kind).toBe("oauth");

    config(team("growth", "web") + team("core"));
    expect(resolveLinearAuth(env({ DEVINTERN_WORKSPACE_REPO: "web" }))?.kind).toBe("oauth");
    expect(resolveLinearAuth(env({ DEVINTERN_WORKSPACE_REPO: "api" }))).toBeNull();
    expect(resolveLinearAuth(env({ DEVINTERN_LINEAR_CREDENTIAL_TEAM: "growth" }))?.kind).toBe(
      "oauth",
    );
  });

  test("with Linear teams, a key beats a leftover workspace-wide connection", async () => {
    const team = (name: string, repo?: string) =>
      `[[teams]]\nname = "${name}"\ntracker = "linear"\n${repo ? `repo = "${repo}"\n` : ""}`;
    writeFileSync(join(workspaceDir, "workspace.toml"), team("web", "web") + team("core"));
    await saveLinearOAuthCredential(credential(), { workspaceDir });

    for (const extra of [{}, { DEVINTERN_WORKSPACE_REPO: "web" }]) {
      expect(resolveLinearAuth(env({ LINEAR_API_KEY: "key", ...extra }))?.kind).toBe("api-key");
    }
    expect(resolveLinearAuth(env())?.kind).toBe("oauth");
  });

  test("the shared tracker config ignores the worker's connection", async () => {
    const saved = { ...process.env };
    try {
      await saveLinearOAuthCredential(credential(), { workspaceDir });
      process.env.TASK_TRACKER = "linear";
      process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
      delete process.env.DEVINTERN_WORKSPACE_TEAM;
      process.env.LINEAR_API_KEY = "key";

      expect(parseTrackerConfigFromEnv().linear).toMatchObject({ apiKey: "key" });
      expect(parseTrackerConfigFromEnv().linear).not.toHaveProperty("getAccessToken");

      delete process.env.LINEAR_API_KEY;
      expect(() => parseTrackerConfigFromEnv()).toThrow(/LINEAR_API_KEY/);
      expect(getMissingRequiredEnv("linear", process.env)).toEqual(["LINEAR_API_KEY"]);
    } finally {
      process.env = saved;
    }
  });
});
