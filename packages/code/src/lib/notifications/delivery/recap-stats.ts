/**
 * Default stats source for the weekly recap: the dashboard's `readStats` over
 * short-lived readonly connections to the workspace database (runs and the
 * agent-PR registry live there, next to the notifications).
 */

import { readStats } from "../../observability/dashboard-stats";
import type { DashboardStats } from "../../observability/dashboard-stats";
import { RunStore } from "../../state/run-recorder";
import { WorkerState } from "../../state/worker-state";

/** Reads stats for a window ending now, with activity in `timeZone`. */
export type RecapStatsReader = (windowMs: number, timeZone: string) => DashboardStats;

/**
 * A reader over `dbPath`. Opens and closes its connections on each call: the
 * recap reads once a week, so holding them open would only pin the file.
 *
 * @throws When the database or its tables cannot be read
 */
export function recapStatsReader(dbPath: string): RecapStatsReader {
  return (windowMs, timeZone) => {
    let runs: RunStore | undefined;
    let state: WorkerState | undefined;
    try {
      runs = new RunStore(dbPath, { readonly: true });
      state = new WorkerState(dbPath, { readonly: true });
      return readStats(runs, state, windowMs, timeZone);
    } finally {
      runs?.close();
      state?.close();
    }
  };
}
