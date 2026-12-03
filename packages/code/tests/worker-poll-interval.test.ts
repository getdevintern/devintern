/**
 * Characterization: a reloaded `[defaults].poll_interval` reaches every poller
 * the workspace worker wires through its runtime registry (task, CI,
 * auto-merge, mention sweep, GitLab review and CI).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { AutoMergeWatcherAcquirer } from "../src/lib/acquirers/auto-merge-watcher";
import type { ChangeDetector } from "../src/lib/acquirers/change-detector";
import { CiFailureWatcherAcquirer } from "../src/lib/acquirers/ci-failure-watcher";
import { GitLabReviewPollingAcquirer } from "../src/lib/acquirers/gitlab-review-polling";
import { MentionSweepAcquirer } from "../src/lib/acquirers/mention-sweep";
import { TaskPollingAcquirer } from "../src/lib/acquirers/task-polling";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import { buildFleetEvents } from "../src/lib/workspace/fleet-event-acquirers";
import type { RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import { openWorkspaceState } from "../src/lib/workspace/state";
import type { WorkspaceState } from "../src/lib/workspace/state";
import { createPickupGate } from "../src/lib/worker/schedule";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import { buildTrackerTaskAcquirers } from "../src/lib/workspace/worker-sources";
import { createWorkerRuntime } from "../src/lib/workspace/worker-runtime";

const GITHUB_TOML = `
[defaults]
tracker = "markdown"
poll_interval = 60

[[repos]]
name = "backend"
remote = "https://github.com/acme/backend.git"
`;

const GITLAB_TOML = `
[defaults]
tracker = "markdown"
poll_interval = 60

[[repos]]
name = "gitlab"
remote = "https://gitlab.com/acme/widgets.git"
[repos.env]
DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"
GITLAB_CODE_HOST_TOKEN = "test-token"
GITLAB_CODE_HOST_URL = "https://gitlab.com"
`;

const GITHUB_ENV = [
  "GITHUB_TOKEN",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
] as const;

/** Prototype spy recording each `updateInterval` call as `<poller>:<seconds>`. */
function recordIntervals(
  pollers: Record<string, { prototype: { updateInterval(seconds: number): void } }>,
) {
  const calls: string[] = [];
  const spies = Object.entries(pollers).map(([name, poller]) =>
    spyOn(poller.prototype, "updateInterval").mockImplementation((seconds: number) => {
      calls.push(`${name}:${seconds}`);
    }),
  );
  return { calls, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

function reloadPollInterval(runtime: ReturnType<typeof createWorkerRuntime>, seconds: number) {
  const config = parseWorkspaceConfig(GITHUB_TOML);
  config.defaults.pollIntervalSeconds = seconds;
  runtime.applyConfig(config);
}

describe("poll_interval reload reaches every poller", () => {
  let workspaceDir: string;
  let state: WorkspaceState;
  const savedEnv: Partial<Record<string, string>> = {};
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    workspaceDir = join(tmpdir(), `ws-poll-interval-${crypto.randomUUID()}`);
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
    for (const key of GITHUB_ENV) savedEnv[key] = process.env[key];
    // Pollers are built but never started; block the network regardless.
    globalThis.fetch = (async () => {
      throw new Error("network disabled in tests");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const key of GITHUB_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  async function buildEvents(config: WorkspaceConfig) {
    const runtime = createWorkerRuntime(config);
    const events = await buildFleetEvents({
      config,
      workspaceDir,
      state,
      repoManager: {} as RepoManagerLike,
      searchTasks: async () => ({ tasks: [] }),
      query: "status=todo",
      intervalSeconds: config.defaults.pollIntervalSeconds,
      runtime,
    });
    return { runtime, events };
  }

  test("GitHub CI, auto-merge, and mention-sweep pollers", async () => {
    for (const key of GITHUB_ENV) delete process.env[key];
    process.env.GITHUB_TOKEN = "test-token";
    const { runtime, events } = await buildEvents(parseWorkspaceConfig(GITHUB_TOML));
    expect(events.acquirers.map((acquirer) => acquirer.name)).toContain("poll:ci-failures");

    const recorded = recordIntervals({
      ci: CiFailureWatcherAcquirer,
      autoMerge: AutoMergeWatcherAcquirer,
      mentions: MentionSweepAcquirer,
    });
    try {
      reloadPollInterval(runtime, 20);
      expect(recorded.calls.sort()).toEqual(["autoMerge:20", "ci:20", "mentions:20"]);
    } finally {
      recorded.restore();
      await runtime.stop();
    }
  });

  test("GitLab review and CI pollers", async () => {
    for (const key of GITHUB_ENV) delete process.env[key];
    const { runtime, events } = await buildEvents(parseWorkspaceConfig(GITLAB_TOML));
    expect(
      events.acquirers.some((acquirer) => acquirer instanceof GitLabReviewPollingAcquirer),
    ).toBe(true);

    const recorded = recordIntervals({
      gitlabReviews: GitLabReviewPollingAcquirer,
      ci: CiFailureWatcherAcquirer,
    });
    try {
      reloadPollInterval(runtime, 25);
      expect(recorded.calls.sort()).toEqual(["ci:25", "gitlabReviews:25"]);
    } finally {
      recorded.restore();
      await runtime.stop();
    }
  });

  test("tracker task pollers", async () => {
    const config = parseWorkspaceConfig(GITHUB_TOML);
    const runtime = createWorkerRuntime(config);
    const acquirers = await buildTrackerTaskAcquirers({
      runtime,
      config,
      workspaceDir,
      state,
      repoManager: {} as RepoManagerLike,
      supervisor: createTaskSupervisor(config.workspace.execution),
      sources: [
        {
          tracker: "markdown",
          query: () => "status=todo",
          searchTasks: async () => ({ tasks: [] }),
          detector: {} as ChangeDetector,
          client: {} as never,
        },
      ],
      multiTeam: false,
      retryQueue: { activeTaskKeys: () => new Set<string>() },
      pickupGate: createPickupGate(null),
      intervalSeconds: 60,
      dependencyGates: new Map(),
    });
    expect(acquirers[0]).toBeInstanceOf(TaskPollingAcquirer);

    const recorded = recordIntervals({ tasks: TaskPollingAcquirer });
    try {
      reloadPollInterval(runtime, 30);
      expect(recorded.calls).toEqual(["tasks:30"]);
    } finally {
      recorded.restore();
      await runtime.stop();
    }
  });
});
