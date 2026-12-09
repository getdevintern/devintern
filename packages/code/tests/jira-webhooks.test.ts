import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { JiraOAuthCredential } from "@devintern/task-trackers";
import {
  JIRA_WEBHOOK_LIFETIME_MS,
  loadJiraOAuthCredential,
  saveJiraOAuthCredential,
} from "@devintern/task-trackers";

import { runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import { saveRelayState } from "../src/lib/relay/connect";
import { describeJiraWebhook } from "../src/lib/observability/jira-credential-check";
import {
  JIRA_WEBHOOK_REFRESH_WINDOW_MS,
  refreshJiraWebhooks,
  startJiraWebhookRefresher,
} from "../src/lib/relay/jira-webhook-refresh";
import { jiraWebhookProjectKeys, projectKeysInQuery } from "../src/lib/relay/jira-webhook-projects";
import { mockJiraBackend, relayCalls } from "./helpers/mock-jira-relay";

const DAY = 86_400_000;
let workspaceDir: string;
let spies: Array<{ mockRestore: () => void }>;
let logs: string[];
let savedProjectKey: string | undefined;

function writeWorkspace(toml: string) {
  writeFileSync(
    join(workspaceDir, "workspace.toml"),
    `${toml}\n[[repos]]\nname = "api"\nremote = "git@github.com:acme/api.git"\n`,
  );
}

beforeEach(() => {
  // The developer's own default key must not leak into project-key resolution.
  savedProjectKey = process.env.JIRA_DEFAULT_PROJECT_KEY;
  delete process.env.JIRA_DEFAULT_PROJECT_KEY;
  workspaceDir = mkdtempSync(join(tmpdir(), "jira-webhook-"));
  writeWorkspace(
    `[defaults]\ntracker = "jira"\ntask_query = "project = DEV AND status = 'To Do'"\n`,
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
  logs = [];
  spies = (["log", "warn", "error"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...values: unknown[]) => {
      logs.push(values.join(" "));
    }),
  );
});

afterEach(() => {
  if (savedProjectKey !== undefined) process.env.JIRA_DEFAULT_PROJECT_KEY = savedProjectKey;
  for (const spy of spies) spy.mockRestore();
  rmSync(workspaceDir, { recursive: true, force: true });
});

async function connect(fetchImpl: typeof fetch, args: string[] = []) {
  let stdout = "";
  const extra = { sleep: async () => {}, openUrl: async () => {} };
  const code = await runWorkerConnectCommand(["jira", ...args, "--json"], {
    ...extra,
    workspaceDir,
    relayUrl: "https://relay.test",
    fetchImpl,
    getAccessToken: async () => "session",
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => logs.push(text),
  });
  return { code, doc: JSON.parse(stdout) };
}

/** Every connect in a test is approved right away; the mock queues one poll answer per approval. */
const backend = (options: Parameters<typeof mockJiraBackend>[0] = {}) =>
  mockJiraBackend({ polls: Array(6).fill({ status: "authorized" }), ...options });

const stored = () => loadJiraOAuthCredential({ workspaceDir })!;
const registrations = (calls: ReturnType<typeof mockJiraBackend>["calls"]) =>
  calls.webhooks.filter((call) => call.method === "POST");

describe("project keys", () => {
  test("reads project clauses from a JQL query", () => {
    expect(projectKeysInQuery("project = dev AND status = Open")).toEqual(["DEV"]);
    expect(projectKeysInQuery(`project in (OPS, "web") order by created`)).toEqual(["OPS", "WEB"]);
    expect(projectKeysInQuery("assignee = currentUser()")).toEqual([]);
  });

  test("a team uses its query, then its default key, then the workspace key", () => {
    writeWorkspace(`[defaults]
tracker = "jira"

[[teams]]
name = "platform"
tracker = "jira"
task_query = "project IN (PLAT, INFRA)"

[[teams]]
name = "web"
tracker = "jira"
task_query = "assignee = currentUser()"
env = { JIRA_DEFAULT_PROJECT_KEY = "WEB" }
`);
    writeFileSync(join(workspaceDir, ".env"), "JIRA_DEFAULT_PROJECT_KEY=ROOT\n");
    expect(jiraWebhookProjectKeys(workspaceDir, "platform", {})).toEqual(["INFRA", "PLAT"]);
    expect(jiraWebhookProjectKeys(workspaceDir, "web", {})).toEqual(["WEB"]);
    expect(jiraWebhookProjectKeys(workspaceDir, undefined, {})).toEqual(["ROOT"]);
  });
});

describe("registration on connect", () => {
  test("registers one webhook with the relay URL, events and JQL, then passes its id on", async () => {
    const { fetchImpl, calls } = backend();

    const { code, doc } = await connect(fetchImpl);

    expect(code).toBe(0);
    const [post] = registrations(calls);
    expect(post!.path).toBe("/webhook");
    expect(post!.body).toEqual({
      url: "https://relay.test/ingest/jira-app",
      webhooks: [
        {
          events: ["jira:issue_created", "jira:issue_updated", "comment_created"],
          jqlFilter: "project IN (DEV)",
        },
      ],
    });
    const hook = stored().webhook!;
    expect(hook).toMatchObject({ ids: [1000], projectKeys: ["DEV"] });
    expect(hook.expiresAt).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(relayCalls(calls, "register-jira-app")[0]!.webhookIds).toEqual([1000]);
    expect(doc.webhook).toMatchObject({ status: "registered" });
    expect(stored().webhookError).toBeUndefined();
    expect(logs.join("\n")).not.toContain("jira-access");
  });

  test("connecting again with the same projects leaves the webhook alone", async () => {
    const { fetchImpl, calls, webhooks } = backend();
    await connect(fetchImpl);

    const again = await connect(fetchImpl);

    expect(again.doc.webhook).toMatchObject({ status: "unchanged" });
    expect(registrations(calls)).toHaveLength(1);
    expect(calls.webhooks.some((call) => call.method === "DELETE")).toBe(false);
    expect([...webhooks.keys()]).toEqual([1000]);
    expect(relayCalls(calls, "register-jira-app")[1]!.webhookIds).toEqual([1000]);
  });

  test("a changed project set replaces the webhook", async () => {
    const { fetchImpl, calls, webhooks } = backend();
    await connect(fetchImpl);
    writeWorkspace(`[defaults]\ntracker = "jira"\ntask_query = "project IN (DEV, OPS)"\n`);

    const again = await connect(fetchImpl);

    expect(again.doc.webhook).toMatchObject({ status: "replaced" });
    expect(registrations(calls)[1]!.body).toMatchObject({
      webhooks: [{ jqlFilter: "project IN (DEV, OPS)" }],
    });
    expect(calls.webhooks.find((call) => call.method === "DELETE")!.body).toEqual({
      webhookIds: [1000],
    });
    expect([...webhooks.keys()]).toEqual([1001]);
    expect(stored().webhook).toMatchObject({ ids: [1001], projectKeys: ["DEV", "OPS"] });
    expect(relayCalls(calls, "register-jira-app")[1]!.webhookIds).toEqual([1001]);
  });

  test("a webhook Atlassian no longer has is registered again", async () => {
    const { fetchImpl, webhooks } = backend();
    await connect(fetchImpl);
    webhooks.clear();

    const again = await connect(fetchImpl);

    expect(again.doc.webhook).toMatchObject({ status: "replaced" });
    expect(stored().webhook!.ids).toEqual([1001]);
  });

  test("a refused registration still connects, falls back to polling and is recorded", async () => {
    const { fetchImpl, calls } = backend({ webhookStatus: 403 });

    const { code, doc } = await connect(fetchImpl);

    expect(code).toBe(0);
    expect(doc.webhook).toMatchObject({ status: "failed" });
    expect(doc.webhook.error).toContain("HTTP 403");
    expect(relayCalls(calls, "register-jira-app")[0]!.webhookIds).toEqual([]);
    expect(stored().webhook).toBeUndefined();
    expect(stored().webhookError!.message).toContain("HTTP 403");
    expect(logs.join("\n")).toContain("keeps polling");
  });

  test("no project key anywhere connects without a webhook", async () => {
    writeWorkspace(`[defaults]\ntracker = "jira"\n`);
    const { fetchImpl, calls } = backend();

    const { doc } = await connect(fetchImpl);

    expect(doc.webhook).toMatchObject({ status: "failed" });
    expect(doc.webhook.error).toContain("project key");
    expect(calls.webhooks).toEqual([]);
  });
});

describe("--disconnect", () => {
  test("deletes the webhook before the relay route", async () => {
    const { fetchImpl, calls, webhooks } = backend();
    await connect(fetchImpl);

    const result = await connect(fetchImpl, ["--disconnect"]);

    expect(result.code).toBe(0);
    expect(webhooks.size).toBe(0);
    const order = calls.relay.map((call) => call.action);
    expect(order.at(-1)).toBe("disconnect-jira-app");
    expect(calls.webhooks.at(-1)).toMatchObject({ method: "DELETE", body: { webhookIds: [1000] } });
    expect(logs.join("\n")).toContain("Deleted the Jira webhook");
  });

  test("a webhook that cannot be deleted does not block the disconnect", async () => {
    const mock = backend();
    await connect(mock.fetchImpl);
    const failing = backend({ webhookStatus: 500 });

    const result = await connect(failing.fetchImpl, ["--disconnect"]);

    expect(result.code).toBe(0);
    expect(logs.join("\n")).toContain("could not be deleted");
    expect(loadJiraOAuthCredential({ workspaceDir })).toBeNull();
  });
});

describe("refresh", () => {
  async function connectWith(expiresIn: number) {
    const mock = backend();
    await connect(mock.fetchImpl);
    const credential = stored();
    await saveJiraOAuthCredential(
      { ...credential, webhook: { ...credential.webhook!, expiresAt: Date.now() + expiresIn } },
      { workspaceDir },
    );
    return mock;
  }

  test("refreshes a webhook that expires in under 10 days", async () => {
    const { fetchImpl, calls } = await connectWith(9 * DAY);

    const results = await refreshJiraWebhooks(workspaceDir, { fetchImpl });

    expect(results).toEqual([{ team: undefined, status: "refreshed" }]);
    const put = calls.webhooks.find((call) => call.method === "PUT")!;
    expect(put).toMatchObject({ path: "/webhook/refresh", body: { webhookIds: [1000] } });
    expect(stored().webhook!.expiresAt).toBeGreaterThan(
      Date.now() + JIRA_WEBHOOK_LIFETIME_MS - DAY,
    );
  });

  test("leaves a webhook with 11 days left alone", async () => {
    const { fetchImpl, calls } = await connectWith(11 * DAY);
    const before = calls.webhooks.length;

    const results = await refreshJiraWebhooks(workspaceDir, { fetchImpl });

    expect(results[0]!.status).toBe("not_due");
    expect(calls.webhooks).toHaveLength(before);
    expect(JIRA_WEBHOOK_REFRESH_WINDOW_MS).toBe(10 * DAY);
  });

  test("a failed refresh is logged and recorded, and nothing throws", async () => {
    await connectWith(5 * DAY);
    const failing = backend({ webhookStatus: 500 });
    const lines: string[] = [];

    const results = await refreshJiraWebhooks(workspaceDir, {
      fetchImpl: failing.fetchImpl,
      log: (line) => lines.push(line),
    });

    expect(results[0]!.status).toBe("failed");
    expect(lines.join("\n")).toContain("polling continues");
    expect(stored().webhookError!.message).toContain("HTTP 500");
    expect(stored().webhook).toBeDefined();
    const doctor = describeJiraWebhook(stored());
    expect(doctor.warning).toContain("refresh failed");
  });

  test("an expired webhook is reported with the way to register a new one", async () => {
    await connectWith(-DAY);
    const failing = backend({ webhookStatus: 400 });

    await refreshJiraWebhooks(workspaceDir, { fetchImpl: failing.fetchImpl, log: () => {} });

    expect(stored().webhookError!.message).toContain("devintern worker connect jira");
    expect(describeJiraWebhook(stored()).warning).toContain("expired");
  });

  test("covers team connections and skips ones without a webhook", async () => {
    const { fetchImpl } = await connectWith(2 * DAY);
    mkdirSync(join(workspaceDir, "credentials"), { recursive: true });
    await saveJiraOAuthCredential(
      { ...stored(), webhook: undefined },
      { workspaceDir, team: "platform" },
    );

    const results = await refreshJiraWebhooks(workspaceDir, { fetchImpl, log: () => {} });

    expect(results.map((result) => `${result.team ?? "-"}:${result.status}`).sort()).toEqual([
      "-:refreshed",
      "platform:skipped",
    ]);
  });

  test("the worker checks at startup and again every interval", async () => {
    const { fetchImpl, calls } = await connectWith(2 * DAY);
    const stop = startJiraWebhookRefresher(workspaceDir, {
      fetchImpl,
      log: () => {},
      intervalMs: 20,
    });
    await Bun.sleep(80);
    stop();
    expect(calls.webhooks.filter((call) => call.method === "PUT").length).toBeGreaterThanOrEqual(1);
  });
});

describe("doctor", () => {
  test("shows the expiry, and warns on a failure or a lapse", () => {
    const credential: JiraOAuthCredential = {
      version: 1,
      accessToken: "a",
      refreshToken: "r",
      expiresAt: 0,
      cloudId: "c",
      siteUrl: "https://acme.atlassian.net",
      siteName: "Acme",
      accountId: "1",
      accountName: "Bot",
      scopes: [],
      clientId: "x",
    };
    const now = Date.UTC(2026, 0, 1);
    const hook = { ids: [1], projectKeys: ["DEV"], url: "https://relay.test/ingest/jira-app" };
    expect(
      describeJiraWebhook({ ...credential, webhook: { ...hook, expiresAt: now + 20 * DAY } }, now),
    ).toEqual({ detail: "webhook expires 2026-01-21T00:00:00.000Z" });
    expect(
      describeJiraWebhook({ ...credential, webhook: { ...hook, expiresAt: now + DAY } }, now)
        .warning,
    ).toContain("not refreshed");
    expect(
      describeJiraWebhook({ ...credential, webhookError: { message: "HTTP 403", at: now } }, now)
        .warning,
    ).toContain("HTTP 403");
    expect(describeJiraWebhook(credential, now)).toEqual({ detail: "no webhook (polling)" });
  });
});
