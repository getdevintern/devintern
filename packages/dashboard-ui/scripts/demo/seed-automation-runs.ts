/**
 * Automation part of the demo seed (see `seed.ts`): older runs that failed,
 * needed a person, or belong to an automation since removed from the config,
 * so the rows under "By automation" on the Stats page differ.
 */

import type { Database } from "bun:sqlite";

import type { RunStore } from "../../../code/src/lib/state/run-recorder";

const MIN = 60_000;

const OLDER_RUNS = [
  {
    start: 11_600,
    dur: 41,
    automation: "security-audit",
    repo: "acme/api",
    status: "escalated",
    reason: "Needs a decision: the fixed release of the JWT library drops Node 20 support",
  },
  {
    start: 14_180,
    dur: 26,
    automation: "dependency-updates",
    repo: "acme/web",
    status: "failed",
    reason: "Verification failed: 3 snapshot tests broke after the chart library update",
  },
  {
    start: 16_300,
    dur: 52,
    automation: "flaky-test-finder",
    repo: "acme/api",
    status: "succeeded",
    reason: "Ran the suite 20 times and reported 2 flaky tests",
  },
] as const;

/** Record the runs, each with its outcome stage. */
export function seedOlderAutomationRuns(input: {
  db: Database;
  store: RunStore;
  ago: (minutes: number) => number;
}) {
  for (const run of OLDER_RUNS) {
    const id = input.store.createRun({
      origin: "scheduled",
      automationId: run.automation,
      repo: run.repo,
      harness: "claude-code",
    });
    const startedAt = input.ago(run.start);
    const finishedAt = startedAt + run.dur * MIN;
    input.db.run(
      `UPDATE runs SET started_at = ?, finished_at = ?, status = ?, outcome_reason = ?,
         step_active = 0
       WHERE id = ?`,
      [startedAt, finishedAt, run.status, run.reason, id],
    );
    input.db.run(
      `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
       VALUES (?, 'outcome', ?, ?, NULL, ?)`,
      [id, run.status, run.reason, finishedAt],
    );
  }
}
