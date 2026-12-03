/**
 * Tracker sources the workspace worker polls: one per `[[teams]]` entry, or
 * the `[defaults]` tracker. Each source drives a polling acquirer and the
 * relay's task envelopes.
 */

import { findTeam } from "./config";
import type { WorkspaceConfig } from "./config";
import { requireTeamTrackerEnv } from "./env";
import type { FleetSourceRuntime } from "./fleet-event-acquirers";
import { isAutomationsOnly } from "./worker-mode";

/**
 * Build the tracker sources. Tracker identities and credentials are
 * startup-only; queries and fixed team repo mappings stay live through
 * lookups against the shared (reload-mutated) config.
 *
 * An automations-only worker gets none, whatever `task_query` / `[[teams]]`
 * say, so it needs no tracker credentials.
 */
export async function buildTrackerSources(options: {
  config: WorkspaceConfig;
  workspaceDir: string;
  initialQuery: string | undefined;
  pollIntervalMs: () => number;
}): Promise<FleetSourceRuntime[]> {
  const { config, workspaceDir, initialQuery, pollIntervalMs } = options;
  if (isAutomationsOnly(config)) return [];
  const { TaskTrackerManager, createTrackerClient, trackerRequiredEnv } =
    await import("../trackers/manager");
  const { createChangeDetector } = await import("../acquirers/change-detector");
  const sources: FleetSourceRuntime[] = [];

  if (config.teams.length > 0) {
    for (const team of config.teams) {
      const env = requireTeamTrackerEnv(team, workspaceDir, trackerRequiredEnv(team.tracker));
      const client = createTrackerClient(team.tracker, env);
      const searchTasks = (query: string) => client.searchTasks(query);
      const detector = createChangeDetector(team.tracker, searchTasks, {
        env,
        source: `${team.tracker}:${team.name}`,
        pollIntervalMs,
      });
      if (!detector) {
        throw new Error(
          `Could not initialize the ${team.tracker} detector for team "${team.name}".`,
        );
      }
      sources.push({
        tracker: team.tracker,
        team,
        query: () => findTeam(config, team.name)?.taskQuery,
        searchTasks,
        detector,
        client,
      });
    }
    return sources;
  }
  // Keep the legacy client lazy so workspaces without a task query do not
  // need tracker credentials until one is enabled.
  const trackerManager = new TaskTrackerManager();
  const searchTasks = (query: string) => trackerManager.getClient().searchTasks(query);
  const detector = createChangeDetector(config.defaults.tracker, searchTasks, { pollIntervalMs });
  if (initialQuery && !detector) {
    throw new Error(
      `Could not initialize the ${config.defaults.tracker} change detector. ` +
        "Check the tracker's required variables in the workspace .env.",
    );
  }
  if (detector) {
    sources.push({
      tracker: config.defaults.tracker,
      query: () => config.defaults.taskQuery,
      searchTasks,
      detector,
    });
  }
  return sources;
}
