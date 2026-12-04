/** Bring stored plan status up to date before it is read. */

import { existsSync } from "fs";

import { InjectedTaskStore } from "../state/injected-tasks";
import { workspaceDbPath } from "../workspace/paths";

/**
 * Mark active plans whose tasks have all settled `completed`. The worker does
 * this every tick; readers call it too, so a plan read while no worker runs
 * is not stale. Never throws: a read must not fail on a locked database.
 */
export function settleFinishedPlans(workspaceDir: string): void {
  const path = workspaceDbPath(workspaceDir);
  if (!existsSync(path)) return;
  let store: InjectedTaskStore | undefined;
  try {
    store = new InjectedTaskStore(path);
    store.completeSettledPlans();
  } catch {
    // Reads fall back to the stored status.
  } finally {
    store?.close();
  }
}
