import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, statSync, writeFileSync } from "fs";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import { automationNoResult } from "../src/lib/advisor/checks/automation-no-result";
import type { PausedAutomationResponse } from "../src/lib/observability/dashboard-automation-pause";
import { ProposalStore } from "../src/lib/state/proposals";
import { ADVISOR_TOML, AdvisorFixture, HOUR, NOW } from "./advisor-fixture";

const TOML = `${ADVISOR_TOML}
# Keep this comment.
[repos.env]
API_SECRET = "s3cr3t-value"
`.replace("enabled = true", "enabled   = true # on since May");

let fixture: AdvisorFixture;
let server: ReturnType<typeof startDashboardServer>;

beforeEach(() => {
  fixture = new AdvisorFixture(TOML);
  server = startDashboardServer({
    port: 0,
    dbPath: fixture.dbPath,
    queueDbPath: fixture.dbPath,
    workspaceDir: fixture.workspaceDir,
    tailscaleAutodetect: false,
  });
});
afterEach(async () => {
  await server.stop(true);
  fixture.dispose();
});

const base = () => `http://127.0.0.1:${server.port}`;
const configPath = () => join(fixture.workspaceDir, "workspace.toml");
const config = () => readFileSync(configPath(), "utf8");
const pause = async (id: string, headers: Record<string, string> = { Origin: base() }) => {
  const response = await fetch(`${base()}/api/automations/${id}/pause`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: "{}",
  });
  return {
    status: response.status,
    body: (await response.json()) as PausedAutomationResponse & { error?: string },
  };
};

test("changes only the entry's enabled value and keeps the file's permissions", async () => {
  chmodSync(configPath(), 0o600);
  expect(await pause("retro")).toMatchObject({
    status: 200,
    body: { automationId: "retro", reload: "no_worker" },
  });
  expect(config()).toBe(TOML.replace("enabled   = true #", "enabled   = false #"));
  expect(statSync(configPath()).mode & 0o777).toBe(0o600);
});

test("records who paused it, without secrets in the diff", async () => {
  await pause("retro");
  const store = new ProposalStore(fixture.dbPath);
  try {
    const [change] = store.list();
    expect(change).toMatchObject({
      status: "applied",
      actor: "dashboard:local",
      rationale: 'Paused automation "retro"',
    });
    const { diff } = change!.payload as { diff: string };
    expect(diff).toContain("+enabled   = false # on since May");
    expect(diff).not.toContain("s3cr3t-value");
  } finally {
    store.close();
  }
});

test("ends the finding about it", async () => {
  for (const id of fixture.runs(8, { origin: "scheduled", automation_id: "retro", ago: HOUR })) {
    fixture.insert("run_agent_usage", {
      run_id: id,
      step: "implement",
      harness: "codex",
      duration_ms: HOUR,
      started_at: NOW - HOUR,
    });
  }
  expect(fixture.keys(automationNoResult)).toEqual(["automation-no-result:retro"]);
  await pause("retro");
  expect(fixture.check(automationNoResult)).toEqual({ skipped: "no enabled automations" });
});

test.each([
  ["an unknown automation", "nope", 404],
  ["one that is already paused", "off", 409],
  ["an estimation id", "estimation%3Anightly", 404],
  ["a broken id", "%E0%A4%A", 400],
])("%s is refused and changes nothing", async (_name, id, status) => {
  const answer = await pause(id);
  expect(answer.status).toBe(status);
  expect(answer.body.error).toBeString();
  expect(config()).toBe(TOML);
});

test("an invalid workspace.toml is refused without quoting it", async () => {
  writeFileSync(configPath(), 'token = "s3cr3t-value\n');
  const answer = await pause("retro");
  expect(answer.status).toBe(409);
  expect(answer.body.error).toStartWith("workspace.toml is missing or invalid");
  expect(answer.body.error).not.toContain("s3cr3t");
});

test("a cross-origin request is refused", async () => {
  expect((await pause("retro", { Origin: "https://evil.example" })).status).toBe(403);
  expect(config()).toBe(TOML);
});
