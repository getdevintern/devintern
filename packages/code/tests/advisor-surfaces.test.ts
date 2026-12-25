import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { rmSync } from "fs";

import { startDashboardServer } from "../src/dashboard-server";
import { runWorkerAdviseAction } from "../src/lib/worker/advise-command";
import type { AdviseAction } from "../src/lib/worker/advise-command";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { ADVISOR_TOML, AdvisorFixture, NOW } from "./advisor-fixture";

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

test("--json prints the contract's document, the same as GET /api/advisor", async () => {
  const { code, stdout } = advise("--json");
  expect(code).toBe(0);
  const body = JSON.parse(stdout);
  expect(body).toMatchObject({ evaluatedAt: NOW, windowDays: 30 });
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
