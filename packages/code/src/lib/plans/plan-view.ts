/**
 * Read model of a plan: the plan, its tasks with live queue status, result and
 * dependency state, and recent events. Shared by the `get_plan`/`list_plans`
 * MCP tools and the dashboard's plan routes.
 */

import { existsSync } from "fs";

import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import { PlanStore } from "../state/plans";
import type { Plan, PlanEvent, PlanStatus, PlanTask } from "../state/plans";
import { workspaceDbPath } from "../workspace/paths";
import { readDelegatedTaskResult, taskResultOptions } from "../workspace/task-result";
import type { ReadTaskResultOptions } from "../workspace/task-result";

/** Where a plan task stands in the queue. */
export type PlanTaskStatus = InjectedTask["status"] | "not_enqueued" | "pruned";

/** A plan task with its live queue state. */
export interface PlanTaskView {
  localId: string;
  title: string;
  repo: string;
  dependsOn: string[];
  dependencyMode?: string;
  taskKey?: string;
  status: PlanTaskStatus;
  /** Why a pending task is not running yet. */
  waitingReason?: string;
  /** The queue's dependency verdict while the task waits. */
  dependencyState?: string;
  /** Short result, once the task settled. */
  result?: {
    outcome: string;
    prUrl?: string;
    prState?: string;
    runId?: number;
    error?: string;
  };
}

/** Task counts of a plan. */
export interface PlanProgress {
  total: number;
  /** Tasks that finished their work (`done`). */
  done: number;
  /** Tasks in any terminal state. */
  settled: number;
}

/** A plan with everything the views show. */
export interface PlanView {
  id: string;
  title: string;
  goal: string;
  contract: string;
  status: PlanStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  progress: PlanProgress;
  /** Advisory findings recorded when the plan was proposed. */
  warnings: string[];
  tasks: PlanTaskView[];
  events: PlanEvent[];
}

/** A plan in the list view. */
export interface PlanSummary {
  id: string;
  title: string;
  status: PlanStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  progress: PlanProgress;
}

const SETTLED: ReadonlySet<PlanTaskStatus> = new Set(["done", "failed", "cancelled", "pruned"]);

function progressOf(tasks: readonly Pick<PlanTaskView, "status">[]): PlanProgress {
  return {
    total: tasks.length,
    done: tasks.filter((task) => task.status === "done").length,
    settled: tasks.filter((task) => SETTLED.has(task.status)).length,
  };
}

function waitingReason(task: InjectedTask): string | undefined {
  if (task.status !== "pending") return undefined;
  if (task.dependencyState)
    return task.dependencyReason ?? `waiting on ${task.dependsOn.join(", ")}`;
  return task.dependsOn.length > 0
    ? `waiting on ${task.dependsOn.join(", ")}`
    : "queued for the worker";
}

function taskView(
  planTask: PlanTask,
  queued: InjectedTask | null,
  workspaceDir: string,
  optionsFor: (repo: string) => ReadTaskResultOptions,
): PlanTaskView {
  const base = {
    localId: planTask.localId,
    title: planTask.title,
    repo: planTask.repo,
    dependsOn: planTask.dependsOn,
    ...(planTask.dependencyMode ? { dependencyMode: planTask.dependencyMode } : {}),
    ...(planTask.taskKey ? { taskKey: planTask.taskKey } : {}),
  };
  if (!planTask.taskKey) return { ...base, status: "not_enqueued" };
  if (!queued) return { ...base, status: "pruned" };
  const reason = waitingReason(queued);
  const result = SETTLED.has(queued.status)
    ? readDelegatedTaskResult(workspaceDbPath(workspaceDir), queued, optionsFor(queued.repo))
    : undefined;
  return {
    ...base,
    status: queued.status,
    ...(reason ? { waitingReason: reason } : {}),
    ...(queued.status === "pending" && queued.dependencyState
      ? { dependencyState: queued.dependencyState }
      : {}),
    ...(result
      ? {
          result: {
            outcome: result.outcome,
            ...(result.prUrl ? { prUrl: result.prUrl } : {}),
            ...(result.prState ? { prState: result.prState } : {}),
            ...(result.runId !== undefined ? { runId: result.runId } : {}),
            ...(result.error ? { error: result.error } : {}),
          },
        }
      : {}),
  };
}

/** Open the queue store read-only, or null when no queue exists yet. */
function openQueue(workspaceDir: string): InjectedTaskStore | null {
  const path = workspaceDbPath(workspaceDir);
  return existsSync(path) ? new InjectedTaskStore(path, { readonly: true }) : null;
}

function warningsOf(proposed: PlanEvent | null): string[] {
  const detail = proposed?.detail.warnings;
  return Array.isArray(detail) ? detail.filter((w): w is string => typeof w === "string") : [];
}

/** Plans, newest first, with progress (no tasks or events). */
export function listPlanSummaries(
  workspaceDir: string,
  status?: PlanStatus,
  limit = 50,
): PlanSummary[] {
  const plans = new PlanStore(workspaceDbPath(workspaceDir), { readonly: true });
  const queue = openQueue(workspaceDir);
  try {
    return plans.list(status, limit).map((plan) => {
      const views = plans.tasks(plan.id).map((task) => {
        const queued = task.taskKey ? (queue?.getByTaskKey(task.taskKey) ?? null) : null;
        return {
          status: !task.taskKey ? "not_enqueued" : queued ? queued.status : "pruned",
        } as const;
      });
      return {
        id: plan.id,
        title: plan.title,
        status: plan.status,
        createdBy: plan.createdBy,
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
        progress: progressOf(views),
      };
    });
  } finally {
    plans.close();
    queue?.close();
  }
}

/** One plan with live task state, or null when the id is unknown. */
export function readPlanView(
  workspaceDir: string,
  planId: string,
  eventLimit = 50,
): PlanView | null {
  const plans = new PlanStore(workspaceDbPath(workspaceDir), { readonly: true });
  const queue = openQueue(workspaceDir);
  try {
    const plan: Plan | null = plans.get(planId);
    if (!plan) return null;
    const optionsByRepo = new Map<string, ReadTaskResultOptions>();
    const optionsFor = (repo: string) => {
      let options = optionsByRepo.get(repo);
      if (!options) {
        options = taskResultOptions(workspaceDir, repo);
        optionsByRepo.set(repo, options);
      }
      return options;
    };
    const tasks = plans
      .tasks(plan.id)
      .map((task) =>
        taskView(
          task,
          task.taskKey ? (queue?.getByTaskKey(task.taskKey) ?? null) : null,
          workspaceDir,
          optionsFor,
        ),
      );
    const events = plans.events(plan.id, eventLimit);
    return {
      id: plan.id,
      title: plan.title,
      goal: plan.goal,
      contract: plan.contract,
      status: plan.status,
      createdBy: plan.createdBy,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      progress: progressOf(tasks),
      warnings: warningsOf(plans.firstEvent(plan.id, "proposed")),
      tasks,
      events,
    };
  } finally {
    plans.close();
    queue?.close();
  }
}
