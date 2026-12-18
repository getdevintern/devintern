/**
 * `enqueue_plan`: turn a draft plan into ad-hoc tasks in one transaction.
 *
 * Every task is inserted, the plan is set `active`, and the events are
 * recorded in a single `BEGIN IMMEDIATE` on the workspace DB; any failure
 * rolls all of it back and removes the prompt files already written. Each task
 * carries the idempotency key `plan:<planId>:<localId>`, so a retry after a
 * partial crash resolves to the rows that exist, and enqueueing an already
 * active plan is a no-op that returns its task keys.
 */

import { unlinkSync } from "fs";

import { resolveDependencyMode } from "../dependencies/gate";
import { InjectedTaskStore } from "../state/injected-tasks";
import { PlanStore } from "../state/plans";
import type { Plan, PlanTask } from "../state/plans";
import { optOutPlanThread, recordEnqueuerThread } from "../state/plan-thread-reports";
import type { TaskThreadTarget } from "../notifications/task-thread-target";
import { enqueueInjectedTask, InjectedTaskDependencyError } from "../workspace/injected-enqueue";
import { workspaceDbPath } from "../workspace/paths";
import { composeTaskBody } from "./plan-brief";
import { loadPlanPolicy } from "./plan-policy";
import { dependencyOrder, planTaskAgent } from "./plan-validation";
import type { PlanPolicy } from "./plan-policy";

/** Idempotency key of one plan task's ad-hoc task. */
export function planTaskIdempotencyKey(planId: string, localId: string): string {
  return `plan:${planId}:${localId}`;
}

/** One enqueued task of a plan. */
export interface EnqueuedPlanTask {
  localId: string;
  taskKey: string;
  dependsOn: string[];
}

/** Result of {@link enqueuePlan}. */
export type EnqueuePlanOutcome =
  | {
      ok: true;
      plan: Plan;
      tasks: EnqueuedPlanTask[];
      /** True when the plan was already enqueued: nothing was written. */
      alreadyEnqueued: boolean;
    }
  | { ok: false; code: "not_found" | "not_draft" | "invalid" | "failed"; error: string };

/** Options of {@link enqueuePlan}. */
export interface EnqueuePlanOptions {
  workspaceDir: string;
  planId: string;
  /** Audit identity recorded on the tasks and events. */
  actor: string;
  /** Agent run that is enqueueing, for run lineage. */
  parentRunId?: number;
  /** The caller's host thread, recorded only when the plan has none from its proposer. */
  threadTarget?: TaskThreadTarget;
  /** The caller opted out: stop reporting the plan, including to the proposer's thread. */
  threadOptOut?: boolean;
  /** Policy override (tests); read from the workspace config otherwise. */
  policy?: PlanPolicy;
}

class PlanEnqueueError extends Error {
  constructor(
    readonly code: "invalid" | "failed",
    message: string,
  ) {
    super(message);
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best-effort cleanup of a prompt file of a rolled-back enqueue.
  }
}

/** The already-enqueued result of an active/completed plan, or undefined when keys are missing. */
function existingResult(plan: Plan, tasks: readonly PlanTask[]): EnqueuePlanOutcome | undefined {
  if (tasks.some((task) => !task.taskKey)) return undefined;
  return {
    ok: true,
    plan,
    alreadyEnqueued: true,
    tasks: tasks.map((task) => ({
      localId: task.localId,
      taskKey: task.taskKey!,
      dependsOn: task.dependsOn,
    })),
  };
}

/** What one enqueue pass writes to and checks against. */
interface EnqueueContext {
  injected: InjectedTaskStore;
  options: EnqueuePlanOptions;
  policy: PlanPolicy;
  /** Prompt files this pass created, removed again if the transaction rolls back. */
  createdFiles: string[];
}

function enqueueTasks(
  { injected, options, policy, createdFiles }: EnqueueContext,
  plan: Plan,
  tasks: readonly PlanTask[],
): EnqueuedPlanTask[] {
  const keyOf = new Map<string, string>();
  const results: EnqueuedPlanTask[] = [];
  for (const task of dependencyOrder(tasks)) {
    const agent = planTaskAgent(task);
    if (agent && "error" in agent) throw new PlanEnqueueError("invalid", agent.error);
    if (!policy.repos.includes(task.repo)) {
      throw new PlanEnqueueError("invalid", `repo "${task.repo}" is no longer registered`);
    }
    const after = task.dependsOn.map((dep) => keyOf.get(dep)!);
    let enqueued;
    try {
      enqueued = enqueueInjectedTask(injected, options.workspaceDir, {
        repo: task.repo,
        title: task.title,
        body: composeTaskBody(plan.title, task.brief, plan.contract),
        idempotencyKey: planTaskIdempotencyKey(plan.id, task.localId),
        actor: options.actor,
        ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
        after,
        ...(agent ? { agent } : {}),
        dependencyMode: resolveDependencyMode({
          override: task.dependencyMode,
          stackMaintained: policy.stackMaintained.has(task.repo),
        }),
        ...(policy.dependenciesUnsupported
          ? { dependenciesUnsupported: policy.dependenciesUnsupported }
          : {}),
        mergeUnobservable: policy.mergeUnobservable,
      });
    } catch (error) {
      if (error instanceof InjectedTaskDependencyError) {
        throw new PlanEnqueueError("invalid", `task "${task.localId}": ${error.message}`);
      }
      throw error;
    }
    if (!enqueued.deduplicated) createdFiles.push(enqueued.task.taskFile);
    keyOf.set(task.localId, enqueued.task.taskKey);
    results.push({
      localId: task.localId,
      taskKey: enqueued.task.taskKey,
      dependsOn: task.dependsOn,
    });
  }
  return results;
}

function persistThreadOptOut(dbPath: string, planId: string): void {
  const injected = new InjectedTaskStore(dbPath);
  try {
    injected.immediateTransactionOn((db) => optOutPlanThread(db, planId, Date.now()));
  } finally {
    injected.close();
  }
}

/**
 * Enqueue a draft plan's tasks atomically and set it `active`.
 *
 * @returns The task keys, or why nothing was enqueued
 */
export function enqueuePlan(options: EnqueuePlanOptions): EnqueuePlanOutcome {
  const dbPath = workspaceDbPath(options.workspaceDir);
  const reader = new PlanStore(dbPath);
  let plan: Plan | null;
  let tasks: PlanTask[];
  try {
    plan = reader.get(options.planId);
    tasks = plan ? reader.tasks(plan.id) : [];
  } finally {
    reader.close();
  }
  if (!plan) return { ok: false, code: "not_found", error: `plan ${options.planId} not found` };
  if (plan.status !== "draft") {
    const existing = plan.status !== "cancelled" ? existingResult(plan, tasks) : undefined;
    if (existing && options.threadOptOut) persistThreadOptOut(dbPath, plan.id);
    return (
      existing ?? {
        ok: false,
        code: "not_draft",
        error: `plan ${plan.id} is ${plan.status}, so it cannot be enqueued`,
      }
    );
  }
  let policy: PlanPolicy;
  try {
    policy = options.policy ?? loadPlanPolicy(options.workspaceDir);
  } catch (error) {
    return {
      ok: false,
      code: "failed",
      error: `Could not read workspace.toml: ${(error as Error).message}`,
    };
  }

  const injected = new InjectedTaskStore(dbPath);
  const createdFiles: string[] = [];
  try {
    return injected.immediateTransactionOn((db) => {
      const plans = PlanStore.attach(db);
      // Re-read inside the lock: another caller may have enqueued meanwhile.
      const current = plans.get(plan.id);
      if (current?.status !== "draft") {
        const existing = current ? existingResult(current, plans.tasks(plan.id)) : undefined;
        if (existing && options.threadOptOut) optOutPlanThread(db, plan.id, Date.now());
        return (
          existing ?? {
            ok: false as const,
            code: "not_draft" as const,
            error: `plan ${plan.id} is ${current?.status ?? "gone"}, so it cannot be enqueued`,
          }
        );
      }
      const enqueued = enqueueTasks({ injected, options, policy, createdFiles }, plan, tasks);
      for (const task of enqueued) plans.setTaskKey(plan.id, task.localId, task.taskKey);
      plans.transition(plan.id, ["draft"], "active");
      if (options.threadOptOut) optOutPlanThread(db, plan.id, Date.now());
      else if (options.threadTarget) recordEnqueuerThread(db, plan.id, options.threadTarget);
      plans.appendEvent(plan.id, "enqueued", options.actor, {
        tasks: enqueued.map((task) => ({ localId: task.localId, taskKey: task.taskKey })),
      });
      return {
        ok: true as const,
        plan: plans.get(plan.id)!,
        tasks: enqueued,
        alreadyEnqueued: false,
      };
    });
  } catch (error) {
    for (const file of createdFiles) unlinkQuietly(file);
    if (error instanceof PlanEnqueueError) {
      return { ok: false, code: error.code, error: `${error.message}. No task was enqueued.` };
    }
    return {
      ok: false,
      code: "failed",
      error: `${(error as Error).message}. No task was enqueued.`,
    };
  } finally {
    injected.close();
  }
}
