import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync, rmSync } from "fs";

import { startDashboardServer } from "../src/dashboard-server";
import { createDevinternMcpServer } from "../src/lib/mcp/server";
import { runWorkerAdviseAction } from "../src/lib/worker/advise-command";
import type { AdviseAction } from "../src/lib/worker/advise-command";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { ADVISOR_TOML, AdvisorFixture, HOUR, NOW } from "./advisor-fixture";

const KEY = "automation-failing:retro";
let fixture: AdvisorFixture;

beforeEach(() => {
  setSystemTime(new Date(NOW));
  fixture = new AdvisorFixture();
  fixture.schedule({ last_started_at: NOW });
  fixture.runs(3, { origin: "scheduled", automation_id: "retro", status: "failed" });
});
afterEach(() => {
  setSystemTime();
  fixture.dispose();
});

function capture(command: (io: { stdout(t: string): void; stderr(t: string): void }) => number) {
  let stdout = "";
  let stderr = "";
  const code = command({ stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) });
  return { code, stdout, stderr };
}
const advise = (...args: string[]) =>
  capture((io) =>
    runWorkerReadCommand("advise", [...args, "--workspace", fixture.workspaceDir], io),
  );
const act = (action: AdviseAction, ...args: string[]) =>
  capture((io) =>
    runWorkerAdviseAction(action, [...args, "--workspace", fixture.workspaceDir], io),
  );

/** Every finding as the read-only MCP tool returns it. */
async function callAdvisorTool(workspaceDir: string): Promise<unknown> {
  const server = createDevinternMcpServer({ workspaceDir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: "get_advisor_findings",
      arguments: { all: true },
    });
    return result.structuredContent;
  } finally {
    await client.close();
  }
}

test("--json prints the contract's document, the same as GET /api/advisor", async () => {
  const { code, stdout } = advise("--json");
  expect(code).toBe(0);
  const body = JSON.parse(stdout);
  expect(body).toMatchObject({ evaluatedAt: NOW, windowDays: 30, checkCount: 7 });
  expect(body).not.toHaveProperty("notEvaluated");
  expect(body.findings).toEqual([
    {
      key: KEY,
      check: "automation-failing",
      severity: "warning",
      status: "open",
      title: 'Automation "retro" keeps failing',
      detail: "3 of 3 runs in 30 days failed, including the last 3.",
      metric: {
        name: "automationFailedShare",
        value: 1,
        count: 3,
        total: 3,
        max: 1,
        lowerIsBetter: true,
      },
      evidence: [{ runId: 3 }, { runId: 2 }, { runId: 1 }],
      docsPath: "/docs/code/automations#troubleshooting",
      firstSeenAt: NOW,
      lastSeenAt: NOW,
    },
  ]);
  expect(body.skipped).toContainEqual({
    check: "ci-fix-no-change",
    reason: "0 of 10 runs needed",
  });

  act("dismiss", KEY);
  const server = startDashboardServer({
    port: 0,
    dbPath: fixture.dbPath,
    queueDbPath: fixture.dbPath,
    workspaceDir: fixture.workspaceDir,
  });
  try {
    const get = async (query: string) =>
      (await fetch(`http://127.0.0.1:${server.port}/api/advisor${query}`)).json();
    expect(await get("")).toEqual(JSON.parse(advise("--json").stdout));
    const all = await get("?all=true");
    expect(all).toEqual(JSON.parse(advise("--all", "--json").stdout));
    expect(all).toMatchObject({ findings: [{ key: KEY, status: "dismissed" }] });
    const invalid = await fetch(`http://127.0.0.1:${server.port}/api/advisor?all=1`);
    expect(invalid.status).toBe(400);
  } finally {
    await server.stop(true);
  }
});

test("text output gives the numbers, next step, docs and key, then one line of skipped checks", () => {
  const { code, stdout } = advise();
  expect(code).toBe(0);
  expect(stdout).toContain("1 open finding in the last 30 days.");
  expect(stdout).toContain("3 of 3 runs in 30 days failed");
  expect(stdout).toContain("Runs: #3, #2, #1");
  expect(stdout).toContain("Next: Read why the runs failed: `devintern worker runs");
  expect(stdout).toContain("Docs: https://devintern.com/docs/code/automations#troubleshooting");
  expect(stdout).toContain(`Key:  ${KEY}`);
  expect(stdout.match(/^Not enough data: .*$/gm)).toHaveLength(1);
  expect(stdout.trimEnd().split("\n").at(-1)).toStartWith("Not enough data: ");
});

test("an automation without enough runs is named beside the finding of another", () => {
  fixture.dispose();
  fixture = new AdvisorFixture(ADVISOR_TOML.replace("enabled = false", "enabled = true"));
  fixture.runs(3, { origin: "scheduled", automation_id: "retro", status: "failed" });
  const { stdout } = advise();
  expect(stdout).toContain(`Key:  ${KEY}`);
  expect(stdout).toContain("automation-failing:off (0 of 3 runs needed)");
  expect(JSON.parse(advise("--json").stdout).skipped).toContainEqual({
    check: "automation-failing",
    key: "automation-failing:off",
    reason: "0 of 3 runs needed",
  });
});

test("dismiss hides a finding with its reason, reopen shows it again", () => {
  expect(act("dismiss", KEY, "--reason", "Known flake").stdout).toContain("is now dismissed");
  expect(advise().stdout).toContain("No open findings");
  expect(advise("--all").stdout).toContain("Dismissed: Known flake");
  const reopened = act("reopen", KEY, "--json");
  expect(JSON.parse(reopened.stdout)).toMatchObject({ finding: { key: KEY, status: "open" } });
  expect(advise().stdout).toContain("1 open finding");
});

test("fixed lists a finding with its date and later runs, until reopen takes it back", async () => {
  expect(act("fixed", KEY).stdout).toContain(`${KEY} is now marked as fixed`);
  expect(advise().stdout).toContain("No open findings");
  const failed = { origin: "scheduled", automation_id: "retro", status: "failed" };
  setSystemTime(new Date(NOW + 3 * HOUR));
  fixture.run({ ...failed, ago: -HOUR });
  const listed = advise("--all").stdout;
  expect(listed).toContain('Automation "retro" keeps failing (fixed)');
  expect(listed).toContain("Marked as fixed: 2026-11-20, 1 later run so far");
  const document = JSON.parse(advise("--all", "--json").stdout);
  expect(document.findings).toMatchObject([
    { key: KEY, status: "fixed", fixedAt: NOW, laterRuns: 1 },
  ]);
  const mcp = await callAdvisorTool(fixture.workspaceDir);
  expect(mcp).toMatchObject({ findings: [{ key: KEY, status: "fixed", laterRuns: 1 }] });

  fixture.runs(2, { ...failed, ago: -2 * HOUR });
  expect(advise().stdout).toContain("It came back after being marked as fixed on 2026-11-20");
  const reopened = JSON.parse(act("reopen", KEY, "--json").stdout);
  expect(reopened).toMatchObject({ finding: { status: "open", metric: { total: 6 } } });
  expect(reopened.finding).not.toHaveProperty("fixedAt");
  expect(JSON.parse(act("fixed", "nope:all", "--json").stdout).errorCode).toBe("not_found");
});

test("an unknown key and bad arguments fail with the shared error codes", () => {
  const unknown = act("dismiss", "nope:all", "--json");
  expect(unknown.code).toBe(1);
  const failure = JSON.parse(unknown.stdout);
  expect(failure.errorCode).toBe("not_found");
  expect(failure.nextSteps[0].command).toContain("worker advise --all --json");
  for (const args of [[], [KEY, "extra"], [KEY, "--nope"]]) {
    const result = act("reopen", ...args, "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).errorCode).toBe("invalid_arguments");
  }
  expect(act("reopen", "--help")).toMatchObject({ code: 0 });
});

test("no findings exits 0, unreadable data does not", () => {
  fixture.db.run("DELETE FROM runs");
  expect(advise()).toMatchObject({ code: 0 });
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fixture.dbPath}${suffix}`, { force: true });
  const missing = advise("--json");
  expect(missing.code).toBe(1);
  expect(JSON.parse(missing.stdout).errorCode).toBe("database_unavailable");
  expect(act("dismiss", KEY).code).toBe(1);
});

test("the dashboard dismisses with an optional reason and reopens, refusing unknown and resolved keys", async () => {
  const server = startDashboardServer({
    port: 0,
    dbPath: fixture.dbPath,
    queueDbPath: fixture.dbPath,
    workspaceDir: fixture.workspaceDir,
  });
  const base = `http://127.0.0.1:${server.port}/api/advisor`;
  const post = async (key: string, action: string, body: unknown = {}) => {
    const response = await fetch(`${base}/findings/${key}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(base).origin },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as { finding?: object; error?: string };
    return { status: response.status, body: result };
  };
  const key = encodeURIComponent(KEY);
  try {
    const dismissed = await post(key, "dismiss", { reason: "  Known flake " });
    expect(dismissed).toMatchObject({
      status: 200,
      body: { finding: { key: KEY, status: "dismissed", dismissedReason: "Known flake" } },
    });
    expect(dismissed.body.finding).not.toHaveProperty("dismissedValue");
    expect(await (await fetch(base)).json()).toMatchObject({ findings: [] });

    const reopened = await post(key, "reopen");
    expect(reopened).toMatchObject({
      status: 200,
      body: { finding: { key: KEY, status: "open" } },
    });
    expect(reopened.body.finding).not.toHaveProperty("dismissedReason");
    const withoutReason = await post(key, "dismiss");
    expect(withoutReason.status).toBe(200);
    expect(withoutReason.body.finding).not.toHaveProperty("dismissedReason");

    const fixed = await post(key, "fixed");
    expect(fixed).toMatchObject({
      status: 200,
      body: { finding: { key: KEY, status: "fixed", fixedAt: NOW, laterRuns: 0 } },
    });
    expect((await post(key, "reopen")).body.finding).not.toHaveProperty("fixedAt");

    for (const action of ["dismiss", "fixed", "reopen"]) {
      expect(await post("nope%3Aall", action)).toEqual({
        status: 404,
        body: { error: 'no advisor finding "nope:all"' },
      });
      expect((await post("%E0%A4%A", action)).status).toBe(400);
    }
    expect((await post(key, "dismiss", { reason: 5 })).status).toBe(400);
    expect((await post(key, "dismiss", { reason: "x".repeat(501) })).status).toBe(400);
    expect((await post(key, "delete")).status).toBe(405);

    // The problem is gone: reopening resolves it, and then there is nothing to change.
    fixture.db.run("UPDATE runs SET status = 'succeeded'");
    expect(await post(key, "reopen")).toMatchObject({ status: 409 });
  } finally {
    await server.stop(true);
  }
});

test("a dashboard without a worker database says nothing was evaluated yet", async () => {
  const dbPath = `${fixture.dbPath}.missing`;
  const server = startDashboardServer({
    port: 0,
    dbPath,
    queueDbPath: dbPath,
    workspaceDir: fixture.workspaceDir,
  });
  const base = `http://127.0.0.1:${server.port}/api/advisor`;
  try {
    const body = (await (await fetch(base)).json()) as { skipped: unknown[] };
    expect(body).toMatchObject({ findings: [], notEvaluated: true, checkCount: 7 });
    expect(body.skipped).toHaveLength(7);
    const dismiss = await fetch(`${base}/findings/${encodeURIComponent(KEY)}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(base).origin },
    });
    expect(dismiss.status).toBe(404);
    expect(existsSync(dbPath)).toBe(false);
  } finally {
    await server.stop(true);
  }
});
