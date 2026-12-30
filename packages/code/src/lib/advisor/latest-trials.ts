/** The latest trial of each suggested pack, so its opportunity can link to the result. */

import { existsSync } from "fs";

import { notTrialSql } from "../state/run-trial";
import type { RunStatus } from "../state/run-types";
import { withReadDb } from "./read-db";
import type { AdvisorOpportunity } from "./types";

/** Add `latestTrial` to the opportunities whose pack was tried in their repository. */
export function withLatestTrials(
  opportunities: AdvisorOpportunity[],
  dbPath: string,
): AdvisorOpportunity[] {
  if (opportunities.length === 0 || !existsSync(dbPath)) return opportunities;
  try {
    return withReadDb(dbPath, (db) => {
      const latest = db.query<
        { id: number; status: RunStatus; started_at: number },
        [string, string]
      >(
        `SELECT id, status, started_at FROM runs
         WHERE automation_id = ? AND repo = ? AND NOT (${notTrialSql(db)})
         ORDER BY id DESC LIMIT 1`,
      );
      return opportunities.map((opportunity) => {
        const { action, repo } = opportunity;
        const run = action.kind === "add_pack" ? latest.get(action.packId, repo) : null;
        return run
          ? {
              ...opportunity,
              latestTrial: { runId: run.id, status: run.status, startedAt: run.started_at },
            }
          : opportunity;
      });
    });
  } catch {
    // Without run history, such as before the first run, there is nothing to link.
    return opportunities;
  }
}
