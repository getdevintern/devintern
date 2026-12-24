/**
 * Move a tracker ticket to its in-progress status as implementation starts.
 */

import type { TaskTrackerClient } from "../trackers/client";
import { isDelegatedRun } from "./agent-session-report";

/**
 * Apply the project's configured in-progress status. Without one, an issue
 * delegated to DevIntern moves to the tracker's first "started" status.
 * Failures are logged and never fail the run.
 *
 * @returns Whether the ticket was moved
 */
export async function moveToInProgress(input: {
  tracker: TaskTrackerClient;
  taskKey: string;
  /** Configured in-progress status of the ticket's project. */
  configuredStatus: string | undefined;
  /** Defaults to whether the active run has a pending Linear agent session. */
  delegated?: () => boolean;
}): Promise<boolean> {
  const { tracker, taskKey } = input;
  const status = input.configuredStatus?.trim();
  if (!status && !(tracker.transitionToStarted && (input.delegated ?? isDelegatedRun)())) {
    return false;
  }

  const target = status ? `'${status}'` : "a started status";
  try {
    console.log(`\n🔄 Transitioning ${taskKey} to ${target}...`);
    let moved: string | null | undefined = status;
    if (status) await tracker.transitionStatus(taskKey, status);
    else moved = await tracker.transitionToStarted?.(taskKey);
    if (!moved) {
      console.log(`⏭️  ${taskKey} is already started or finished; leaving its status`);
      return false;
    }
    console.log(`✅ Task moved to '${moved}'`);
    return true;
  } catch (error) {
    console.warn(`⚠️  Failed to transition task to ${target}: ${(error as Error).message}`);
    console.log("   Continuing with task processing...");
    return false;
  }
}
