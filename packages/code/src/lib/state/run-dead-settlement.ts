/**
 * Conditional settlement of one in-progress run whose owning job process died.
 *
 * Extracted from `RunStore` so its matching and update logic stays readable;
 * the store delegates to it and owns the notification/read after commit.
 */

import { redactText } from "@devintern/utils";
import type { Database } from "bun:sqlite";

import type { RunFailure } from "./run-outcome";
import type { DeadRunSelector } from "./run-types";

export interface SettleInProgressRunInput {
  selector: DeadRunSelector;
  reason: string;
  failure?: RunFailure;
  now?: number;
  /** Evaluate the finish notification rules after settlement (default true). */
  notify?: boolean;
}

/**
 * The run created by one job spawn, matched conservatively so a newer run or
 * another worker's run is never selected: exact id, the worker's queue claim,
 * or the task/PR key with a start time inside the spawn window. Terminal
 * matches are returned too, so the caller can see the child already recorded
 * an outcome and leave it alone.
 */
export function findRunForSpawn(
  db: Database,
  selector: DeadRunSelector,
): { id: number; status: string } | null {
  const select = (where: string, params: Array<string | number>) =>
    db
      .query(
        `SELECT id, status FROM runs WHERE ${where}
         ORDER BY started_at ASC, id ASC LIMIT 1`,
      )
      .get(...params) as { id: number; status: string } | null;
  if (selector.runId !== undefined) {
    return db.query("SELECT id, status FROM runs WHERE id = ?").get(selector.runId) as {
      id: number;
      status: string;
    } | null;
  }
  if (selector.queueClaim) {
    const clauses = ["queue_claim = ?"];
    const params: Array<string | number> = [selector.queueClaim];
    if (selector.spawnedAt !== undefined) {
      clauses.push("started_at >= ?");
      params.push(selector.spawnedAt);
    }
    if (selector.closedAt !== undefined) {
      clauses.push("started_at <= ?");
      params.push(selector.closedAt);
    }
    return select(clauses.join(" AND "), params);
  }
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (selector.automationId) {
    clauses.push("automation_id = ?");
    params.push(selector.automationId);
    if (selector.repo !== undefined && selector.prNumber === undefined) {
      clauses.push("repo = ?");
      params.push(selector.repo);
    }
  }
  if (selector.taskKey) {
    clauses.push("task_key = ?");
    params.push(selector.taskKey);
  }
  if (selector.repo !== undefined && selector.prNumber !== undefined) {
    clauses.push("repo = ? AND pr_number = ?");
    params.push(selector.repo, selector.prNumber);
  } else if (selector.prUrl) {
    clauses.push("pr_url = ?");
    params.push(selector.prUrl);
  }
  if (clauses.length === 0) return null;
  if (selector.spawnedAt !== undefined) {
    clauses.push("started_at >= ?");
    params.push(selector.spawnedAt);
  }
  if (selector.closedAt !== undefined) {
    clauses.push("started_at <= ?");
    params.push(selector.closedAt);
  }
  return select(clauses.join(" AND "), params);
}

function replaceOutcomeStageOnDb(
  db: Database,
  runId: number,
  status: string,
  reason: string,
  now: number,
): void {
  db.run(`DELETE FROM run_stages WHERE run_id = ? AND stage = 'outcome'`, [runId]);
  db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
     VALUES (?, 'outcome', ?, ?, NULL, ?)`,
    [runId, status, reason, now],
  );
}

/**
 * Conditionally fail one still-`in_progress` run matched by `selector`.
 *
 * @returns The settled run id, or `null` when the matched run was already
 *   terminal or absent.
 */
export function settleInProgressRunOnDb(
  db: Database,
  input: SettleInProgressRunInput,
): number | null {
  const now = input.now ?? Date.now();
  const failure = input.failure ?? { outcomeClass: "agent" };
  return db
    .transaction((): number | null => {
      const target = findRunForSpawn(db, input.selector);
      if (!target || target.status !== "in_progress") return null;
      const result = db.run(
        `UPDATE runs SET status = 'failed', outcome_reason = ?, finished_at = ?,
           step_active = 0, outcome_class = ?, failure_stage = ?, failure_cause = ?
         WHERE id = ? AND status = 'in_progress'`,
        [
          input.reason,
          now,
          failure.outcomeClass,
          failure.stage ?? null,
          failure.cause ? redactText(failure.cause).slice(0, 1_000) : null,
          target.id,
        ],
      );
      if (result.changes !== 1) return null;
      replaceOutcomeStageOnDb(db, target.id, "failed", input.reason, now);
      return target.id;
    })
    .immediate();
}
