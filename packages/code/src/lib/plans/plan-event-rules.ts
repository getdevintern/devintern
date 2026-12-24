/**
 * The plan supervisor's rules layer: reads the task events of a plan it has
 * not handled yet and lets the deterministic rules (`plan-rules.ts`) decide:
 * retry a temporary failure after a backoff, wait out a usage limit, block the
 * dependents of a failed or cancelled task and ask a question, or add a
 * trigger that asks for a supervisor turn when a judgment call is needed.
 * Whether a delivered task blocks its dependents is read from the dependency
 * check the worker starts them by (`dependencies/injected-gate.ts`).
 */

import { evaluateInjectedTaskGate } from "../dependencies/injected-gate";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import { isPlanTaskEventKind, PLAN_PR_UPDATED_EVENT } from "../state/plan-task-events";
import { PlanStore } from "../state/plans";
import type { Plan, PlanEvent, PlanTask } from "../state/plans";
import type { OrchestratorSettings } from "../workspace/config-types";
import { CONFORMANCE_REVIEW_TRIGGER } from "./conformance";
import { fixedByAddition, queueRechecks } from "./conformance-recheck";
import { queueInterfaceReviews } from "./interface-pairs";
import {
  notifyPlanBlocked,
  resolvePlanBlockedNotification,
  resolvePlanQuestionNotification,
} from "./plan-notifications";
import type { PlanPolicy } from "./plan-policy";
import { decideForEvent, judgmentKind, taskEventFacts } from "./plan-rules";
import type { BlockCause, RuleDecision } from "./plan-rules";
import { readTaskRunFacts } from "./supervisor-facts";

/** Actor recorded on rules-layer events. */
export const RULES_ACTOR = "rules";

/** What one supervisor pass works with. */
export interface PassContext {
  plans: PlanStore;
  queue: InjectedTaskStore;
  dbPath: string;
}

/** What the rules layer needs from the supervisor. */
export interface RuleDeps {
  settings: () => OrchestratorSettings;
  now: () => number;
  log: (message: string) => void;
  /** Epoch ms until which `harness` (or, unpinned, the whole chain) is usage-limited. */
  limitedUntil: (harness?: string) => number | null;
  /** Record a question for a person (no duplicate of an open one) and notify. */
  askQuestion: (
    context: PassContext,
    plan: Plan,
    input: {
      question: string;
      options?: string[];
      taskKey?: string;
      askedBy: string;
      blocksDependents?: boolean;
    },
  ) => void;
  /** What the workspace allows, or undefined when its config cannot be read. */
  policy: () => PlanPolicy | undefined;
  /** A plan as the notifications name it. */
  notified: (plan: Pick<Plan, "id" | "title">) => { id: string; title: string; url?: string };
}

/** The rules layer of the supervisor. */
export class PlanEventRules {
  constructor(private readonly deps: RuleDeps) {}

  processEvents(context: PassContext, plan: Plan): void {
    const { plans } = context;
    const supervision = plans.supervision();
    const tasks = plans.tasks(plan.id);
    this.closeQuestionsOfRemovedTasks(context, plan, tasks);
    const events = plans.eventsAfter(plan.id, supervision.state(plan.id).eventCursor);
    if (events.length === 0) return;
    for (const event of events) {
      if (isPlanTaskEventKind(event.kind)) {
        try {
          this.handleTaskEvent(context, plan, tasks, event);
        } catch (error) {
          this.deps.log(
            `⚠️  [plans] ${plan.id}: handling ${event.kind} failed: ${(error as Error).message}`,
          );
        }
      } else if (event.kind === PLAN_PR_UPDATED_EVENT) {
        const task = tasks.find((entry) => entry.taskKey === event.detail.taskKey);
        if (task) this.requestInterfaceReviews(context, plan, task);
      } else if (event.kind === "supervisor_add_task") {
        this.closeSupersededQuestions(context, plan, event);
      }
      supervision.setEventCursor(plan.id, event.id);
    }
  }

  private openDependents(
    tasks: readonly PlanTask[],
    localId: string,
    queue: InjectedTaskStore,
  ): PlanTask[] {
    const found = new Set<string>();
    const visit = (id: string): void => {
      for (const task of tasks) {
        if (task.dependsOn.includes(id) && !found.has(task.localId)) {
          found.add(task.localId);
          visit(task.localId);
        }
      }
    };
    visit(localId);
    return tasks.filter((task) => {
      if (!found.has(task.localId)) return false;
      const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
      return !row || row.status === "pending";
    });
  }

  /**
   * The not yet started tasks that depend directly on `task` and that the
   * dependency check blocks because of it, with its reason. A dependent that
   * only waits (for a merge, or for another task) is not blocked.
   */
  private dependentsBlockedBy(
    queue: InjectedTaskStore,
    tasks: readonly PlanTask[],
    task: PlanTask,
  ): { dependents: PlanTask[]; reason?: string } {
    const policy = this.deps.policy();
    const dependents: PlanTask[] = [];
    let reason: string | undefined;
    for (const dependent of tasks) {
      if (!dependent.dependsOn.includes(task.localId) || !dependent.taskKey) continue;
      const row = queue.getByTaskKey(dependent.taskKey);
      if (row?.status !== "pending") continue;
      const { statuses } = evaluateInjectedTaskGate(queue, row, {
        ...(policy?.dependenciesUnsupported
          ? { dependenciesUnsupported: policy.dependenciesUnsupported }
          : {}),
        ...(policy ? { isRepoRegistered: (repo: string) => policy.repos.includes(repo) } : {}),
      });
      for (const status of statuses) {
        if (status.key !== task.taskKey || status.state !== "blocked") continue;
        dependents.push(dependent);
        reason ??= status.reason;
      }
    }
    return { dependents, ...(reason !== undefined ? { reason } : {}) };
  }

  /** `started` could start, so questions saying its dependencies hold it back may be moot. */
  private closeUnblockedQuestions(
    context: PassContext,
    plan: Plan,
    tasks: readonly PlanTask[],
    started: PlanTask,
  ): void {
    const { plans, queue } = context;
    const supervision = plans.supervision();
    const now = this.deps.now();
    for (const taskKey of supervision.tasksBlockingDependents(plan.id)) {
      const task = tasks.find((entry) => entry.taskKey === taskKey);
      if (!task || !started.dependsOn.includes(task.localId)) continue;
      // Another dependent may still be stuck (this one had its dependency removed).
      if (this.dependentsBlockedBy(queue, tasks, task).dependents.length > 0) continue;
      const closed = supervision.closeDependentsQuestions(
        plan.id,
        taskKey,
        `The dependent task ${started.localId} started.`,
        now,
      );
      const stillBlocked = supervision.tasksBlockingDependents(plan.id).length > 0;
      queue.immediateTransactionOn((db) => {
        for (const question of closed) resolvePlanQuestionNotification(db, question.id);
        if (!stillBlocked) resolvePlanBlockedNotification(db, plan.id);
      });
    }
  }

  private handleTaskEvent(
    context: PassContext,
    plan: Plan,
    tasks: readonly PlanTask[],
    event: PlanEvent,
  ): void {
    const { queue } = context;
    const taskKey = typeof event.detail.taskKey === "string" ? event.detail.taskKey : undefined;
    const task = tasks.find((entry) => entry.taskKey === taskKey);
    const row = taskKey ? queue.getByTaskKey(taskKey) : null;
    if (!task || !taskKey || !row) return;
    if (event.kind === "task_started") {
      this.closeRuleQuestions(context, plan, taskKey, "The task started again.", {
        id: event.id,
        start: true,
      });
      this.closeUnblockedQuestions(context, plan, tasks, task);
      return;
    }
    // Before the decision: a cancellation that blocks dependents asks a new question.
    if (event.kind === "task_cancelled") {
      this.closeRuleQuestions(context, plan, taskKey, "The run was cancelled.", {
        id: event.id,
        start: false,
      });
    }
    // The event may be stale: a person already resumed the task, or it moved on.
    if (event.kind === "task_failed" && row.status !== "failed") return;
    this.decideTaskEvent(context, plan, tasks, { event, task, taskKey, row });
  }

  /** Let the rules decide about an event that is still current, and apply the result. */
  private decideTaskEvent(
    context: PassContext,
    plan: Plan,
    tasks: readonly PlanTask[],
    current: { event: PlanEvent; task: PlanTask; taskKey: string; row: InjectedTask },
  ): void {
    const { plans, queue, dbPath } = context;
    const { event, task, taskKey, row } = current;
    const run =
      event.kind === "task_failed" || event.kind === "task_succeeded"
        ? readTaskRunFacts(dbPath, row)
        : undefined;
    const prUrl = event.kind === "task_succeeded" ? run?.prUrl : undefined;
    const partial = prUrl !== undefined && judgmentKind(run, false) === "partial";
    const stuck = partial ? this.dependentsBlockedBy(queue, tasks, task) : undefined;
    const dependents = this.openDependents(tasks, task.localId, queue);
    const decision = decideForEvent(
      taskEventFacts(event),
      {
        localId: task.localId,
        title: task.title,
        openDependents: dependents.map((entry) => entry.localId),
        ...(row.agent?.harness ? { harness: row.agent.harness } : {}),
        autoRetries: plans.countEvents(plan.id, "retry_scheduled", taskKey),
        ...(run ? { run } : {}),
        ...(stuck ? { delivered: stuck.reason ? { blocked: stuck.reason } : {} } : {}),
      },
      {
        settings: this.deps.settings(),
        now: this.deps.now(),
        limitedUntil: (harness) => this.deps.limitedUntil(harness),
      },
    );
    const blocked = decision.blockDependents?.cause === "unusable" ? stuck?.dependents : undefined;
    this.applyDecision(
      context,
      plan,
      { task, taskKey, dependents: blocked ?? dependents, prUrl },
      decision,
    );
    if (prUrl) {
      this.recheckAfterFollowUp(context, plan, task, taskKey);
      this.requestInterfaceReviews(context, plan, task);
    }
  }

  /** The task's pull request opened or changed: compare it with its pairs. */
  private requestInterfaceReviews(context: PassContext, plan: Plan, task: PlanTask): void {
    if (!this.deps.settings().conformanceReview) return;
    queueInterfaceReviews(context, {
      planId: plan.id,
      localId: task.localId,
      now: this.deps.now(),
    });
  }

  /**
   * A task the supervisor added may have changed behavior that already
   * finished tasks rely on: review their open pull requests again. The tasks
   * it fixes are left out, since their own diffs cannot show the fix; a later
   * re-review of one is told about the fix.
   */
  private recheckAfterFollowUp(
    context: PassContext,
    plan: Plan,
    task: PlanTask,
    taskKey: string,
  ): void {
    if (!this.deps.settings().conformanceReview) return;
    const added = context.plans
      .eventsOfKind(plan.id, "supervisor_add_task")
      .find((entry) => entry.detail.taskKey === taskKey);
    if (!added) return;
    queueRechecks(context, {
      planId: plan.id,
      recheck: { cause: "follow_up_finished", followUp: task.localId },
      skip: new Set([task.localId, ...fixedByAddition(added)]),
      now: this.deps.now(),
    });
  }

  /** Ask for a conformance review of a finished task's pull request (when the setting is on). */
  private requestConformance(
    context: PassContext,
    plan: Plan,
    task: PlanTask,
    taskKey: string,
    prUrl: string,
  ): void {
    if (!this.deps.settings().conformanceReview) return;
    context.plans.supervision().addTrigger(
      {
        planId: plan.id,
        kind: CONFORMANCE_REVIEW_TRIGGER,
        taskKey,
        detail: `Review ${task.localId} against its brief: ${prUrl}`,
      },
      this.deps.now(),
    );
  }

  private applyDecision(
    context: PassContext,
    plan: Plan,
    target: {
      task: PlanTask;
      taskKey: string;
      dependents: readonly PlanTask[];
      /** The PR a succeeded task opened. */
      prUrl: string | undefined;
    },
    decision: RuleDecision,
  ): void {
    const { plans, queue } = context;
    const { task, taskKey, dependents, prUrl } = target;
    const base = { taskKey, localId: task.localId };
    if (prUrl)
      plans.appendEvent(
        plan.id,
        "task_pr_opened",
        RULES_ACTOR,
        { ...base, prUrl },
        this.deps.now(),
      );
    if (decision.note) {
      plans.appendEvent(
        plan.id,
        decision.note.kind,
        RULES_ACTOR,
        {
          ...base,
          ...decision.note.detail,
          reason: decision.note.reason,
        },
        this.deps.now(),
      );
    }
    if (decision.retry) {
      const revived = queue.requeueSettled(taskKey, { notBefore: decision.retry.notBefore });
      if (revived) {
        plans.appendEvent(
          plan.id,
          decision.retry.usageLimit ? "retry_after_limit" : "retry_scheduled",
          RULES_ACTOR,
          { ...base, reason: decision.retry.reason, notBefore: decision.retry.notBefore },
          this.deps.now(),
        );
        this.deps.log(`🔁 [plans] ${plan.id}: retrying ${task.localId}: ${decision.retry.reason}`);
      }
    }
    if (decision.blockDependents) {
      this.blockDependents(context, plan, task, dependents, decision.blockDependents);
    }
    if (decision.trigger) {
      plans.supervision().addTrigger(
        {
          planId: plan.id,
          kind: decision.trigger.kind,
          taskKey,
          detail: decision.trigger.detail,
        },
        this.deps.now(),
      );
      plans.appendEvent(
        plan.id,
        "needs_judgment",
        RULES_ACTOR,
        {
          ...base,
          trigger: decision.trigger.kind,
          reason: decision.trigger.detail,
        },
        this.deps.now(),
      );
    }
    if (prUrl && !decision.trigger) this.requestConformance(context, plan, task, taskKey, prUrl);
  }

  /** Dependents can no longer start: record it, raise a question, notify. */
  private blockDependents(
    context: PassContext,
    plan: Plan,
    task: PlanTask,
    dependents: readonly PlanTask[],
    block: BlockCause,
  ): void {
    if (dependents.length === 0) return;
    const { plans, queue } = context;
    const names = dependents.map((dependent) => dependent.localId);
    const verb =
      block.cause === "unusable"
        ? `delivered work that cannot be built on (${block.reason})`
        : block.cause === "failed"
          ? "did not finish"
          : "was cancelled";
    plans.appendEvent(
      plan.id,
      "dependents_blocked",
      RULES_ACTOR,
      {
        taskKey: task.taskKey,
        localId: task.localId,
        blocked: names,
        reason: `${task.localId} ${verb}, so ${names.join(", ")} cannot start`,
      },
      this.deps.now(),
    );
    const question = `Task "${task.title}" (${task.localId}) ${verb}, so ${names.length} dependent task${
      names.length === 1 ? "" : "s"
    } (${names.join(", ")}) cannot start. What should happen?`;
    const options = [`Retry ${task.localId}`, "Run the dependents without it", "Cancel the plan"];
    this.deps.askQuestion(context, plan, {
      question,
      options,
      taskKey: task.taskKey,
      askedBy: RULES_ACTOR,
      blocksDependents: true,
    });
    queue.immediateTransactionOn((db) =>
      notifyPlanBlocked(db, this.deps.notified(plan), question, this.deps.now),
    );
  }

  /**
   * A follow-up task that fixes others supersedes them. A task whose dependents
   * still wait on it keeps its questions: the follow-up does not unblock them.
   */
  private closeSupersededQuestions(context: PassContext, plan: Plan, event: PlanEvent): void {
    const fixed = fixedByAddition(event);
    if (fixed.length === 0) return;
    const tasks = context.plans.tasks(plan.id);
    for (const task of tasks) {
      if (!task.taskKey || !fixed.includes(task.localId)) continue;
      if (this.openDependents(tasks, task.localId, context.queue).length > 0) continue;
      this.closeRuleQuestions(
        context,
        plan,
        task.taskKey,
        `The task was superseded by follow-up task ${String(event.detail.localId)}.`,
        { id: event.id, start: false },
      );
    }
  }

  private closeQuestionsOfRemovedTasks(
    context: PassContext,
    plan: Plan,
    tasks: readonly PlanTask[],
  ): void {
    const keys = new Set(tasks.map((task) => task.taskKey));
    const orphaned = new Set(
      context.plans
        .supervision()
        .questions(plan.id, "open")
        .flatMap((q) =>
          q.askedBy === RULES_ACTOR && q.taskKey && !keys.has(q.taskKey) ? [q.taskKey] : [],
        ),
    );
    for (const taskKey of orphaned) {
      this.closeRuleQuestions(context, plan, taskKey, "The task was removed from the plan.");
    }
  }

  private closeRuleQuestions(
    context: PassContext,
    plan: Plan,
    taskKey: string,
    note: string,
    event?: { id: number; start: boolean },
  ): void {
    const closed = context.plans
      .supervision()
      .closeRuleQuestions(plan.id, taskKey, note, this.deps.now(), event);
    if (closed.length === 0) return;
    context.queue.immediateTransactionOn((db) => {
      for (const question of closed) resolvePlanQuestionNotification(db, question.id);
    });
  }
}
