import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import type { TrialRequest } from "../src/lib/automation/trial";
import { loadCatalogPack } from "../src/lib/automation/catalog";
import { loadWorkspaceAutomationActions } from "../src/lib/automation/workspace-dashboard";
import type {
  AddedAutomationResponse,
  AutomationPacksResponse,
} from "../src/lib/observability/dashboard-automation-packs";
import { ProposalStore } from "../src/lib/state/proposals";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import { AdvisorFixture } from "./advisor-fixture";

const TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"
[repos.env]
API_SECRET = "s3cr3t-value"

[[repos]]
name = "api"
remote = "https://gitlab.com/acme/api.git"

[[repos]]
name = "laptop"
remote = "https://github.com/acme/laptop.git"
manual_only = true
`;
const INSTALL = { packId: "dependency-security", repo: "web", schedule: "0 8 * * 1" };

let fixture: AdvisorFixture;
let server: ReturnType<typeof startDashboardServer>;

beforeEach(() => {
  fixture = new AdvisorFixture(TOML);
  server = startDashboardServer({
    port: 0,
    dbPath: fixture.dbPath,
    queueDbPath: fixture.dbPath,
    workspaceDir: fixture.workspaceDir,
    automationActions: loadWorkspaceAutomationActions(fixture.workspaceDir),
    tailscaleAutodetect: false,
  });
});
afterEach(async () => {
  await server.stop(true);
  fixture.dispose();
});

const base = () => `http://127.0.0.1:${server.port}`;
const configPath = () => join(fixture.workspaceDir, "workspace.toml");
const get = async <T>(path: string) => {
  const response = await fetch(`${base()}${path}`);
  return { status: response.status, body: (await response.json()) as T };
};
const add = async (body: unknown, headers: Record<string, string> = { Origin: base() }) => {
  const response = await fetch(`${base()}/api/automations`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as AddedAutomationResponse & { error?: string },
  };
};
const automations = () => loadWorkspaceConfig(configPath()).automations;

test("lists every bundled pack with its prompt, and only repositories the worker serves", async () => {
  const { status, body } = await get<AutomationPacksResponse>("/api/automation-packs");
  expect(status).toBe(200);
  expect(body.packs).toHaveLength(7);
  expect(body.packs.find(({ id }) => id === "dependency-security")).toEqual({
    id: "dependency-security",
    name: "Dependency security",
    description: loadCatalogPack("dependency-security").description,
    schedule: "0 8 * * 1",
    openPr: true,
    prompt: loadCatalogPack("dependency-security").prompt.trimEnd(),
  });
  expect(body.repos).toEqual([
    { name: "web", requires: ["gh signed in on the worker host"] },
    { name: "api", requires: ["glab signed in on the worker host"] },
  ]);
  writeFileSync(configPath(), "[");
  expect((await get<AutomationPacksResponse>("/api/automation-packs")).body.repos).toBeNull();
});

describe("trying a pack", () => {
  const PACK = "dependency-security";
  const tried = (extra = {}) =>
    fixture.run({ automation_id: PACK, repo: "web", origin: "manual", trial: 1, ...extra });
  const addPack = async (runId: number) =>
    (await get<{ addPack?: unknown }>(`/api/runs/${runId}`)).body.addPack;

  test("without a worker the reason is served, and a trial is refused with it", async () => {
    const { body } = await get<AutomationPacksResponse>("/api/automation-packs");
    expect(body.trialsUnavailable).toStartWith("The worker is not running.");
    const response = await fetch(`${base()}/api/automations/${PACK}/trial`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base() },
      body: JSON.stringify({ repo: "web" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: body.trialsUnavailable });
  });

  test("passes the repository and schedule on, and refuses a malformed body", async () => {
    const requests: TrialRequest[] = [];
    await server.stop(true);
    server = startDashboardServer({
      port: 0,
      dbPath: fixture.dbPath,
      queueDbPath: fixture.dbPath,
      workspaceDir: fixture.workspaceDir,
      automationActions: {
        ...loadWorkspaceAutomationActions(fixture.workspaceDir),
        tryOut: async (request) => {
          requests.push(request);
          return { ok: true };
        },
      },
      tailscaleAutodetect: false,
    });
    const { body } = await get<AutomationPacksResponse>("/api/automation-packs");
    expect(body).not.toHaveProperty("trialsUnavailable");
    const start = async (json: unknown) =>
      (
        await fetch(`${base()}/api/automations/${PACK}/trial`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base() },
          body: JSON.stringify(json),
        })
      ).status;
    for (const invalid of [
      [],
      { repo: 1 },
      { repo: " " },
      { schedule: 6 },
      { schedule: "daily" },
    ]) {
      expect([invalid, await start(invalid)]).toEqual([invalid, 400]);
    }
    expect(requests).toEqual([]);
    expect(await start({ repo: "web", schedule: " 6h " })).toBe(202);
    expect(await start({})).toBe(202);
    expect(requests).toEqual([
      { id: PACK, repo: "web", schedule: { cron: undefined, interval: "6h" } },
      { id: PACK },
    ]);
  });

  test("the run says how to add what was tried, until it is installed", async () => {
    const run = tried({ trial_schedule: "15 6 * * 2" });
    const request = { packId: PACK, repo: "web", schedule: "15 6 * * 2" };
    expect(await addPack(run)).toEqual(request);
    // Without a chosen schedule, the pack's own.
    expect(await addPack(tried())).toEqual({ ...request, schedule: "0 8 * * 1" });
    expect((await add(request)).status).toBe(201);
    expect(await addPack(run)).toBeUndefined();
    expect(await addPack(tried({ repo: "api" }))).toMatchObject({ repo: "api" });
  });

  test("no other run offers a pack", async () => {
    for (const extra of [
      { trial: 0 },
      { automation_id: "my-own" },
      { repo: "removed" },
      { repo: undefined },
    ]) {
      expect([extra, await addPack(tried(extra))]).toEqual([extra, undefined]);
    }
    writeFileSync(
      configPath(),
      `${TOML}\n[[automations]]\nid = "${PACK}"\nrepo = "web"\ninterval = "6h"\nprompt = "Mine."\n`,
    );
    expect(await addPack(tried())).toBeUndefined();
  });
});

test("previews a schedule on the host's clock", async () => {
  const next = (schedule: string) =>
    get<{ nextRunAt: number; timeZone: string }>(
      `/api/automation-packs/next-run?schedule=${encodeURIComponent(schedule)}`,
    );
  const weekly = await next("30 8 * * 1");
  const date = new Date(weekly.body.nextRunAt);
  expect([date.getDay(), date.getHours(), date.getMinutes()]).toEqual([1, 8, 30]);
  expect(weekly.body.timeZone).not.toBe("");
  expect((await next("6h")).body.nextRunAt - Date.now()).toBeGreaterThan(5.9 * 3_600_000);
  for (const invalid of ["", "daily", "0", "6x", "0 0 30 2 *", "* * * * * *", "0 25 * * *"]) {
    expect([invalid, (await next(invalid)).status]).toEqual([invalid, 400]);
  }
  expect((await next("9".repeat(300))).status).toBe(400);
});

describe("adding a pack", () => {
  test("installs it with the chosen schedule and resolves the opportunity", async () => {
    const checkout = join(fixture.workspaceDir, "worktrees", "web", "base");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "bun.lock"), "x\n");

    const { status, body } = await add({ ...INSTALL, schedule: " 15  6 * * 2 " });
    expect({ status, body }).toMatchObject({
      status: 201,
      body: { automationId: "dependency-security", repo: "web", reload: "no_worker" },
    });
    expect(new Date(body.nextRunAt).getDay()).toBe(2);
    expect(automations()).toMatchObject([
      { id: "dependency-security", enabled: true, cron: "15 6 * * 2", repo: "web", openPr: true },
    ]);
    expect(await get("/api/automations")).toMatchObject({
      body: { automations: [{ id: "dependency-security", schedule: "15 6 * * 2" }] },
    });
    expect(await get("/api/advisor?all=true")).toMatchObject({
      body: { opportunities: [{ key: "pack:dependency-security:web", status: "resolved" }] },
    });
  });

  test("records who changed the configuration, without secrets in the diff", async () => {
    await add(INSTALL);
    const store = new ProposalStore(fixture.dbPath);
    try {
      const [change, ...others] = store.list();
      expect(others).toEqual([]);
      expect(change).toMatchObject({
        kind: "workspace_config",
        status: "applied",
        actor: "dashboard:local",
        result: { detail: { automationId: "dependency-security" } },
      });
      const { diff } = change!.payload as { diff: string };
      expect(diff).toContain('+id = "dependency-security"');
      expect(diff).not.toContain("s3cr3t-value");
    } finally {
      store.close();
    }
  });

  test("a taken id gets one that names the repository; an interval works", async () => {
    await add(INSTALL);
    const second = await add({ ...INSTALL, repo: "api", schedule: "12h" });
    expect(second.body.automationId).toBe("dependency-security-api");
    expect(automations()[1]).toMatchObject({ repo: "api", interval: "12h" });
    // A prompt file left by a removed automation takes the id too.
    writeFileSync(join(fixture.workspaceDir, "prompts", "docs-drift.md"), "Mine.\n");
    expect((await add({ ...INSTALL, packId: "docs-drift" })).body.automationId).toBe(
      "docs-drift-web",
    );
  });

  test("the same pack is not added to a repository twice", async () => {
    await add(INSTALL);
    const before = readFileSync(configPath(), "utf8");
    expect(await add(INSTALL)).toMatchObject({
      status: 409,
      body: { error: 'web already has this pack, as automation "dependency-security"' },
    });
    expect(readFileSync(configPath(), "utf8")).toBe(before);
  });

  test.each([
    ["an invalid schedule", { ...INSTALL, schedule: "every monday" }, 400],
    ["a schedule that never comes", { ...INSTALL, schedule: "0 0 30 2 *" }, 400],
    ["an unknown pack", { ...INSTALL, packId: "nope" }, 404],
    ["a path as pack", { ...INSTALL, packId: "../packs/docs-drift" }, 404],
    ["a manual_only repository", { ...INSTALL, repo: "laptop" }, 409],
    ["an unknown repository", { ...INSTALL, repo: "nope" }, 409],
    ["a path as repository", { ...INSTALL, repo: "../web" }, 400],
    ["prompt text", { ...INSTALL, prompt: "Do something else" }, 400],
    ["a path", { ...INSTALL, promptFile: "/etc/passwd" }, 400],
    ["a missing repository", { packId: "docs-drift", schedule: "1d" }, 400],
    ["no body", null, 400],
  ])("%s is refused and changes nothing", async (_name, body, status) => {
    const answer = await add(body);
    expect(answer.status).toBe(status);
    expect(answer.body.error).toBeString();
    expect(readFileSync(configPath(), "utf8")).toBe(TOML);
    expect(existsSync(join(fixture.workspaceDir, "prompts"))).toBe(false);
  });

  test("an invalid workspace.toml is refused without quoting it", async () => {
    writeFileSync(configPath(), 'token = "s3cr3t-value\n');
    const answer = await add(INSTALL);
    expect(answer.status).toBe(409);
    expect(answer.body.error).not.toContain("s3cr3t");
  });

  test("a cross-origin request is refused", async () => {
    expect((await add(INSTALL, { Origin: "https://evil.example" })).status).toBe(403);
    expect(readFileSync(configPath(), "utf8")).toBe(TOML);
  });
});
