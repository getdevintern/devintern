import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getLinearAccessToken,
  LinearReauthRequiredError,
  loadLinearOAuthCredential,
  saveLinearOAuthCredential,
} from "@devintern/task-trackers";
import type { LinearOAuthCredential } from "@devintern/task-trackers";

import { createRelayLinearRefresh } from "../src/lib/relay/linear-oauth-token";
import { authSessionPath, saveRelayState } from "../src/lib/relay/state";
import { resolveLinearAuthForApi } from "../src/lib/trackers/linear/auth";

const HOUR = 60 * 60 * 1000;
let workspaceDir: string;
let savedRelayUrl: string | undefined;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "linear-refresh-"));
  savedRelayUrl = process.env.WORKER_RELAY_URL;
  delete process.env.WORKER_RELAY_URL;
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
});

afterEach(() => {
  if (savedRelayUrl === undefined) delete process.env.WORKER_RELAY_URL;
  else process.env.WORKER_RELAY_URL = savedRelayUrl;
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

/** A relay that records the refresh request and answers with a token pair. */
function relayFetch(answer: { status?: number; body?: unknown } = {}, onRequest?: () => void) {
  const calls: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> =
    [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("Authorization"),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    onRequest?.();
    return Response.json(
      answer.body ?? {
        accessToken: "access-2",
        refreshToken: "refresh-2",
        expiresIn: 86_400,
        scope: "read write",
        tokenType: "Bearer",
      },
      { status: answer.status ?? 200 },
    );
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const saved = () => loadLinearOAuthCredential({ workspaceDir });

describe("Linear OAuth refresh through the relay", () => {
  test("rotates the pair through the relay and persists it", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() + HOUR / 2 }), {
      workspaceDir,
    });
    const { fetchImpl, calls } = relayFetch();

    const token = await getLinearAccessToken({
      workspaceDir,
      refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
    });

    expect(token).toBe("access-2");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "https://relay.test/v1/connect",
      authorization: "Bearer session",
      body: {
        action: "linear-oauth-refresh",
        refreshToken: "refresh-1",
        organizationId: "org-1",
      },
    });
    expect(saved()).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    expect(saved()?.needsReauth).toBeUndefined();
  });

  test("the API credential resolves with a relay-backed refresh", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl, calls } = relayFetch();

    const auth = resolveLinearAuthForApi(
      { DEVINTERN_WORKSPACE_DIR: workspaceDir },
      { accessToken: "session", fetchImpl },
    );
    if (auth?.kind !== "oauth") throw new Error("expected an OAuth credential");
    const clientAuth = auth.clientAuth;
    if (!("getAccessToken" in clientAuth)) throw new Error("expected a refreshable credential");
    expect(await clientAuth.getAccessToken()).toBe("access-2");
    expect(calls[0]!.body).toMatchObject({ action: "linear-oauth-refresh" });
  });

  test("invalid_grant needs re-authorization", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl } = relayFetch({ status: 400, body: { error: "invalid_grant" } });

    const refresh = () =>
      getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      });

    await expect(refresh()).rejects.toBeInstanceOf(LinearReauthRequiredError);
    expect(saved()?.needsReauth).toBe(true);
  });

  test("any 400 response needs re-authorization", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl } = relayFetch({ status: 400, body: { error: "invalid_client" } });

    await expect(
      getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      }),
    ).rejects.toBeInstanceOf(LinearReauthRequiredError);
    expect(saved()?.needsReauth).toBe(true);
  });

  test("an unregistered organization (403) needs re-authorization", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl } = relayFetch({
      status: 403,
      body: { error: "organization_not_registered" },
    });

    await expect(
      getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      }),
    ).rejects.toBeInstanceOf(LinearReauthRequiredError);
    expect(saved()?.needsReauth).toBe(true);
  });

  test("an older relay without the refresh action does not need re-authorization", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() + HOUR / 2 }), {
      workspaceDir,
    });
    const { fetchImpl } = relayFetch({
      status: 400,
      body: { error: "unsupported action: linear-oauth-refresh" },
    });

    expect(
      await getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      }),
    ).toBe("access-1");
    expect(saved()?.needsReauth).toBeUndefined();
  });

  test("an older relay names the fix when the token is already spent", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl } = relayFetch({
      status: 400,
      body: { error: "unsupported action: linear-oauth-refresh" },
    });

    await expect(
      getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      }),
    ).rejects.toThrow(/Update the relay/);
    expect(saved()?.needsReauth).toBeUndefined();
  });

  test("a 502 inside the margin keeps the current token", async () => {
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() + HOUR / 2 }), {
      workspaceDir,
    });
    const { fetchImpl } = relayFetch({ status: 502, body: { error: "linear_unavailable" } });

    expect(
      await getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      }),
    ).toBe("access-1");
    expect(saved()?.needsReauth).toBeUndefined();
  });

  test("without a relay it fails transiently and never calls Linear", async () => {
    rmSync(join(workspaceDir, "state"), { recursive: true, force: true });
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl, calls } = relayFetch();

    await expect(
      getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      }),
    ).rejects.toMatchObject({ status: 503, code: "relay_unavailable" });
    expect(calls).toHaveLength(0);
  });

  test("without a DevIntern session it fails transiently and never calls Linear", async () => {
    rmSync(authSessionPath(workspaceDir), { force: true });
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl, calls } = relayFetch();

    await expect(
      getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ fetchImpl }),
      }),
    ).rejects.toThrow("devintern worker login");
    expect(calls).toHaveLength(0);
  });

  test("reads the relay URL from WORKER_RELAY_URL when there is no pairing", async () => {
    rmSync(join(workspaceDir, "state"), { recursive: true, force: true });
    process.env.WORKER_RELAY_URL = "https://self-hosted.test/";
    await saveLinearOAuthCredential(credential({ expiresAt: Date.now() - 1 }), { workspaceDir });
    const { fetchImpl, calls } = relayFetch();

    expect(
      await getLinearAccessToken({
        workspaceDir,
        refreshTokens: createRelayLinearRefresh({ accessToken: "session", fetchImpl }),
      }),
    ).toBe("access-2");
    expect(calls[0]!.url).toBe("https://self-hosted.test/v1/connect");
  });
});
