import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearWorkerRestartRequest,
  readWorkerRestartCancel,
  readWorkerRestartRequest,
  writeWorkerRestartStatus,
} from "../src/lib/worker/restart-request";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import {
  STARTUP_ONLY_SETTINGS,
  startWorkerConfigReloader,
  validateReloadedWorkspaceConfig,
} from "../src/lib/workspace/worker-reload";
import { createWorkerRuntime } from "../src/lib/workspace/worker-runtime";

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

describe("startWorkerConfigReloader restart-only scheduling", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fixture(toml: string, options: { sourceCount?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "worker-reload-restart-"));
    dirs.push(dir);
    const configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, toml);
    const config = parseWorkspaceConfig(toml);
    const runtime = createWorkerRuntime(config);
    const logs: string[] = [];
    const reloader = startWorkerConfigReloader({
      runtime,
      config,
      configPath,
      workspaceDir: dir,
      multiTeam: false,
      sourceCount: options.sourceCount ?? 1,
      pid: 4242,
      now: () => 1_000,
      log: (line) => logs.push(line),
    });
    return {
      dir,
      configPath,
      config,
      runtime,
      logs,
      reloader,
      write(next: string) {
        writeFileSync(configPath, next);
        return reloader.reload("test");
      },
    };
  }

  test("a restart-only change schedules a when-idle restart with the CLI timeout", () => {
    const f = fixture(BASE_TOML);
    try {
      const outcome = f.write(BASE_TOML.replace('tracker = "markdown"', 'tracker = "jira"'));
      expect(outcome.applied).toBe(false);
      expect(outcome.error).toContain("[defaults].tracker is startup-only");
      expect(f.config.defaults.tracker).toBe("markdown");
      expect(readWorkerRestartRequest(f.dir)).toMatchObject({
        pid: 4242,
        requestedAt: 1_000,
        timeoutMs: 3_600_000,
        reason: "config change ([defaults].tracker)",
      });
      expect(
        f.logs.some(
          (line) =>
            line.includes("[defaults].tracker") &&
            line.includes("restart scheduled once running jobs finish"),
        ),
      ).toBe(true);
    } finally {
      void f.runtime.stop();
    }
  });

  test("a reload with real validation errors does not schedule a restart", () => {
    const f = fixture(BASE_TOML, { sourceCount: 0 });
    try {
      const outcome = f.write(
        BASE_TOML.replace("poll_interval = 60", 'poll_interval = 60\ntask_query = "status = todo"'),
      );
      expect(outcome.error).toContain("task_query cannot be enabled live");
      expect(readWorkerRestartRequest(f.dir)).toBeNull();
      expect(f.logs.some((line) => line.includes("restart scheduled"))).toBe(false);
    } finally {
      void f.runtime.stop();
    }
  });

  test("[worker] restart_on_config_change = false keeps the old rejection behavior", () => {
    const offToml = `${BASE_TOML}\n[worker]\nrestart_on_config_change = false\n`;
    const f = fixture(offToml);
    try {
      const outcome = f.write(offToml.replace('tracker = "markdown"', 'tracker = "jira"'));
      expect(outcome.error).toContain("[defaults].tracker is startup-only");
      expect(readWorkerRestartRequest(f.dir)).toBeNull();
      expect(f.logs.some((line) => line.includes("restart scheduled"))).toBe(false);
    } finally {
      void f.runtime.stop();
    }
  });

  test("does not stack a second request while a restart is pending", () => {
    const f = fixture(BASE_TOML);
    try {
      f.write(BASE_TOML.replace('tracker = "markdown"', 'tracker = "jira"'));
      const first = readWorkerRestartRequest(f.dir);
      expect(first).not.toBeNull();
      f.reloader.reload("second save");
      expect(readWorkerRestartRequest(f.dir)).toEqual(first);
      expect(f.logs.filter((line) => line.includes("restart scheduled"))).toHaveLength(1);
      expect(f.logs.some((line) => line.includes("a restart is already pending"))).toBe(true);
    } finally {
      void f.runtime.stop();
    }
  });

  test("tries again on a later reload after an idle timeout released the request", () => {
    const f = fixture(BASE_TOML);
    try {
      f.write(BASE_TOML.replace('tracker = "markdown"', 'tracker = "jira"'));
      const first = readWorkerRestartRequest(f.dir);
      expect(first).not.toBeNull();
      // The watcher consumed the request, timed out, and released the hold.
      clearWorkerRestartRequest(f.dir);
      writeWorkerRestartStatus(f.dir, {
        id: first!.id,
        pid: 4242,
        state: "released",
        requestedAt: 1_000,
        updatedAt: 2_000,
        running: 1,
        queued: 0,
        timeoutAt: 3_601_000,
        message: "jobs did not finish",
      });
      f.reloader.reload("later reload");
      const second = readWorkerRestartRequest(f.dir);
      expect(second).not.toBeNull();
      expect(second!.id).not.toBe(first!.id);
      expect(f.logs.filter((line) => line.includes("restart scheduled"))).toHaveLength(2);
    } finally {
      void f.runtime.stop();
    }
  });

  test("reverting the change before the watcher picks it up clears the request", () => {
    const f = fixture(BASE_TOML);
    try {
      f.write(BASE_TOML.replace('tracker = "markdown"', 'tracker = "jira"'));
      expect(readWorkerRestartRequest(f.dir)).not.toBeNull();
      const outcome = f.write(BASE_TOML);
      expect(outcome.unchanged).toBe(true);
      expect(readWorkerRestartRequest(f.dir)).toBeNull();
      expect(f.logs.some((line) => line.includes("cancelled the scheduled restart"))).toBe(true);
    } finally {
      void f.runtime.stop();
    }
  });

  test("reverting the change after the watcher accepted it cancels the accepted wait", () => {
    const f = fixture(BASE_TOML);
    try {
      f.write(BASE_TOML.replace('tracker = "markdown"', 'tracker = "jira"'));
      const first = readWorkerRestartRequest(f.dir);
      expect(first).not.toBeNull();
      // The watcher consumed the request and wrote its waiting status.
      clearWorkerRestartRequest(f.dir);
      writeWorkerRestartStatus(f.dir, {
        id: first!.id,
        pid: 4242,
        state: "waiting",
        requestedAt: 1_000,
        updatedAt: 1_000,
        running: 1,
        queued: 0,
        timeoutAt: 3_601_000,
      });
      const outcome = f.write(BASE_TOML);
      expect(outcome.unchanged).toBe(true);
      expect(readWorkerRestartCancel(f.dir)).toMatchObject({ id: first!.id, pid: 4242 });
      expect(f.logs.some((line) => line.includes("cancelled the scheduled restart"))).toBe(true);
    } finally {
      void f.runtime.stop();
    }
  });
});
