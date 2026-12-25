/**
 * `[workspace].mode = "automations_only"`: config validation and every
 * worker gate that reads `isAutomationsOnly`. Each gate must be inert in the
 * mode even when GitHub, GitLab, relay, and tracker credentials are present.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { automationTaskArgs } from "../src/lib/automation/config";
import { relayReadinessCheck } from "../src/lib/observability/relay-readiness";
import { workSourcesCheck } from "../src/lib/observability/work-sources-readiness";
import { saveRelayState } from "../src/lib/relay/connect";
import { parseWorkspaceConfig, WorkspaceConfigError } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import { buildStackedPrAcquirer } from "../src/lib/workspace/stacked-pr-acquirer";
import { workspaceHasStartupWork } from "../src/lib/workspace/startup-work";
import { openWorkspaceState } from "../src/lib/workspace/state";
import type { WorkspaceState } from "../src/lib/workspace/state";
import { buildTrackerSources } from "../src/lib/workspace/tracker-sources";
import { buildFleetEventAcquirers } from "../src/lib/workspace/fleet-event-acquirers";
import { fleetTaskArgs } from "../src/lib/workspace/fleet-executor";
import { validateReloadedWorkspaceConfig } from "../src/lib/workspace/worker-reload";
import type { RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import type { RepoManager } from "../src/lib/workspace/repo-manager";
import {
  isAutomationsOnly,
  polledErrorMonitors,
  scheduledEstimations,
} from "../src/lib/workspace/worker-mode";

/** Every work source and follow-up switched on, plus credentials for each. */
const FULL_WORKSPACE = `
[workspace]
ci_failure_fix = true
auto_merge = true
conflict_resolution = "auto"

[defaults]
tracker = "jira"
task_query = "project = ABC"
worker_task_args = "--create-pr --auto-review --auto-review-iterations 3 --verbose"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"
sync_team_prs = false
[repos.env]
GITHUB_TOKEN = "ghp_test"

[[repos]]
name = "gl"
remote = "https://gitlab.com/acme/gl.git"
[repos.env]
DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"
GITLAB_CODE_HOST_TOKEN = "glpat-test"
GITLAB_CODE_HOST_URL = "https://gitlab.com"

[[error_monitors]]
id = "sentry-api"
provider = "sentry"
repo = "api"
organization = "acme"
project = "api"

[[estimations]]
id = "estimate"
enabled = true
query = "project = ABC"
cron = "0 * * * *"

[[automations]]
id = "nightly"
enabled = true
prompt = "Summarize yesterday's errors"
repo = "api"
cron = "0 3 * * *"
open_pr = false
`;

const AUTOMATIONS_ONLY = `[workspace]\nmode = "automations_only"\n${FULL_WORKSPACE.replace("[workspace]\n", "")}`;

function parse(toml: string): WorkspaceConfig {
  return parseWorkspaceConfig(toml, "workspace.toml");
}

function problems(toml: string): string[] {
  try {
    parse(toml);
    return [];
  } catch (error) {
    if (error instanceof WorkspaceConfigError) return error.problems;
    throw error;
  }
}

describe("[workspace].mode parsing", () => {
  test("defaults to full", () => {
    const config = parse(FULL_WORKSPACE);
    expect(config.workspace.mode).toBe("full");
    expect(isAutomationsOnly(config)).toBe(false);
  });

  test("accepts automations_only", () => {
    expect(isAutomationsOnly(parse(AUTOMATIONS_ONLY))).toBe(true);
  });

  test("rejects an unknown value", () => {
    expect(
      problems(`[workspace]\nmode = "automations-only"\n[defaults]\ntracker = "jira"`),
    ).toEqual(["[workspace].mode must be one of: full, automations_only."]);
  });

  test("rejects automations with open_pr = true", () => {
    const toml = AUTOMATIONS_ONLY.replace("open_pr = false", "open_pr = true");
    expect(problems(toml)).toEqual([
      '[[automations]] "nightly" has open_pr = true, but [workspace].mode = "automations_only" opens no PRs. Set open_pr = false, or remove [workspace].mode.',
    ]);
    // The same automation is fine in full mode.
    expect(problems(FULL_WORKSPACE.replace("open_pr = false", "open_pr = true"))).toEqual([]);
  });

  test("needs no tracker", () => {
    const toml = `
[workspace]
mode = "automations_only"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"

[[automations]]
id = "nightly"
enabled = true
prompt = "Summarize"
cron = "0 3 * * *"
`;
    expect(problems(toml)).toEqual([]);
    expect(problems(toml.replace('mode = "automations_only"', ""))).toContain(
      '[defaults].tracker is required (e.g. tracker = "jira").',
    );
  });
});

describe("task args", () => {
  test("drops every PR/review flag from worker_task_args, keeping the rest", () => {
    const config = parse(AUTOMATIONS_ONLY);
    expect(fleetTaskArgs(config)).toEqual(["--verbose"]);
    expect(fleetTaskArgs(parse(FULL_WORKSPACE))).toEqual([
      "--create-pr",
      "--auto-review",
      "--auto-review-iterations",
      "3",
      "--verbose",
    ]);
  });

  test("drops the built-in --create-pr default too", () => {
    const config = parse(AUTOMATIONS_ONLY.replace(/^worker_task_args = .*$/m, ""));
    expect(fleetTaskArgs(config)).toEqual([]);
  });

  test("automation runs stay --no-git", () => {
    const config = parse(AUTOMATIONS_ONLY);
    const automation = config.automations[0]!;
    expect(automationTaskArgs(automation, fleetTaskArgs(config))).toEqual([
      "--verbose",
      "--no-git",
      "--skip-clarity-check",
    ]);
  });
});

describe("work source gates", () => {
  test("no tracker sources, so no tracker polling or relay task evaluation", async () => {
    const config = parse(AUTOMATIONS_ONLY);
    // No Jira credentials anywhere: full mode would need them for the detector.
    const sources = await buildTrackerSources({
      config,
      workspaceDir: tmpdir(),
      initialQuery: config.defaults.taskQuery,
      pollIntervalMs: () => 60_000,
    });
    expect(sources).toEqual([]);
  });

  test("no Sentry monitors and no estimations", () => {
    const full = parse(FULL_WORKSPACE);
    expect(polledErrorMonitors(full).map((source) => source.id)).toEqual(["sentry-api"]);
    expect(scheduledEstimations(full).map((estimation) => estimation.id)).toEqual(["estimate"]);
    const config = parse(AUTOMATIONS_ONLY);
    expect(polledErrorMonitors(config)).toEqual([]);
    expect(scheduledEstimations(config)).toEqual([]);
  });

  test("only automations count as configured work", () => {
    const idle = { hasPending: () => false, listRunning: () => [] };
    const config = parse(AUTOMATIONS_ONLY);
    expect(workspaceHasStartupWork(config, idle, idle, false, "project = ABC")).toBe(true);
    const noAutomations = { ...config, automations: [] };
    // task_query, error monitors, and estimations do not keep it alive.
    expect(workspaceHasStartupWork(noAutomations, idle, idle, false, "project = ABC")).toBe(false);
    expect(
      workspaceHasStartupWork(
        noAutomations,
        idle,
        { hasPending: () => true, listRunning: () => [] },
        false,
        undefined,
      ),
    ).toBe(true);
  });
});

describe("PR and relay gates", () => {
  let workspaceDir: string;
  let state: WorkspaceState;
  const savedToken = process.env.GITHUB_TOKEN;

  beforeEach(() => {
    workspaceDir = join(tmpdir(), `ws-automations-only-${crypto.randomUUID()}`);
    mkdirSync(workspaceDir, { recursive: true });
    state = openWorkspaceState(workspaceDir);
    process.env.GITHUB_TOKEN = "ghp_process";
    saveRelayState(
      {
        relayUrl: "https://relay.test",
        customerId: "customer-1",
        connectedAt: new Date(0).toISOString(),
        registrations: [
          { kind: "repo", key: "acme/api", createdAt: Date.now(), lastEventAt: null },
        ],
        relayToken: "drt_test",
      },
      workspaceDir,
    );
  });

  afterEach(() => {
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
    state.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("no review, mention, CI, conflict, base-sync, auto-merge, GitLab, or relay acquirers", async () => {
    const config = parse(AUTOMATIONS_ONLY);
    // An open agent PR the review poller would otherwise watch.
    state.workerState.recordAgentPr({
      repo: "acme/api",
      prNumber: 7,
      branch: "feature/abc-1",
      taskKey: "ABC-1",
    });
    let relayCalls = 0;
    const acquirers = await buildFleetEventAcquirers({
      config,
      workspaceDir,
      state,
      repoManager: {} as RepoManagerLike,
      searchTasks: async () => ({ tasks: [] }),
      query: "project = ABC",
      intervalSeconds: 60,
      relayFetchImpl: (async () => {
        relayCalls += 1;
        return new Response("{}", { status: 500 });
      }) as unknown as typeof fetch,
    });
    expect(acquirers).toEqual([]);
    // Not even the relay worker identity is registered.
    expect(relayCalls).toBe(0);
  });

  test("no stacked-PR maintenance", async () => {
    const acquirers = await buildStackedPrAcquirer({
      config: parse(AUTOMATIONS_ONLY),
      workspaceDir,
      store: {} as never,
      runStore: { listRuns: () => [] },
      repoManager: {} as RepoManager,
    });
    expect(acquirers).toEqual([]);
  });
});

describe("live reload", () => {
  test("[workspace].mode is startup-only", () => {
    const context = { multiTeam: false, sourceCount: 0, workspaceDir: tmpdir() };
    expect(() =>
      validateReloadedWorkspaceConfig(parse(FULL_WORKSPACE), parse(AUTOMATIONS_ONLY), context),
    ).toThrow("[workspace].mode is startup-only");
    expect(() =>
      validateReloadedWorkspaceConfig(parse(AUTOMATIONS_ONLY), parse(FULL_WORKSPACE), context),
    ).toThrow("[workspace].mode is startup-only");
  });

  test("a task_query edit does not need a tracker source", () => {
    const current = parse(AUTOMATIONS_ONLY);
    const next = parse(AUTOMATIONS_ONLY.replace("project = ABC", "project = XYZ"));
    expect(() =>
      validateReloadedWorkspaceConfig(next, current, {
        multiTeam: false,
        sourceCount: 0,
        workspaceDir: tmpdir(),
      }),
    ).not.toThrow();
  });
});

describe("worker doctor checks", () => {
  test("relay reads as off", () => {
    expect(relayReadinessCheck(tmpdir(), parse(AUTOMATIONS_ONLY))).toEqual({
      id: "relay",
      label: "Relay",
      status: "ok",
      detail: "off (automations-only mode)",
    });
  });

  test("work sources count only automations", () => {
    const config = parse(AUTOMATIONS_ONLY);
    expect(workSourcesCheck(config, tmpdir())).toEqual({
      id: "work-sources",
      label: "Work sources",
      status: "ok",
      detail: "1 automation, 2 repos (automations-only mode)",
    });
    expect(workSourcesCheck({ ...config, automations: [] }, tmpdir()).status).toBe("warn");
  });
});
