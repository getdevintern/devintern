/**
 * Validate a proposed `workspace.toml` the way a live reload would, without
 * writing anything.
 *
 * A reload runs `loadWorkspaceConfig` (read + {@link parseWorkspaceConfig})
 * and then the worker's reload validator. Here the text is parsed in memory
 * with the same parser (relative paths only matter at run time, so no copy on
 * disk is needed), the same fleet automation check is applied, and changes to
 * startup-only settings are reported as needing a restart rather than as
 * errors: the edit is valid, the running worker just will not pick it up live.
 */

import { parseWorkspaceConfig, WorkspaceConfigError } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { workerWorkspaceView } from "../workspace/manual-only";
import { resolveFleetAutomations, STARTUP_ONLY_SETTINGS } from "../workspace/worker-reload";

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
      /** Startup-only settings this change touches; the worker must restart to apply them. */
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
 * Validate `text` as a replacement for the current `workspace.toml`.
 *
 * @param text - Proposed file text (secrets already restored)
 * @param currentText - Current file text, to report startup-only changes; omit when unreadable
 */
export function validateWorkspaceText(text: string, currentText?: string): WorkspaceValidation {
  const parsed = parseOrErrors(text);
  if (!parsed.ok) return parsed;
  const fleet = resolveFleetAutomations(workerWorkspaceView(parsed.config));
  if (fleet.problems.length > 0) return { ok: false, errors: fleet.problems };

  const restartRequired: string[] = [];
  const current = currentText === undefined ? null : parseOrErrors(currentText);
  if (current?.ok) {
    const next = workerWorkspaceView(parsed.config);
    const before = workerWorkspaceView(current.config);
    for (const setting of STARTUP_ONLY_SETTINGS) {
      if (JSON.stringify(setting.snapshot(next)) !== JSON.stringify(setting.snapshot(before))) {
        restartRequired.push(setting.message);
      }
    }
  }
  return { ok: true, counts: countsOf(parsed.config), restartRequired, config: parsed.config };
}
