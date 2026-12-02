import { describe, expect, test } from "bun:test";

import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import {
  STARTUP_ONLY_SETTINGS,
  validateReloadedWorkspaceConfig,
} from "../src/lib/workspace/worker-reload";

const BASE_TOML = `
[defaults]
tracker = "markdown"
poll_interval = 60

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

const CONTEXT = { multiTeam: false, sourceCount: 1 };

function base(): WorkspaceConfig {
  return parseWorkspaceConfig(BASE_TOML);
}

/**
 * One edit per startup-only section. Every entry in STARTUP_ONLY_SETTINGS must
 * have one, so a new startup-only section cannot ship without a test.
 */
const EDITS: Record<string, (config: WorkspaceConfig) => void> = {
  "[workspace].mode": (config) => {
    config.workspace.mode = "automations_only";
  },
  "[defaults].tracker": (config) => {
    config.defaults.tracker = "jira";
  },
  "[[teams]]": (config) => {
    config.teams = [{ ...config.teams[0], name: "platform", tracker: "linear" } as never];
  },
  "[[error_monitors]]": (config) => {
    config.errorMonitors = [{ id: "sentry-backend", repo: "backend" } as never];
  },
  "[workspace].dashboard": (config) => {
    config.workspace.dashboard = !config.workspace.dashboard;
  },
  "[dashboard]": (config) => {
    config.dashboard = {
      ...config.dashboard,
      tailscaleAutodetect: !config.dashboard.tailscaleAutodetect,
    };
  },
  "[worker.schedule]": (config) => {
    config.worker.schedule = { timezone: "UTC", active: ["Mon-Fri 09:00-17:00"] } as never;
  },
};

describe("STARTUP_ONLY_SETTINGS", () => {
  test("every startup-only section has an edit in this table", () => {
    expect(STARTUP_ONLY_SETTINGS.map((setting) => setting.section).sort()).toEqual(
      Object.keys(EDITS).sort(),
    );
  });

  test.each(STARTUP_ONLY_SETTINGS.map((setting) => [setting.section, setting.message] as const))(
    "a reload changing %s is rejected",
    (section, message) => {
      const current = base();
      const next = base();
      EDITS[section]!(next);
      const before = JSON.stringify(current);
      expect(() => validateReloadedWorkspaceConfig(next, current, CONTEXT)).toThrow(message);
      expect(JSON.stringify(current)).toBe(before);
    },
  );

  test("dashboard_port changes keep the existing message", () => {
    const current = base();
    const next = base();
    next.workspace.dashboardPort = 4567;
    expect(() => validateReloadedWorkspaceConfig(next, current, CONTEXT)).toThrow(
      "[workspace].dashboard and dashboard_port are startup-only; restart the worker to change them.",
    );
  });

  test("a reload that changes only reloadable settings is accepted", () => {
    const current = base();
    const next = base();
    next.defaults.pollIntervalSeconds = 15;
    next.defaults.taskQuery = "status = todo";
    next.workspace.execution = {
      ...next.workspace.execution,
      maxConcurrency: 3,
      maxConcurrencyPerRepo: 2,
    };
    next.workspace.worktreesTtlDays = 3;
    expect(() => validateReloadedWorkspaceConfig(next, current, CONTEXT)).not.toThrow();
  });
});
