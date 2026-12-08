/**
 * The tracker sources the worker polls and the ready-tasks query dry run,
 * shared by the `worker doctor` checks and callers that only need the count.
 */

import { dirname } from "path";

import { createTrackerClient } from "../trackers/manager";
import { loadWorkspaceConfig } from "../workspace/config";
import type { TeamConfig, WorkspaceConfig } from "../workspace/config";
import { parseEnvFile, teamTrackerEnv } from "../workspace/env";
import { workspaceEnvPath } from "../workspace/paths";
import { isAutomationsOnly } from "../workspace/worker-mode";

type Env = Record<string, string | undefined>;

export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;

/** Reject after `ms` so one hung API call cannot stall the whole report. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Default dry run: build an isolated tracker client and run the query once. */
export async function defaultDryRunQuery(
  tracker: string,
  env: Env,
  query: string,
): Promise<number> {
  const client = createTrackerClient(tracker, env);
  const result = await client.searchTasks(query);
  return result.tasks.length;
}

/** One tracker source the worker polls: a `[[teams]]` entry or `[defaults]`. */
export interface PolledSource {
  tracker: string;
  team?: TeamConfig;
  query: string;
  env: Env;
  /** Display label, e.g. `jira (team "platform")`. */
  name: string;
  /** Where credentials should be added for this source. */
  credentialHint: string;
  /** Where this source's credentials live, for a rejected-credential hint. */
  credentialLocation: string;
}

/** Sources the daemon would poll, with credentials layered like the daemon does. */
export function polledSources(
  config: WorkspaceConfig,
  workspaceDir: string,
  processEnv: Env,
): PolledSource[] {
  if (isAutomationsOnly(config)) return [];
  if (config.teams.length > 0) {
    return config.teams.map((team) => {
      const location = team.envFile
        ? `the workspace .env, ${team.envFile}, or [teams.env] for "${team.name}"`
        : `the workspace .env, a team env_file, or [teams.env] for "${team.name}"`;
      return {
        tracker: team.tracker,
        team,
        query: team.taskQuery ?? "",
        env: teamTrackerEnv(team, workspaceDir),
        name: `${team.tracker} (team "${team.name}")`,
        credentialHint: `Add the missing variables to ${location}`,
        credentialLocation: location,
      };
    });
  }
  if (!config.defaults.taskQuery || !config.defaults.tracker) return [];
  return [
    {
      tracker: config.defaults.tracker,
      query: config.defaults.taskQuery,
      // Single-defaults mode builds its client from `process.env` after the
      // workspace `.env` is applied on top.
      env: {
        ...processEnv,
        ...parseEnvFile(workspaceEnvPath(workspaceDir)),
        DEVINTERN_WORKSPACE_DIR: workspaceDir,
        DEVINTERN_WORKSPACE_TEAM: undefined,
      },
      name: `${config.defaults.tracker} ([defaults])`,
      credentialHint: `Add the missing variables to ${workspaceEnvPath(workspaceDir)}`,
      credentialLocation: workspaceEnvPath(workspaceDir),
    },
  ];
}

/**
 * The `query` check's dry run on its own, for callers that need only the
 * number of waiting tasks.
 *
 * @returns Matches across the polled sources, or undefined when no query could be run
 */
export async function countReadyTasks(
  configPath: string,
  deps: {
    dryRunQuery?: (tracker: string, env: Env, query: string) => Promise<number>;
    processEnv?: Env;
    probeTimeoutMs?: number;
  } = {},
): Promise<number | undefined> {
  let sources: PolledSource[];
  try {
    const config = loadWorkspaceConfig(configPath);
    sources = polledSources(config, dirname(configPath), deps.processEnv ?? process.env);
  } catch {
    return undefined;
  }
  const dryRunQuery = deps.dryRunQuery ?? defaultDryRunQuery;
  const results = await Promise.allSettled(
    sources.map((source) =>
      withTimeout(
        dryRunQuery(source.tracker, source.env, source.query),
        deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        "query",
      ),
    ),
  );
  const counts = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  return counts.length > 0 ? counts.reduce((sum, count) => sum + count, 0) : undefined;
}
