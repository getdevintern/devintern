/**
 * Per-team tracker clients for startup orphan recovery in multi-team
 * workspaces (see `recoverOrphanedWorkspaceRuns`).
 */

import type { RunRecord } from "../state/run-recorder";
import { projectKeyFromEnv } from "../worker/orphan-recovery";
import type { OrphanRunTracker } from "../worker/orphan-recovery";
import { findTeam } from "./config";
import type { WorkspaceConfig } from "./config";
import { requireTeamTrackerEnv } from "./env";

/**
 * Map each orphaned task run of a multi-team workspace to the tracker of the
 * team that acquired it (`runs.team`), building one client per team that has
 * orphans the same way the fleet pollers do. Runs that cannot be mapped (no
 * team, a team removed from config, a changed tracker, or a team whose client
 * fails to initialize) resolve to `undefined` and are reaped without ticket
 * feedback; each gets a warning naming the run or team.
 */
export async function buildTeamOrphanTrackers(
  config: WorkspaceConfig,
  workspaceDir: string,
  orphans: RunRecord[],
  statusName: (
    trackerType: string,
    projectKey: string,
    field: "inProgressStatus" | "todoStatus",
  ) => string | undefined,
): Promise<(run: RunRecord) => OrphanRunTracker | undefined> {
  const bindings = new Map<string, OrphanRunTracker>();
  const mapped = new Set<number>();
  const teamsWithOrphans = new Set<string>();
  for (const run of orphans) {
    if (!run.taskKey) continue;
    const label = `run #${run.id} (${run.taskKey})`;
    if (!run.team) {
      console.warn(
        `⚠️  [fleet] orphaned ${label} has no recorded team; reaping it without ticket feedback`,
      );
      continue;
    }
    const team = findTeam(config, run.team);
    if (!team) {
      console.warn(
        `⚠️  [fleet] orphaned ${label} belongs to team "${run.team}", which is no longer ` +
          "configured; reaping it without ticket feedback",
      );
      continue;
    }
    if (run.tracker && run.tracker !== team.tracker) {
      console.warn(
        `⚠️  [fleet] orphaned ${label} was acquired from ${run.tracker}, but team ` +
          `"${team.name}" now uses ${team.tracker}; reaping it without ticket feedback`,
      );
      continue;
    }
    mapped.add(run.id);
    teamsWithOrphans.add(team.name);
  }
  if (teamsWithOrphans.size === 0) {
    return () => undefined;
  }

  const { createTrackerClient, trackerRequiredEnv } = await import("../trackers/manager");
  for (const name of teamsWithOrphans) {
    const team = findTeam(config, name);
    if (!team) continue;
    try {
      const env = requireTeamTrackerEnv(team, workspaceDir, trackerRequiredEnv(team.tracker));
      const client = createTrackerClient(team.tracker, env);
      bindings.set(team.name, {
        tracker: client,
        trackerType: team.tracker,
        projectKeyFor: (taskKey) => projectKeyFromEnv(taskKey, team.tracker, env),
        getInProgressStatus: (projectKey) =>
          statusName(team.tracker, projectKey, "inProgressStatus"),
        getTodoStatus: (projectKey) => statusName(team.tracker, projectKey, "todoStatus"),
      });
    } catch (error) {
      console.warn(
        `⚠️  [fleet] could not initialize the ${team.tracker} tracker for team "${team.name}" ` +
          `to recover its orphaned tickets; reaping them without ticket feedback: ${
            (error as Error).message
          }`,
      );
    }
  }
  return (run) => (mapped.has(run.id) && run.team ? bindings.get(run.team) : undefined);
}
