import type { RunRecord, RunStageRecord } from "@/lib/api";
import { stepDetail, stepLabel } from "@/lib/task-activity";
import { formatSpan } from "@/lib/utils";

/** Pipeline steps that end by recording a stage row of their own. */
const STEP_STAGES: Partial<Record<string, RunStageRecord["stage"]>> = {
  feasibility: "feasibility",
  "plan-approval": "plan_approval",
  implement: "implementation",
  verify: "verify",
  "auto-review": "auto_review",
};

/** What an in-progress run is doing now, as the timeline's last entry. */
export interface LiveStep {
  /** Same wording as Overview's Active work row, without the clock. */
  label: string;
  /** Whether a step is executing (false: between steps). */
  active: boolean;
  /** Time since the step started, while it is executing. */
  elapsed?: string;
}

/**
 * Whether the stage this step records is already on the timeline: a matching
 * stage row written after the step started (or the latest row when the start
 * is unknown), so the step's work is done and only the pointer lags.
 */
function stepRecorded(step: string, startedAt: number | undefined, stages: RunStageRecord[]) {
  const stage = STEP_STAGES[step];
  if (!stage) return false;
  if (startedAt === undefined) return stages.at(-1)?.stage === stage;
  return stages.some((row) => row.stage === stage && row.createdAt >= startedAt);
}

/**
 * Live step of an in-progress run, or undefined when there is none to show:
 * a finished run, an older record without a step, or a step whose stage row
 * already exists. `stages` are the timeline's visible rows.
 */
export function liveStep(
  run: RunRecord,
  stages: RunStageRecord[],
  now = Date.now(),
): LiveStep | undefined {
  if (run.status !== "in_progress" || !run.step) return undefined;
  if (!run.stepActive) return { label: stepDetail(run, now), active: false };
  if (stepRecorded(run.step, run.stepStartedAt, stages)) return undefined;
  const elapsed =
    run.stepStartedAt === undefined ? undefined : formatSpan(Math.max(0, now - run.stepStartedAt));
  return { label: stepLabel(run.step), active: true, elapsed };
}
