/**
 * PR-activity part of the demo seed (see `seed.ts`): the auto-merge gate held
 * the open automation PR, so the Pull requests page shows that escalation as
 * the PR's last activity, linked to the run.
 */

import type { Database } from "bun:sqlite";

import type { RunStore } from "../../../code/src/lib/state/run-recorder";

const HELD_PR = { repo: "acme/api", number: 4423 };
const REASON = "src/billing/charges.ts matches deny pattern src/billing/**";

/** Record an escalated auto-merge run on the held PR, with its outcome stage. */
export function seedAutoMergeHold(input: { db: Database; store: RunStore; startedAt: number }) {
  const prUrl = `https://github.com/${HELD_PR.repo}/pull/${HELD_PR.number}`;
  const id = input.store.createRun({
    origin: "auto_merge",
    repo: HELD_PR.repo,
    prNumber: HELD_PR.number,
    prUrl,
    harness: "claude-code",
  });
  const finishedAt = input.startedAt + 60_000;
  input.db.run(
    `UPDATE runs SET started_at = ?, finished_at = ?, status = 'escalated', outcome_reason = ?,
       step_active = 0
     WHERE id = ?`,
    [input.startedAt, finishedAt, REASON, id],
  );
  input.db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
     VALUES (?, 'outcome', 'escalated', ?, NULL, ?)`,
    [id, REASON, finishedAt],
  );
}
