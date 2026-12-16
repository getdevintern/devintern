import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { saveJiraOAuthCredential, saveLinearOAuthCredential } from "@devintern/task-trackers";

import { relayRouteChecks } from "../src/lib/observability/relay-routes-readiness";
import { saveSentryInstallation } from "../src/lib/observability/sentry-oauth-store";
import { collectWorkerDoctorChecks } from "../src/lib/observability/worker-readiness";
import { saveRelayState } from "../src/lib/relay/state";
import type {
  RelayConnectState,
  RelayRegistration,
  RelayStatusResponse,
} from "../src/lib/relay/state";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const SELF = `wkr_${"a".repeat(32)}`;
const OTHER = `wkr_${"b".repeat(32)}`;
const tokens = {
  accessToken: "access",
  refreshToken: "refresh",
  expiresAt: Date.now() + 3_600_000,
  scopes: [],
};

const REPO = `
[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"
`;
const MONITOR = `
[[error_monitors]]
id = "web-errors"
provider = "sentry"
organization = "acme"
project = "web"
repo = "web"
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-routes-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function pair(extra: Partial<RelayConnectState> = {}): void {
  saveRelayState(
    {
      relayUrl: "https://relay.test",
      customerId: "cus_1",
      connectedAt: new Date().toISOString(),
      registrations: [],
      relayToken: "drt_test",
      ...extra,
    },
    dir,
  );
}

function route(
  kind: string,
  key: string,
  extra: Partial<RelayRegistration> = {},
): RelayRegistration {
  return {
    kind: kind as RelayRegistration["kind"],
    key,
    createdAt: 1,
    lastEventAt: null,
    ...extra,
  };
}

function statusOf(registrations: RelayRegistration[]): RelayStatusResponse {
  return {
    customerId: "cus_1",
    licenseSource: "test",
    buffered: 0,
    registrations,
    worker: { workerId: SELF, label: "me", lastSeenAt: 1 },
  };
}

function check(toml: string, registrations: RelayRegistration[]) {
  return relayRouteChecks({
    config: parseWorkspaceConfig(toml, join(dir, "workspace.toml")),
    workspaceDir: dir,
    processEnv: {},
    timeoutMs: 1000,
    fetchStatus: async () => statusOf(registrations),
  });
}

async function connectSentry(): Promise<void> {
  await saveSentryInstallation(dir, { ...tokens, installationId: "inst-1", orgSlug: "acme" });
}

describe("relay route checks", () => {
  test("says nothing when nothing is connected", async () => {
    pair();
    expect(await check(REPO, [])).toEqual([]);
  });

  test("says nothing without a relay token", async () => {
    await connectSentry();
    expect(await check(REPO, [])).toEqual([]);
  });

  test("says nothing when the relay is unreachable", async () => {
    pair();
    await connectSentry();
    const checks = await relayRouteChecks({
      config: parseWorkspaceConfig(REPO, join(dir, "workspace.toml")),
      workspaceDir: dir,
      processEnv: {},
      timeoutMs: 1000,
      fetchStatus: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(checks).toEqual([]);
  });

  describe("Sentry", () => {
    beforeEach(async () => {
      pair();
      await connectSentry();
    });

    test("warns about a missing route while a monitor polls the organization", async () => {
      const checks = await check(REPO + MONITOR, []);
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ id: "relay-routes", status: "warn" });
      expect(checks[0]!.detail).toContain('Sentry integration for "acme"');
      expect(checks[0]!.detail).toContain("polling still picks up work");
      expect(checks[0]!.hint).toContain("devintern worker connect sentry --org");
      expect(checks[0]!.hint).toContain("to register it");
    });

    test("fails when nothing polls the organization either", async () => {
      const checks = await check(REPO, []);
      expect(checks).toMatchObject([{ status: "fail", nextStep: { id: "relay-register-route" } }]);
    });

    test("accepts the app registration for this installation", async () => {
      expect(await check(REPO, [route("sentry-app", "inst-1")])).toMatchObject([
        { status: "ok", detail: "registered for 1 connected integration" },
      ]);
    });

    test("does not accept another installation's registration", async () => {
      expect(await check(REPO, [route("sentry-app", "inst-2")])).toMatchObject([
        { status: "fail" },
      ]);
    });

    test("accepts a plain source row when the relay reports no app rows", async () => {
      expect(await check(REPO, [route("source", "sentry")])).toMatchObject([{ status: "ok" }]);
      expect(await check(REPO, [route("source", "linear")])).toMatchObject([{ status: "fail" }]);
    });

    test("a plain source row does not stand in once the relay reports app rows", async () => {
      expect(
        await check(REPO, [route("source", "sentry"), route("sentry-app", "inst-2")]),
      ).toMatchObject([{ status: "fail" }]);
    });

    test("checks the owner of a plain source row", async () => {
      const checks = await check(REPO, [route("source", "sentry", { ownerWorkerId: OTHER })]);
      expect(checks).toMatchObject([{ status: "warn" }]);
      expect(checks[0]!.detail).toContain(`served by worker "${OTHER}"`);
    });

    test("names the worker that owns the route and suggests --takeover", async () => {
      const checks = await check(REPO, [
        route("sentry-app", "inst-1", { ownerWorkerId: OTHER, ownerLabel: "build-02:ws-1" }),
      ]);
      expect(checks).toMatchObject([{ status: "warn" }]);
      expect(checks[0]!.detail).toContain('served by worker "build-02:ws-1"');
      expect(checks[0]!.hint).toContain("--takeover");
    });

    test("is fine with a route this worker owns", async () => {
      expect(
        await check(REPO, [route("sentry-app", "inst-1", { ownerWorkerId: SELF })]),
      ).toMatchObject([{ status: "ok" }]);
    });
  });

  describe("OAuth trackers", () => {
    beforeEach(async () => {
      pair();
      await saveLinearOAuthCredential(
        {
          version: 1,
          ...tokens,
          organizationId: "org-1",
          organizationName: "Acme",
          appUserId: "app-1",
          clientId: "client",
        },
        { workspaceDir: dir },
      );
    });

    test("matches Linear by organization id", async () => {
      expect(await check(REPO, [route("linear-app", "org-1")])).toMatchObject([{ status: "ok" }]);
      const missing = await check(REPO, [route("linear-app", "org-2")]);
      expect(missing).toMatchObject([{ status: "fail" }]);
      expect(missing[0]!.hint).toContain("devintern worker connect linear");
    });

    test("accepts a plain Linear source row only when the relay reports no app rows", async () => {
      pair({ sources: [{ source: "linear" }] });
      expect(await check(REPO, [route("source", "linear")])).toMatchObject([{ status: "ok" }]);
      const checks = await check(REPO, [route("source", "linear"), route("linear-app", "org-2")]);
      expect(checks).toMatchObject([{ status: "fail" }]);
      expect(checks[0]!.detail).toContain('Linear organization "Acme"');
    });

    test("a Linear connection that needs reauthorization is not a token webhook", async () => {
      await saveLinearOAuthCredential(
        {
          version: 1,
          ...tokens,
          organizationId: "org-1",
          organizationName: "Acme",
          appUserId: "app-1",
          clientId: "client",
          needsReauth: true,
        },
        { workspaceDir: dir },
      );
      pair({ sources: [{ source: "linear" }] });
      expect(await check(REPO, [route("linear-app", "org-1")])).toEqual([]);
      expect(await check(REPO, [])).toEqual([]);
    });

    test("a Jira connection that needs reauthorization is not a token webhook", async () => {
      rmSync(join(dir, "credentials"), { recursive: true, force: true });
      await saveJiraOAuthCredential(
        {
          version: 1,
          ...tokens,
          cloudId: "cloud-1",
          siteUrl: "https://acme.atlassian.net",
          siteName: "acme",
          accountId: "acct",
          accountName: "Bot",
          clientId: "client",
          needsReauth: true,
        },
        { workspaceDir: dir },
      );
      pair({ sources: [{ source: "jira" }] });
      expect(await check(REPO, [route("jira-app", "cloud-1")])).toEqual([]);
      expect(await check(REPO, [])).toEqual([]);
      // Another team's token webhook is still checked.
      pair({ sources: [{ source: "jira", team: "growth" }] });
      expect(await check(REPO, [])).toMatchObject([{ status: "fail" }]);
    });

    test("warns instead when the Linear organization is polled", async () => {
      writeFileSync(join(dir, ".env"), "");
      const toml = REPO.replace(
        'tracker = "markdown"',
        'tracker = "linear"\ntask_query = "label:devintern"',
      );
      expect(await check(toml, [])).toMatchObject([{ status: "warn" }]);
    });

    test("an OAuth source recorded in relay.json is reported once, as the app route", async () => {
      pair({ sources: [{ source: "linear" }] });
      expect(await check(REPO, [])).toHaveLength(1);
    });

    test("matches Jira by cloudId, per team", async () => {
      rmSync(join(dir, "credentials"), { recursive: true, force: true });
      await saveJiraOAuthCredential(
        {
          version: 1,
          ...tokens,
          cloudId: "cloud-1",
          siteUrl: "https://acme.atlassian.net",
          siteName: "acme",
          accountId: "acct",
          accountName: "Bot",
          clientId: "client",
        },
        { workspaceDir: dir, team: "platform" },
      );
      const toml = `${REPO}
[[teams]]
name = "platform"
tracker = "jira"
task_query = "labels = devintern"
repo = "web"
`;
      expect(await check(toml, [route("jira-app", "cloud-1")])).toMatchObject([{ status: "ok" }]);
      const missing = await check(toml, [route("jira-app", "cloud-2")]);
      expect(missing).toHaveLength(1);
      expect(missing[0]!.detail).toContain('Jira site "acme" (team platform)');
      expect(missing[0]!.hint).toContain("connect jira --team");
      expect(await check(toml, [route("source", "jira", { team: "platform" })])).toMatchObject([
        { status: "ok" },
      ]);
      expect(await check(toml, [route("source", "jira", { team: "growth" })])).toMatchObject([
        { status: "warn", detail: expect.stringContaining("the relay has no route for it") },
      ]);
    });
  });

  describe("token sources", () => {
    for (const [source, command] of [
      ["asana", "connect asana"],
      ["trello", "connect trello"],
      ["azure-devops", "connect azure-devops"],
      ["linear", "connect linear --api-key"],
      ["jira", "connect jira --api-token"],
    ] as const) {
      test(`${source}: missing route names \`${command}\``, async () => {
        pair({ sources: [{ source }] });
        const checks = await check(REPO, []);
        expect(checks).toHaveLength(1);
        expect(checks[0]!.hint).toContain(`devintern worker ${command}`);
        expect(await check(REPO, [route("source", source)])).toMatchObject([{ status: "ok" }]);
      });
    }

    test("a team-scoped source needs that team's route", async () => {
      pair({ sources: [{ source: "asana", team: "growth" }] });
      expect(await check(REPO, [route("source", "asana")])).toMatchObject([{ status: "fail" }]);
      expect(await check(REPO, [route("source", "asana", { team: "growth" })])).toMatchObject([
        { status: "ok" },
      ]);
    });
  });

  describe("code hosts", () => {
    test("a paired GitHub repository without a relay route warns only when it can be polled", async () => {
      pair({ githubRepositories: [{ repo: "acme/web", installationId: 1, repositoryId: 2 }] });
      const ambient = process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_TOKEN;
      let unpolled;
      try {
        unpolled = await check(REPO, []);
        writeFileSync(join(dir, ".env"), "GITHUB_TOKEN=ghp_test\n");
      } finally {
        if (ambient !== undefined) process.env.GITHUB_TOKEN = ambient;
      }
      expect(unpolled).toMatchObject([{ status: "fail" }]);
      expect(unpolled[0]!.detail).not.toContain("polling");
      const checks = await check(REPO, []);
      expect(checks).toMatchObject([{ status: "warn" }]);
      expect(checks[0]!.detail).toContain("polling still picks up work");
      expect(checks[0]!.hint).toContain("devintern worker connect github");
      expect(await check(REPO, [route("repo", "Acme/Web")])).toMatchObject([{ status: "ok" }]);
    });

    test("a GitLab route missing on the relay is reported", async () => {
      pair({
        gitlabRepositories: [
          {
            instanceUrl: "https://gitlab.com",
            projectId: "42",
            projectPath: "acme/api",
            hookId: 7,
            registrationId: "reg-1",
            connectedAt: new Date().toISOString(),
          },
        ],
      });
      expect(await check(REPO, [])).toMatchObject([{ status: "fail" }]);
      const polled = `${REPO}
[[repos]]
name = "api"
remote = "https://gitlab.com/acme/api.git"
`;
      expect(await check(polled, [])).toMatchObject([{ status: "warn" }]);
      expect(await check(REPO, [route("code-host", "gitlab:https://gitlab.com:42")])).toMatchObject(
        [{ status: "ok" }],
      );
    });
  });
});

describe("worker doctor wiring", () => {
  async function doctor(offline: boolean) {
    pair({ sources: [{ source: "asana" }] });
    writeFileSync(join(dir, "workspace.toml"), REPO);
    let calls = 0;
    const checks = await collectWorkerDoctorChecks(
      { offline },
      {
        processEnv: {},
        resolveWorkspaceDir: () => dir,
        checkRepoAccess: async () => ({ ok: true }),
        checkEntitlement: async () => ({ valid: true, source: "test", message: "ok" }),
        checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "ok" }),
        checkSandbox: async () => ({ id: "sandbox", label: "Agent sandbox", status: "ok" }),
        checkGitIdentity: async () => ({ id: "git-identity", label: "Git identity", status: "ok" }),
        isPortInUse: async () => false,
        workerStatus: () => ({ status: "stopped" }),
        fetchRelayStatus: async () => {
          calls++;
          return statusOf([]);
        },
      },
    );
    return { calls, rows: checks.filter((entry) => entry.id === "relay-routes") };
  }

  test("asks the relay once and adds the row", async () => {
    const { calls, rows } = await doctor(false);
    expect(calls).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toContain("asana webhook");
  });

  test("does not ask the relay under --offline", async () => {
    expect(await doctor(true)).toEqual({ calls: 0, rows: [] });
  });
});
