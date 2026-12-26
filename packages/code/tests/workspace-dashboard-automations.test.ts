import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ESTIMATION_JOB_PREFIX } from "../src/lib/automation/scheduled-jobs";
import { AutomationStateStore } from "../src/lib/automation/state";
import {
  WORKSPACE_MANUAL_RUN_UNAVAILABLE,
  loadWorkspaceAutomationActions,
} from "../src/lib/automation/workspace-dashboard";
import type { AutomationConfig } from "../src/lib/automation/config";
import { DashboardData, handleAutomations } from "../src/lib/observability/dashboard-api";
import type { DashboardAutomationView } from "../src/lib/observability/dashboard-api";
import { workspaceDbPath } from "../src/lib/workspace/paths";

const CONFIG = `
[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"

[[automations]]
id = "nightly-deps"
enabled = true
cron = "0 3 * * *"
repo = "web"
open_pr = true
prompt = "Bump dependencies."

[[automations]]
id = "paused-sweep"
enabled = false
interval = "12h"
repo = "api"
prompt = "Sweep stale branches."
`;

describe("loadWorkspaceAutomationActions", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ws-dash-automations-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("lists the workspace [[automations]] with durable next-due times", () => {
    writeFileSync(join(dir, "workspace.toml"), CONFIG);
    const store = new AutomationStateStore(workspaceDbPath(dir));
    store.register(
      { id: "nightly-deps", cron: "0 3 * * *" } as AutomationConfig,
      1_800_000_000_000,
    );

    const list = loadWorkspaceAutomationActions(dir).list();

    expect(list.map((item) => item.id)).toEqual(["nightly-deps", "paused-sweep"]);
    expect(list[0]).toMatchObject({
      enabled: true,
      cron: "0 3 * * *",
      repo: "web",
      openPr: true,
      prompt: "Bump dependencies.",
      nextDueAt: 1_800_000_000_000,
    });
    expect(list[1]).toMatchObject({ enabled: false, interval: "12h", repo: "api", openPr: false });
    expect(list[1].nextDueAt).toBeUndefined();
  });

  test("serves no next run for disabled entries and keeps their schedule rows", () => {
    const estimation = `
[[teams]]
name = "core"
tracker = "linear"
task_query = "all"
repo = "web"

[[estimations]]
id = "sizing"
enabled = false
cron = "0 5 * * *"
team = "core"
query = "all"
`;
    writeFileSync(join(dir, "workspace.toml"), CONFIG + estimation);
    const ids = ["nightly-deps", "paused-sweep", `${ESTIMATION_JOB_PREFIX}sizing`];
    for (const stored of [Date.now() - 86_400_000, Date.now() + 86_400_000]) {
      const store = new AutomationStateStore(workspaceDbPath(dir));
      for (const id of ids) {
        store.unregister(id);
        store.register({ id, cron: "0 3 * * *" } as AutomationConfig, stored);
      }
      store.close();

      const data = new DashboardData({
        dbPath: workspaceDbPath(dir),
        workingDir: dir,
        workspaceDir: dir,
        automationActions: loadWorkspaceAutomationActions(dir),
      });
      try {
        const { automations } = handleAutomations(data).body as {
          automations: DashboardAutomationView[];
        };
        expect(automations.map((item) => [item.id, item.nextDueAt])).toEqual([
          [ids[0], stored],
          [ids[1], undefined],
          [ids[2], undefined],
        ]);
      } finally {
        data.close();
      }

      const after = new AutomationStateStore(workspaceDbPath(dir));
      expect(ids.map((id) => after.get(id)?.nextDueAt)).toEqual([stored, stored, stored]);
      after.close();
    }
  });

  test("lists automations without next-due times before the worker ever ran", () => {
    writeFileSync(join(dir, "workspace.toml"), CONFIG);
    const list = loadWorkspaceAutomationActions(dir).list();
    expect(list).toHaveLength(2);
    expect(list.every((item) => item.nextDueAt === undefined)).toBe(true);
  });

  test("a missing or invalid workspace.toml yields an empty catalog, not an error", () => {
    expect(loadWorkspaceAutomationActions(dir).list()).toEqual([]);
    writeFileSync(join(dir, "workspace.toml"), "[[automations]\nbroken");
    expect(loadWorkspaceAutomationActions(dir).list()).toEqual([]);
  });

  test("Run now is refused: workspace runs need the worker's fleet pipeline", async () => {
    writeFileSync(join(dir, "workspace.toml"), CONFIG);
    const outcome = await loadWorkspaceAutomationActions(dir).trigger("nightly-deps");
    expect(outcome).toEqual({ ok: false, reason: WORKSPACE_MANUAL_RUN_UNAVAILABLE });
  });
});
