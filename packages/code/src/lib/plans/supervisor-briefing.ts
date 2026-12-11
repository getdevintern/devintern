/** Gathers what a supervisor turn is told (see `supervisor-prompt.ts`). */

import type { InjectedTaskStore } from "../state/injected-tasks";
import type { PlanInstruction, PlanQuestion, PlanTrigger } from "../state/plan-supervision";
import type { Plan, PlanTask } from "../state/plans";
import { workspaceDbPath } from "../workspace/paths";
import {
  readDelegatedTaskResult,
  readTaskImplementationReport,
  taskResultOptions,
} from "../workspace/task-result";
import { CONFORMANCE_GAPS_TRIGGER } from "./conformance";
import { readPlanView } from "./plan-view";
import { readLogExcerpt } from "./supervisor-facts";
import type { SupervisorBriefing, TaskBriefing } from "./supervisor-prompt";

/** Inputs of {@link gatherBriefing}. */
export interface BriefingInput {
  workspaceDir: string;
  plan: Plan;
  tasks: readonly PlanTask[];
  queue: InjectedTaskStore;
  triggers: readonly PlanTrigger[];
  /** Instructions a person gave the supervisor, for this turn to handle. */
  instructions?: readonly PlanInstruction[];
  questions: readonly PlanQuestion[];
  turn: { used: number; max: number };
}

function focusBriefing(
  input: BriefingInput,
  task: PlanTask,
  triggers: PlanTrigger[],
): TaskBriefing {
  const row = task.taskKey ? input.queue.getByTaskKey(task.taskKey) : null;
  const settled = row && row.status !== "pending" && row.status !== "running";
  const result = settled
    ? readDelegatedTaskResult(
        workspaceDbPath(input.workspaceDir),
        row,
        taskResultOptions(input.workspaceDir, task.repo),
      )
    : undefined;
  // Judging a review's gaps takes the whole report, not its short summary.
  const report =
    settled && triggers.some((trigger) => trigger.kind === CONFORMANCE_GAPS_TRIGGER)
      ? readTaskImplementationReport(workspaceDbPath(input.workspaceDir), row)
      : undefined;
  const summary = report ?? result?.summary;
  const logExcerpt = task.taskKey ? readLogExcerpt(input.workspaceDir, task.taskKey) : undefined;
  return {
    localId: task.localId,
    title: task.title,
    status: row?.status ?? "not_enqueued",
    dependsOn: task.dependsOn,
    triggers: triggers.map((t) => ({ kind: t.kind, detail: t.detail })),
    brief: task.brief,
    ...(result
      ? {
          result: {
            outcome: result.outcome,
            ...(result.prUrl ? { prUrl: result.prUrl } : {}),
            ...(result.error ? { error: result.error } : {}),
            ...(summary ? { summary } : {}),
            ...(result.verification.length > 0 ? { verification: result.verification } : {}),
          },
        }
      : {}),
    ...(logExcerpt ? { logExcerpt } : {}),
  };
}

/** Collect the plan, its tasks' live state, and the tasks the triggers name. */
export function gatherBriefing(input: BriefingInput): SupervisorBriefing {
  const view = readPlanView(input.workspaceDir, input.plan.id, 0);
  const byKey = new Map(input.tasks.map((task) => [task.taskKey, task]));
  const grouped = new Map<PlanTask, PlanTrigger[]>();
  const planTriggers: string[] = [];
  for (const trigger of input.triggers) {
    const task = trigger.taskKey ? byKey.get(trigger.taskKey) : undefined;
    if (!task) {
      planTriggers.push(trigger.detail);
      continue;
    }
    grouped.set(task, [...(grouped.get(task) ?? []), trigger]);
  }
  // A mismatch is filed on one task; deciding it takes the other side too.
  for (const localId of input.triggers.flatMap((trigger) => trigger.pair ?? [])) {
    const task = input.tasks.find((entry) => entry.localId === localId);
    if (task && !grouped.has(task)) grouped.set(task, []);
  }
  return {
    plan: {
      id: input.plan.id,
      title: input.plan.title,
      goal: input.plan.goal,
      contract: input.plan.contract,
    },
    tasks: (view?.tasks ?? []).map((task) => ({
      localId: task.localId,
      title: task.title,
      status: task.status,
      dependsOn: task.dependsOn,
      ...(task.result?.prUrl ? { prUrl: task.result.prUrl } : {}),
    })),
    focus: [...grouped].map(([task, triggers]) => focusBriefing(input, task, triggers)),
    planTriggers,
    instructions: (input.instructions ?? []).map((entry) => ({
      actor: entry.actor,
      message: entry.message,
    })),
    questions: [...input.questions],
    turn: input.turn,
  };
}
