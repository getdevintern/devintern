import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { hostname, tmpdir } from "os";
import { join } from "path";

import { AutomationAcquirer } from "../src/lib/automation/acquirer";
import type { AutomationAcquirerOptions } from "../src/lib/automation/acquirer";
import type { AutomationConfig } from "../src/lib/automation/config";
import { AutomationStateStore } from "../src/lib/automation/state";
import { AUTOMATION_TRIAL_ENV, isTrialRun, withTrialNotice } from "../src/lib/automation/trial-env";
import { resolveTrial, trialRunEnv } from "../src/lib/automation/trial";
import { runTry } from "../src/lib/automation/try-command";
import { composeScheduledJobActions } from "../src/lib/automation/scheduled-jobs";
import { tryAutomationViaWorkerDashboard } from "../src/lib/proposals/worker-dashboard-trigger";
import { resolveRunIdentity } from "../src/lib/task/run-identity";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";

const PACK = "dependency-security";
const MINUTE = 60_000;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "automation-trial-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(repos: string[], automations = ""): string {
  const path = join(dir, "workspace.toml");
  const tables = repos.map(
    (name) => `[[repos]]\nname = "${name}"\nremote = "https://example.com/${name}.git"\n`,
  );
  writeFileSync(path, `[defaults]\ntracker = "markdown"\n\n${tables.join("\n")}\n${automations}`);
  return path;
}

const NIGHTLY = `[[automations]]
id = "nightly"
enabled = false
interval = "15m"
repo = "web"
open_pr = true
prompt = "Tidy up."
`;

describe("trial marker", () => {
  test("only the exact marker makes a trial", () => {
    expect(isTrialRun({})).toBe(false);
    expect(isTrialRun({ [AUTOMATION_TRIAL_ENV]: "0" })).toBe(false);
    const env = trialRunEnv({ HOME: "/h" }, { interval: "6h" });
    expect(isTrialRun(env)).toBe(true);
    expect(env.HOME).toBe("/h");
    expect(resolveRunIdentity(env)).toMatchObject({ trial: true, trialSchedule: "6h" });
    expect(resolveRunIdentity({ ...env, [AUTOMATION_TRIAL_ENV]: undefined })).not.toHaveProperty(
      "trialSchedule",
    );
  });

  test("the agent is told about a trial, and only about a trial", () => {
    const saved = process.env[AUTOMATION_TRIAL_ENV];
    try {
      delete process.env[AUTOMATION_TRIAL_ENV];
      expect(withTrialNotice("Do it.")).toBe("Do it.");
      process.env[AUTOMATION_TRIAL_ENV] = "1";
      const prompt = withTrialNotice("Do it.");
      expect(prompt).toStartWith("Do it.");
      expect(prompt).toContain("Do not change anything outside this checkout");
    } finally {
      if (saved === undefined) delete process.env[AUTOMATION_TRIAL_ENV];
      else process.env[AUTOMATION_TRIAL_ENV] = saved;
    }
  });
});

describe("resolveTrial", () => {
  function resolve(repos: string[], request: { id: string; repo?: string }, automations = "") {
    const config = loadWorkspaceConfig(writeConfig(repos, automations));
    return resolveTrial(config, config.automations, request);
  }

  test("a disabled configured automation is tried as configured", () => {
    expect(resolve(["web", "api"], { id: "nightly" }, NIGHTLY)).toMatchObject({
      ok: true,
      key: "nightly",
      automation: { id: "nightly", prompt: "Tidy up.", repo: "web", openPr: true },
    });
  });

  test("a bundled pack runs with its defaults and writes nothing", () => {
    const path = writeConfig(["web", "api"]);
    const before = readFileSync(path, "utf8");
    const config = loadWorkspaceConfig(path);
    expect(resolveTrial(config, [], { id: PACK, repo: "api" })).toMatchObject({
      ok: true,
      key: PACK,
      automation: { id: PACK, enabled: false, repo: "api", openPr: true, allowNoChanges: true },
    });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(dir)).toEqual(["workspace.toml"]);
  });

  test("a pack keeps the schedule it was tried with; a configured automation keeps its own", () => {
    const schedule = { cron: "15 6 * * 2" };
    const pack = resolveTrial(loadWorkspaceConfig(writeConfig(["web"])), [], {
      id: PACK,
      schedule,
    });
    expect(pack).toMatchObject({ automation: { cron: "15 6 * * 2" } });
    const config = loadWorkspaceConfig(writeConfig(["web"], NIGHTLY));
    expect(resolveTrial(config, config.automations, { id: "nightly", schedule })).toMatchObject({
      automation: { interval: "15m" },
    });
  });

  test("a pack takes the only repo, and asks when there are several", () => {
    expect(resolve(["web"], { id: PACK })).toMatchObject({ automation: { repo: "web" } });
    expect(resolve(["web", "api"], { id: PACK })).toMatchObject({ ok: false });
    expect(resolve(["web"], { id: PACK, repo: "nope" })).toMatchObject({ ok: false });
  });

  test("a manual_only repo cannot be tried on", () => {
    const path = writeConfig(["web"]);
    writeFileSync(
      path,
      `${readFileSync(path, "utf8")}\n[[repos]]\nname = "hands-off"\nremote = "https://example.com/h.git"\nmanual_only = true\n`,
    );
    const config = loadWorkspaceConfig(path);
    expect(resolveTrial(config, [], { id: PACK, repo: "hands-off" })).toMatchObject({ ok: false });
  });

  test("an installed pack can also be tried in another repo, under a key of its own", () => {
    const installed = NIGHTLY.replace("nightly", PACK);
    expect(resolve(["web", "api"], { id: PACK, repo: "web" }, installed)).toMatchObject({
      key: PACK,
      automation: { prompt: "Tidy up." },
    });
    expect(resolve(["web", "api"], { id: PACK, repo: "api" }, installed)).toMatchObject({
      key: `${PACK}@api`,
      automation: { repo: "api" },
    });
  });

  test("says why an id or repo does not fit", () => {
    expect(resolve(["web"], { id: "nope" })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("neither a configured automation nor a bundled pack"),
    });
    expect(resolve(["web", "api"], { id: "nightly", repo: "api" }, NIGHTLY)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('runs in "web", not in "api"'),
    });
  });
});

describe("AutomationAcquirer triggerTrial", () => {
  let now = 0;
  let acquirer: AutomationAcquirer | undefined;
  let finish: (ok: boolean) => void = () => {};
  let trials: string[] = [];
  let scheduled: string[] = [];
  let ticks: Array<() => void> = [];

  const automation = (enabled: boolean): AutomationConfig => ({
    id: "nightly",
    enabled,
    prompt: "p",
    interval: "15m",
    intervalMs: 15 * MINUTE,
  });

  async function start(
    automations: AutomationConfig[],
    extra: Partial<AutomationAcquirerOptions> = {},
  ): Promise<AutomationAcquirer> {
    now = 0;
    trials = [];
    scheduled = [];
    ticks = [];
    const spawned = (list: string[]) => (target: AutomationConfig) => {
      list.push(target.id);
      return {
        completion: new Promise<boolean>((resolve) => (finish = resolve)),
        terminate: () => finish(false),
      };
    };
    acquirer = new AutomationAcquirer({
      automations,
      dbPath: join(dir, "queue.db"),
      now: () => now,
      resolveContext: async () => ({ cwd: dir, env: {}, release() {} }),
      spawnRun: spawned(scheduled),
      spawnTrialRun: spawned(trials),
      setTimer: ((run: () => void) => ticks.push(run)) as unknown as typeof setTimeout,
      clearTimer: (() => {}) as unknown as typeof clearTimeout,
      harnessBlockedUntil: () => null,
      ...extra,
    });
    await acquirer.start();
    return acquirer;
  }

  /** Run the armed timer, as time reaching the next occurrence would. */
  async function tick(at: number): Promise<void> {
    now = at;
    ticks.at(-1)?.();
    await Bun.sleep(5);
  }

  const row = () => {
    const store = new AutomationStateStore(join(dir, "queue.db"));
    try {
      return store.get("nightly");
    } finally {
      store.close();
    }
  };

  afterEach(async () => {
    finish(true);
    await acquirer?.stop();
    acquirer = undefined;
  });

  test("a disabled automation can be tried", async () => {
    const worker = await start([automation(false)]);
    expect(await worker.triggerManual("nightly")).toMatchObject({ ok: false });
    expect(await worker.triggerTrial({ id: "nightly" })).toEqual({ ok: true });
    expect(trials).toEqual(["nightly"]);
    expect(await worker.triggerTrial({ id: "nightly" })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("already running"),
    });
  });

  test("leaves the schedule cursor and last run alone, and gives the lease back", async () => {
    const worker = await start([automation(true)]);
    await tick(1);
    const before = row();
    expect(await worker.triggerTrial({ id: "nightly" })).toEqual({ ok: true });
    expect(row()?.leaseOwner).toBeDefined();
    expect(worker.listSchedules()[0]?.activity).toMatchObject({
      state: "running",
      trigger: "trial",
    });
    finish(true);
    await Bun.sleep(5);
    const after = row();
    expect(after?.leaseOwner).toBeUndefined();
    expect(after?.nextDueAt).toBe(before?.nextDueAt as number);
    expect(after?.lastScheduledAt).toBe(before?.lastScheduledAt);
  });

  test("an occurrence due during its own trial is skipped, and the next one runs", async () => {
    const worker = await start([automation(true)]);
    const due = row()?.nextDueAt as number;
    now = due - 1;
    expect(await worker.triggerTrial({ id: "nightly" })).toEqual({ ok: true });
    await tick(due);
    expect(scheduled).toEqual([]);
    const next = row()?.nextDueAt as number;
    expect(next).toBeGreaterThan(due);
    finish(true);
    await Bun.sleep(5);
    await tick(next);
    expect(scheduled).toEqual(["nightly"]);
  });

  test("an automation enabled during its trial does not run next to it", async () => {
    const worker = await start([automation(false)]);
    expect(await worker.triggerTrial({ id: "nightly" })).toEqual({ ok: true });
    worker.applyAutomations([automation(true)]);
    await tick((row()?.nextDueAt as number) + 1);
    expect(scheduled).toEqual([]);
    expect(trials).toEqual(["nightly"]);
  });

  test("a pack that is not installed runs through the resolver without a schedule row", async () => {
    const config = loadWorkspaceConfig(writeConfig(["web"]));
    const worker = await start([], {
      resolveTrial: (request, entries) => resolveTrial(config, entries, request),
    });
    expect(await worker.triggerTrial({ id: PACK })).toEqual({ ok: true });
    expect(trials).toEqual([PACK]);
    expect(await worker.triggerTrial({ id: PACK })).toMatchObject({ ok: false });
    expect(row()).toBeNull();
  });

  test("a usage limit holds a trial as it holds Run now", async () => {
    const worker = await start([automation(true)], { harnessBlockedUntil: () => 10 * MINUTE });
    expect(await worker.triggerTrial({ id: "nightly" })).toMatchObject({ ok: false });
    expect(trials).toEqual([]);
  });

  test("only prompt automations can be tried", async () => {
    const worker = await start([automation(true)]);
    const actions = composeScheduledJobActions({ automations: worker });
    expect(await actions.tryOut?.({ id: "estimation:groom" })).toMatchObject({ ok: false });
    expect(await actions.tryOut?.({ id: "nightly" })).toEqual({ ok: true });
  });
});

describe("automations try", () => {
  test("reports a wrong id or repo without a running worker", async () => {
    const configPath = writeConfig(["web", "api"]);
    const paths = () => ({ workspaceDir: dir, configPath });
    expect(await runTry([], paths)).toBe(1);
    expect(await runTry(["nope"], paths)).toBe(1);
    expect(await runTry([PACK], paths)).toBe(1);
    expect(existsSync(join(dir, "prompts"))).toBe(false);
  });

  test("a worker without the route is not asked for a real run", async () => {
    writeConfig(["web"]);
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: Date.now(), hostname: hostname() }),
    );
    const paths: string[] = [];
    const old = (async (url: string | URL | Request) => {
      paths.push(new URL(String(url)).pathname);
      return Response.json({ error: "not found" }, { status: 404 });
    }) as typeof fetch;
    const outcome = await tryAutomationViaWorkerDashboard({ workspaceDir: dir }, { id: PACK }, old);
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining("update and restart"),
    });
    expect(paths).toEqual([`/api/automations/${PACK}/trial`]);
  });
});
