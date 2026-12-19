/**
 * Validate a proposed `workspace.toml` the way a live reload would, without
 * writing anything.
 *
 * A reload runs `loadWorkspaceConfig` (read + {@link parseWorkspaceConfig})
 * and then the worker's reload validator. Here the text is parsed in memory
 * with the same parser (relative paths only matter at run time, so no copy on
 * disk is needed) and checked with the reload validator's own rules
 * ({@link workspaceReloadProblems}). Changes to startup-only settings are
 * reported as needing a restart rather than as errors: the edit is valid, the
 * running worker keeps its previous config and restarts itself when idle
 * (unless `[worker] restart_on_config_change = false`).
 */

import { createChangeDetector } from "../acquirers/change-detector";
import { parseWorkspaceConfig, WorkspaceConfigError } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { parseEnvFile } from "../workspace/env";
import { workerWorkspaceView } from "../workspace/manual-only";
import { workspaceEnvPath } from "../workspace/paths";
import { workspaceReloadProblems } from "../workspace/worker-reload";

/** Counts of what a valid config declares. */
export interface WorkspaceConfigCounts {
  repos: number;
  teams: number;
  routingRules: number;
  automations: number;
  estimations: number;
  errorMonitors: number;
}

export type WorkspaceValidation =
  | {
      ok: true;
      counts: WorkspaceConfigCounts;
      /** Startup-only settings this change touches; the running worker restarts itself when idle (unless `[worker] restart_on_config_change = false`). */
      restartRequired: string[];
      config: WorkspaceConfig;
    }
  | { ok: false; errors: string[] };

function countsOf(config: WorkspaceConfig): WorkspaceConfigCounts {
  return {
    repos: config.repos.length,
    teams: config.teams.length,
    routingRules: config.routing.length,
    automations: config.automations.length,
    estimations: config.estimations.length,
    errorMonitors: config.errorMonitors.length,
  };
}

function parseOrErrors(
  text: string,
): { ok: true; config: WorkspaceConfig } | { ok: false; errors: string[] } {
  try {
    return { ok: true, config: parseWorkspaceConfig(text, "workspace.toml") };
  } catch (error) {
    if (error instanceof WorkspaceConfigError && error.problems.length > 0) {
      return { ok: false, errors: error.problems };
    }
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

/**
 * Tracker sources the running worker polls, as far as it can be told from
 * outside: the reload validator refuses a live `task_query` when there are
 * none. A worker that started with a `task_query` has one (startup fails
 * without it); otherwise the default tracker's change detector is built
 * against the workspace `.env`, as the worker does at startup.
 */
function runningSourceCount(running: WorkspaceConfig, workspaceDir: string): number {
  if (running.teams.length > 0) return running.teams.length;
  if (running.defaults.taskQuery) return 1;
  const env = { ...process.env, ...parseEnvFile(workspaceEnvPath(workspaceDir)) };
  const searchTasks = async () => ({ tasks: [] });
  return createChangeDetector(running.defaults.tracker, searchTasks, { env }) ? 1 : 0;
}

/**
 * Validate `text` as a replacement for the current `workspace.toml`.
 *
 * @param text - Proposed file text (secrets already restored)
 * @param workspaceDir - Workspace home (resolves repo env for the sandbox check)
 * @param currentText - Current file text, to report startup-only changes; omit when unreadable
 */
export function validateWorkspaceText(
  text: string,
  workspaceDir: string,
  currentText?: string,
): WorkspaceValidation {
  const parsed = parseOrErrors(text);
  if (!parsed.ok) return parsed;
  const current = currentText === undefined ? null : parseOrErrors(currentText);
  const next = workerWorkspaceView(parsed.config);
  // Without a readable current file there is nothing to compare against.
  const running = current?.ok ? workerWorkspaceView(current.config) : next;
  const { errors, restartRequired } = workspaceReloadProblems(next, running, {
    multiTeam: running.teams.length > 0,
    sourceCount: runningSourceCount(running, workspaceDir),
    workspaceDir,
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, counts: countsOf(parsed.config), restartRequired, config: parsed.config };
}
