/**
 * Read model of a plan: the plan, its tasks with live queue status, result and
 * dependency state, and recent events. Shared by the `get_plan`/`list_plans`
 * MCP tools (`get_plan` shortens it, see `plan-digest.ts`), `worker plans show`
 * and the dashboard's plan routes.
 */

import { existsSync } from "fs";

import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import type { PlanInstruction, PlanQuestion } from "../state/plan-supervision";
import { PlanStore } from "../state/plans";
import type { Plan, PlanEvent, PlanReportOutcome, PlanStatus, PlanTask } from "../state/plans";
import { effectiveMaxSupervisorTurns } from "../workspace/config-orchestrator";
import { workspaceDbPath } from "../workspace/paths";
import { readDelegatedTaskResult, taskResultOptions } from "../workspace/task-result";
import { CONFORMANCE_VERDICT_EVENT, parseStoredVerdict } from "./conformance";
import type { StoredVerdict } from "./conformance";
import { latestInterfaceVerdicts } from "./interface-check";
import type { PairVerdict } from "./interface-check";
import { readOrchestratorSettings } from "./plan-settings";
import { readSupervisorStatus } from "./supervisor-state";
import type { SupervisorStatus } from "./supervisor-state";
import { addedTaskUsage, isChargedTurn } from "./turn-charges";
import type { ReadTaskResultOptions } from "../workspace/task-result";

/** Where a plan task stands in the queue. */
export type PlanTaskStatus = InjectedTask["status"] | "not_enqueued" | "pruned";

/** A plan task with its live queue state. */
export interface PlanTaskView {
  localId: string;
  title: string;
  /**
   * The task's own brief, only while the plan is a draft: that is what a person
   * approves. Once enqueued, the queued task carries it.
   */
  brief?: string;
  repo: string;
  dependsOn: string[];
  dependencyMode?: string;
  taskKey?: string;
  status: PlanTaskStatus;
  /** Why a pending task is not running yet. */
  waitingReason?: string;
  /** The queue's dependency verdict while the task waits. */
  dependencyState?: string;
  /** Plan tasks that failed or were cancelled and keep this task from starting. */
  blockedBy?: string[];
  /** The latest conformance review of its pull request, once there is one. */
  conformance?: StoredVerdict;
  /** The latest paired interface review with each task it was compared with. */
  interfaces?: TaskInterfaceVerdict[];
  /** What the supervisor did about this task's review findings, oldest first. */
  decisions?: PlanTaskDecision[];
  /** Short result, once the task settled. */
  result?: {
    outcome: string;
    prUrl?: string;
    prState?: string;
    runId?: number;
    error?: string;
  };
}

/** A paired review as one of its two tasks shows it. */
export interface TaskInterfaceVerdict extends Omit<PairVerdict, "pair"> {
  /** localId of the other task. */
  with: string;
}

/** A supervisor decision made because of a task's review findings. */
export type PlanTaskDecision = { eventId: number; at: number; reason: string } & (
  | { kind: "follow_up"; localId: string; title: string }
  | { kind: "accepted" }
  | { kind: "contract_amended" }
);

/** Task counts of a plan. */
export interface PlanProgress {
  total: number;
  /** Tasks that finished their work (`done`). */
  done: number;
  /** Tasks in any terminal state. */
  settled: number;
}

/** What the supervisor has used, against its limits. */
export interface SupervisorView extends SupervisorStatus {
  /** Supervisor turns charged to the plan's cap. */
  turns: number;
  /** The cap in force: `max_supervisor_turns`, or the default for the plan's size. */
  maxTurns: number;
  /** Turns a person's answers and instructions started; not charged. */
  personTurns: number;
  maxTurnsPerTask: number;
  maxAutoRetries: number;
  /** Tasks the supervisor added on its own; those a person instructed are not counted. */
  addedTasks: number;
  /** The cap in force: `max_added_tasks`, or the default for the plan's size. */
  maxAddedTasks: number;
  /** The task with the most supervisor turns, once any has one. */
  busiestTask?: { localId: string; turns: number };
  /** The latest instructions given to the supervisor, oldest first, with its replies. */
  instructions: SupervisorInstructionView[];
}

/** An instruction and what the supervisor answered. */
export interface SupervisorInstructionView {
  id: number;
  actor: string;
  message: string;
  at: number;
  /** Set once a turn handled it. */
  handledAt?: number;
  reply?: string;
}

/** A question for a person, as the views show it. */
export interface PlanQuestionView extends PlanQuestion {
  /** Plan-local id of the task it is about, when it names one. */
  localId?: string;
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
  /** The supervisor is paused: no retries and no turns until resumed. */
  paused: boolean;
  pausedBy?: string;
  supervisor: SupervisorView;
  /** Questions for a person, oldest first (open ones need an answer). */
  questions: PlanQuestionView[];
  /** Advisory findings recorded when the plan was proposed. */
  warnings: string[];
  tasks: PlanTaskView[];
  events: PlanEvent[];
  /** The final report, once the plan ended. */
  report?: { markdown: string; outcome: PlanReportOutcome; createdAt: number };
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
  paused: boolean;
  /** What the supervisor is doing (`inactive` unless the plan is active). */
  supervisorState: SupervisorStatus["state"];
  /** Questions waiting for an answer. */
  openQuestions: number;
}

const SETTLED: ReadonlySet<PlanTaskStatus> = new Set(["done", "failed", "cancelled", "pruned"]);

function progressOf(tasks: readonly Pick<PlanTaskView, "status">[]): PlanProgress {
  return {
    total: tasks.length,
    done: tasks.filter((task) => task.status === "done").length,
    settled: tasks.filter((task) => SETTLED.has(task.status)).length,
  };
}

const FAILED_DEPENDENCY: ReadonlySet<PlanTaskStatus> = new Set(["failed", "cancelled"]);

/** Mark each not-yet-started task whose dependency failed, was cancelled, or is itself blocked. */
function markBlocked(tasks: PlanTaskView[]): PlanTaskView[] {
  const blocked = new Map<string, string[]>();
  const byId = new Map(tasks.map((task) => [task.localId, task]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (blocked.has(task.localId)) continue;
      if (task.status !== "pending" && task.status !== "not_enqueued") continue;
      const causes = task.dependsOn.filter((dep) => {
        const status = byId.get(dep)?.status;
        return (status !== undefined && FAILED_DEPENDENCY.has(status)) || blocked.has(dep);
      });
      if (causes.length > 0) {
        blocked.set(task.localId, causes);
        changed = true;
      }
    }
  }
  return tasks.map((task) =>
    blocked.has(task.localId) ? { ...task, blockedBy: blocked.get(task.localId)! } : task,
  );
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

/** The newest stored verdict of each task, by task key. */
function latestVerdicts(events: readonly PlanEvent[]): Map<string, StoredVerdict> {
  const latest = new Map<string, StoredVerdict>();
  for (const event of events) {
    const taskKey = event.detail.taskKey;
    const verdict = parseStoredVerdict(event);
    if (typeof taskKey === "string" && verdict) latest.set(taskKey, verdict);
  }
  return latest;
}

/** The newest paired verdict of each pair, listed under both of its tasks (by localId). */
function interfaceVerdicts(verdicts: readonly PairVerdict[]): Map<string, TaskInterfaceVerdict[]> {
  const byTask = new Map<string, TaskInterfaceVerdict[]>();
  for (const { pair, ...verdict } of verdicts) {
    const [a, b] = pair;
    for (const [task, other] of [
      [a, b],
      [b, a],
    ] as const) {
      byTask.set(task, [...(byTask.get(task) ?? []), { ...verdict, with: other }]);
    }
  }
  return byTask;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** localIds an event says it addresses (events written before `fixes` have none). */
function fixesOf(event: PlanEvent): string[] {
  const { fixes } = event.detail;
  return Array.isArray(fixes) ? fixes.filter((id): id is string => typeof id === "string") : [];
}

/** Decisions on review findings, by the reviewed task's localId. */
function taskDecisions(
  plans: PlanStore,
  planId: string,
  tasks: readonly PlanTask[],
): Map<string, PlanTaskDecision[]> {
  const byTask = new Map<string, PlanTaskDecision[]>();
  const add = (localId: string, decision: PlanTaskDecision) =>
    byTask.set(localId, [...(byTask.get(localId) ?? []), decision]);
  const base = (event: PlanEvent) => ({
    eventId: event.id,
    at: event.at,
    reason: textOf(event.detail.reason),
  });
  for (const event of plans.eventsOfKind(planId, "supervisor_add_task")) {
    const localId = textOf(event.detail.localId);
    const title = textOf(event.detail.title);
    for (const fixed of fixesOf(event)) {
      add(fixed, { ...base(event), kind: "follow_up", localId, title });
    }
  }
  for (const event of plans.eventsOfKind(planId, "supervisor_amend_contract")) {
    for (const fixed of fixesOf(event)) add(fixed, { ...base(event), kind: "contract_amended" });
  }
  for (const event of plans.eventsOfKind(planId, "supervisor_accept_verdict")) {
    const task = tasks.find((entry) => entry.taskKey === event.detail.taskKey);
    if (task) add(task.localId, { ...base(event), kind: "accepted" });
  }
  for (const decisions of byTask.values()) decisions.sort((a, b) => a.eventId - b.eventId);
  return byTask;
}

function instructionView(instruction: PlanInstruction): SupervisorInstructionView {
  return {
    id: instruction.id,
    actor: instruction.actor,
    message: instruction.message,
    at: instruction.createdAt,
    ...(instruction.handledAt !== undefined ? { handledAt: instruction.handledAt } : {}),
    ...(instruction.reply !== undefined ? { reply: instruction.reply } : {}),
  };
}

/** The task that has used the most supervisor turns (`{}` when none has). */
function busiestTask(
  turns: readonly PlanEvent[],
  tasks: readonly PlanTask[],
): { busiestTask?: { localId: string; turns: number } } {
  const counts = new Map<string, number>();
  for (const turn of turns) {
    const key = turn.detail.taskKey;
    if (typeof key === "string") counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best: { localId: string; turns: number } | undefined;
  for (const task of tasks) {
    const used = task.taskKey ? (counts.get(task.taskKey) ?? 0) : 0;
    if (used > 0 && (!best || used > best.turns)) best = { localId: task.localId, turns: used };
  }
  return best ? { busiestTask: best } : {};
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
    // One snapshot: a row's supervisor state and open questions must agree.
    return plans.snapshot(() =>
      plans.list(status, limit).map((plan) => {
        const views = plans.tasks(plan.id).map((task) => {
          const queued = task.taskKey ? (queue?.getByTaskKey(task.taskKey) ?? null) : null;
          return {
            status: !task.taskKey ? "not_enqueued" : queued ? queued.status : "pruned",
          } as const;
        });
        const supervision = plans.supervision();
        return {
          id: plan.id,
          title: plan.title,
          status: plan.status,
          createdBy: plan.createdBy,
          createdAt: plan.createdAt,
          updatedAt: plan.updatedAt,
          progress: progressOf(views),
          paused: supervision.state(plan.id).paused,
          supervisorState: readSupervisorStatus(plans, plan.id, Date.now()).state,
          openQuestions: supervision.questions(plan.id, "open").length,
        };
      }),
    );
  } finally {
    plans.close();
    queue?.close();
  }
}

function assemblePlanView(
  plans: PlanStore,
  queue: InjectedTaskStore | null,
  workspaceDir: string,
  planId: string,
  eventLimit: number,
): PlanView | null {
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
  const planTasks = plans.tasks(plan.id);
  const tasks = markBlocked(
    planTasks.map((task) => ({
      ...taskView(
        task,
        task.taskKey ? (queue?.getByTaskKey(task.taskKey) ?? null) : null,
        workspaceDir,
        optionsFor,
      ),
      ...(plan.status === "draft" ? { brief: task.brief } : {}),
    })),
  );
  const events = plans.events(plan.id, eventLimit);
  const verdicts = latestVerdicts(plans.eventsOfKind(plan.id, CONFORMANCE_VERDICT_EVENT));
  const decisions = taskDecisions(plans, plan.id, planTasks);
  const paired = interfaceVerdicts(latestInterfaceVerdicts(plans, plan.id));
  const report = plans.report(plan.id);
  const supervision = plans.supervision();
  const state = supervision.state(plan.id);
  const settings = readOrchestratorSettings(workspaceDir);
  const additions = addedTaskUsage(
    settings,
    plans.eventsOfKind(plan.id, "supervisor_add_task"),
    planTasks.length,
  );
  const localIdOf = new Map(planTasks.map((task) => [task.taskKey, task.localId]));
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
    paused: state.paused,
    ...(state.pausedBy ? { pausedBy: state.pausedBy } : {}),
    supervisor: {
      ...readSupervisorStatus(plans, plan.id, Date.now()),
      turns: state.turnCount - state.personTurnCount,
      maxTurns: effectiveMaxSupervisorTurns(settings, planTasks.length),
      personTurns: state.personTurnCount,
      maxTurnsPerTask: settings.maxTurnsPerTask,
      maxAutoRetries: settings.maxAutoRetries,
      addedTasks: additions.added,
      maxAddedTasks: additions.max,
      ...busiestTask(
        plans.eventsOfKind(plan.id, "supervisor_turn").filter(isChargedTurn),
        planTasks,
      ),
      instructions: supervision.instructions(plan.id).map(instructionView),
    },
    questions: supervision.questions(plan.id).map((question) => {
      const localId = question.taskKey ? localIdOf.get(question.taskKey) : undefined;
      return localId ? { ...question, localId } : question;
    }),
    warnings: warningsOf(plans.firstEvent(plan.id, "proposed")),
    tasks: tasks.map((task) => {
      const conformance = task.taskKey ? verdicts.get(task.taskKey) : undefined;
      const decided = decisions.get(task.localId);
      const interfaces = paired.get(task.localId);
      return {
        ...task,
        ...(conformance ? { conformance } : {}),
        ...(interfaces ? { interfaces } : {}),
        ...(decided ? { decisions: decided } : {}),
      };
    }),
    events,
    ...(report
      ? {
          report: {
            markdown: report.markdown,
            outcome: report.outcome,
            createdAt: report.createdAt,
          },
        }
      : {}),
  };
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
    // One snapshot: the worker writes while this reads, and the document must
    // not list an open question next to a supervisor state that predates it.
    return plans.snapshot(() => assemblePlanView(plans, queue, workspaceDir, planId, eventLimit));
  } finally {
    plans.close();
    queue?.close();
  }
}
