/**
 * The plan a ticket is waiting on, or was approved with, as JSON in the worker
 * state. It is what decides whether a run may implement the ticket, so a write
 * that fails throws instead of being logged.
 */

import { z } from "zod";

import { TASK_SIZES } from "../../agent/task-prediction";
import { WorkerState } from "../../state/worker-state";
import { actionedSourceKeyFromEnv } from "../actioned-state";

const planRecordSchema = z.object({
  /** The plan as posted, without the heading and the reply line. */
  plan: z.string().min(1),
  /** `hashDescription` of the description the plan was made for. */
  descriptionHash: z.string().min(1),
  postedAt: z.number(),
  /**
   * Set when the feasibility check passed for this description, with what it
   * predicted (model routing and the `large` setting read it).
   */
  feasibility: z
    .object({
      size: z.enum(TASK_SIZES).optional(),
      sizeConfidence: z.enum(["low", "high"]).optional(),
      sizeReason: z.string().optional(),
      traits: z.array(z.string()).optional(),
    })
    .optional(),
  approval: z
    .object({ by: z.string(), at: z.number(), instructions: z.string().optional() })
    .optional(),
});

export type PlanRecord = z.infer<typeof planRecordSchema>;
export type PlanApproval = NonNullable<PlanRecord["approval"]>;

/** Task keys repeat across teams and trackers, so the source is part of the key. */
function planKey(taskKey: string): string {
  return `plan-approval:${actionedSourceKeyFromEnv()}:${taskKey}`;
}

function withState<T>(read: (state: WorkerState) => T): T {
  const state = new WorkerState();
  try {
    return read(state);
  } finally {
    state.close();
  }
}

/** Parse a stored record; null when it is not one. */
export function parsePlanRecord(raw: string): PlanRecord | null {
  try {
    return planRecordSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * The ticket's plan record. An unreadable one counts as none, which leads to a
 * new plan and never to an implementation.
 *
 * @throws When the state database cannot be read
 */
export function loadPlanRecord(taskKey: string): PlanRecord | null {
  const raw = withState((state) => state.getMeta(planKey(taskKey)));
  if (raw === null) return null;
  const record = parsePlanRecord(raw);
  if (!record) console.warn(`⚠️  The stored plan of ${taskKey} is unreadable; ignoring it`);
  return record;
}

/** @throws When the state database cannot be written */
export function savePlanRecord(taskKey: string, record: PlanRecord): void {
  withState((state) => state.setMeta(planKey(taskKey), JSON.stringify(record)));
}

/** Forget the plan once its implementation settled, so a later edit gets a new one. */
export function clearPlanRecord(taskKey: string): void {
  try {
    withState((state) => state.deleteMeta(planKey(taskKey)));
  } catch (error) {
    console.warn(`⚠️  Could not remove the plan of ${taskKey}: ${(error as Error).message}`);
  }
}
