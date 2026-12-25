/**
 * Which `[[model_routing.rules]]` entry chose a run's implementation model:
 * the `model_*` columns of `runs`, empty on runs no rule applied to.
 */

import type { Database } from "bun:sqlite";
import { z } from "zod";

import type { RunModelRouting } from "../agent/model-routing";

const columnsSchema = z.object({
  model_rule: z.string(),
  model_choice: z.string(),
  model_harness: z.string(),
  /** JSON weights of a split; NULL for a fixed model. */
  model_split: z.string().nullable(),
});

const weightsSchema = z.record(z.string(), z.number());

/** Runs of the same task in the same tracker, team, and repo as run `?1`. */
const SAME_TASK = `FROM runs r JOIN runs c ON c.id = ?1
  WHERE r.id <> c.id AND r.task_key = c.task_key AND r.origin = c.origin
    AND r.tracker IS c.tracker AND r.team IS c.team AND r.repo IS c.repo`;

/** The decision stored on a `runs` row, as a {@link RunRecord} field. */
export function modelRoutingFromRow(row: unknown): { modelRouting?: RunModelRouting } {
  const parsed = columnsSchema.safeParse(row);
  if (!parsed.success) return {};
  const { model_rule, model_choice, model_harness, model_split } = parsed.data;
  const decision = { rule: model_rule, model: model_choice, harness: model_harness };
  if (model_split === null) return { modelRouting: { ...decision, split: false } };
  try {
    const weights = weightsSchema.parse(JSON.parse(model_split));
    return { modelRouting: { ...decision, split: true, weights } };
  } catch {
    return { modelRouting: { ...decision, split: true } };
  }
}

/** Reads and writes the decisions over an open run-history connection. */
export class RunModelRoutingTable {
  constructor(private readonly db: Database) {}

  /** @returns Whether the run exists and now carries the decision */
  set(runId: number, decision: RunModelRouting): boolean {
    const result = this.db.run(
      `UPDATE runs SET model_rule = ?, model_choice = ?, model_harness = ?, model_split = ?
       WHERE id = ?`,
      [
        decision.rule,
        decision.model,
        decision.harness,
        decision.split ? JSON.stringify(decision.weights ?? {}) : null,
        runId,
      ],
    );
    return result.changes === 1;
  }

  /**
   * The latest decision made for a run's task before it.
   *
   * @param notBefore - Ignore runs started before this (epoch ms): they belong
   *   to an earlier ad-hoc task that had the same key
   */
  previous(runId: number, notBefore = 0): RunModelRouting | undefined {
    const row = this.db
      .query(
        `SELECT r.model_rule, r.model_choice, r.model_harness, r.model_split ${SAME_TASK}
           AND r.model_rule IS NOT NULL AND r.started_at >= ?2
         ORDER BY r.id DESC LIMIT 1`,
      )
      .get(runId, notBefore);
    return modelRoutingFromRow(row).modelRouting;
  }

  /** Detail of the task's latest feasibility check on `branch` that a deferred run passed. */
  deferredFeasibility(runId: number, branch: string): string | undefined {
    const row = z.object({ detail: z.string() }).safeParse(
      this.db
        .query(
          `SELECT s.detail FROM run_stages s WHERE s.stage = 'feasibility'
             AND s.status = 'succeeded' AND s.run_id IN
               (SELECT r.id ${SAME_TASK} AND r.status = 'deferred' AND r.branch = ?2)
           ORDER BY s.id DESC LIMIT 1`,
        )
        .get(runId, branch),
    );
    return row.success ? row.data.detail : undefined;
  }
}
