/**
 * The plan supervisor: keeps active plans moving without a human watching.
 *
 * It is event-driven. The queue store records a plan event whenever a plan
 * task changes state (see `state/plan-task-events.ts`); each pass reads the
 * events it has not handled, lets the deterministic rules (`plan-rules.ts`)
 * decide, and applies the result: retry a temporary failure after a backoff,
 * wait out a usage limit, block the dependents of a failed or cancelled task
 * and ask a question, or ask for a supervisor turn when a judgment call is
 * needed. A turn is one harness run with the plan tools
 * (`supervisor-toolbox.ts`); it applies safe changes itself and asks about
 * everything else.
 *
 * Limits: at most `max_supervisor_turns` turns per plan and
 * `max_turns_per_task` per task (past a cap it asks instead of acting); no
 * turn while the plan is paused or the supervisor's harness is usage-limited;
 * turns are serialized per plan.
 */

import { UsageLimitError } from "@devintern/agent-harness";

import { workerHarnessChain, workspaceFileView } from "../assistant/selection";
import type { AssistantWorkspaceView } from "../assistant/selection";
import { workerUsageLimits } from "../assistant/usage-limits";
import type { AssistantUsageLimits } from "../assistant/usage-limits";
import { InjectedTaskStore } from "../state/injected-tasks";
import { isPlanTaskEventKind } from "../state/plan-task-events";
import type { PlanQuestion, PlanTrigger } from "../state/plan-supervision";
import { PlanStore } from "../state/plans";
import type { Plan, PlanEvent, PlanTask } from "../state/plans";
import type { OrchestratorSettings } from "../workspace/config-types";
import { dashboardUrlFor } from "../worker/service-report";
import { workspaceDbPath } from "../workspace/paths";
import {
  CONFORMANCE_GAPS_TRIGGER,
  CONFORMANCE_REVIEW_TRIGGER,
  fetchPrDiffWithGh,
} from "./conformance";
import type { DiffFetcher } from "./conformance";
import { runConformanceReviews } from "./conformance-review";
import { publishPlanReport } from "./plan-report";
import { gatherBriefing } from "./supervisor-briefing";
import {
  notifyPlanBlocked,
  notifyPlanQuestion,
  resolvePlanBlockedNotification,
  resolvePlanQuestionNotification,
} from "./plan-notifications";
import { decideForEvent, taskEventFacts } from "./plan-rules";
import type { RuleDecision } from "./plan-rules";
import { readTaskRunFacts } from "./supervisor-facts";
import { selectSupervisorHarness } from "./supervisor-harness";
import type { SupervisorHarnessSelection } from "./supervisor-harness";
import { buildSupervisorPrompt } from "./supervisor-prompt";
import { SupervisorToolbox } from "./supervisor-toolbox";
import { inheritedAssistantFields, runSupervisorTurn } from "./supervisor-turn";
import type { SupervisorBridgeStarter, SupervisorTurnLauncher } from "./supervisor-turn";

/** Collaborators of a supervisor; everything but the workspace has a default. */
export interface PlanSupervisorOptions {
  workspaceDir: string;
  /** Live `[orchestrator]` settings (read on every pass, so edits apply on reload). */
  settings: () => OrchestratorSettings;
  /** Live `[assistant]` view (harness selection, sandbox opt-in, checkouts). */
  assistant?: () => AssistantWorkspaceView;
  /** Worker harness chain, priority first. */
  harnessChain?: () => string[];
  /** Names of harnesses that support the assistant plumbing. */
  supportedHarnesses?: () => string[];
  usageLimits?: AssistantUsageLimits;
  launcher?: SupervisorTurnLauncher;
  startBridge?: SupervisorBridgeStarter;
  /** Reads a pull request's diff for conformance reviews (default: `gh pr diff`). */
  fetchDiff?: DiffFetcher;
  /** Called once for each plan this supervisor sees complete, after its report is written. */
  onPlanCompleted?: (planId: string) => void;
  now?: () => number;
  log?: (message: string) => void;
}

/** Turn-failure kinds the supervisor is called for and must never leave unanswered. */
const ACTIONABLE = new Set([
  "failure",
  "blocked",
  "partial",
  "verify_rejected",
  "escalated",
  CONFORMANCE_GAPS_TRIGGER,
]);

/** Actor recorded on rules-layer events. */
const RULES_ACTOR = "rules";

interface PassContext {
  plans: PlanStore;
  queue: InjectedTaskStore;
  dbPath: string;
}

/** The plan supervisor. */
export class PlanSupervisor {
  private readonly turns = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private passing = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly limitLogged = new Set<string>();
  private readonly assistantView: () => AssistantWorkspaceView;
  private readonly usageLimits: AssistantUsageLimits;

  constructor(private readonly options: PlanSupervisorOptions) {
    this.assistantView = options.assistant ?? workspaceFileView(options.workspaceDir);
    this.usageLimits =
      options.usageLimits ??
      workerUsageLimits(options.workspaceDir, workspaceDbPath(options.workspaceDir), options.now);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private log(message: string): void {
    (this.options.log ?? console.log)(message);
  }

  /** Run a pass now and then every `intervalMs`. */
  start(intervalMs = 5_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  /** Stop passes and kill running turns. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.abort.abort();
  }

  /** Ask for a pass soon (an answer was given, a plan was resumed). */
  kick(): void {
    void this.tick();
  }

  /** Settles when every running turn has ended (tests). */
  async idle(): Promise<void> {
    while (this.turns.size > 0) await Promise.allSettled(this.turns.values());
  }

  /**
   * One pass over every active plan: handle new task events, start turns that
   * are due, and complete plans whose work is done. Overlapping calls are
   * skipped; turns run in the background, one per plan.
   */
  async tick(): Promise<void> {
    if (this.passing) return;
    this.passing = true;
    const dbPath = workspaceDbPath(this.options.workspaceDir);
    const plans = new PlanStore(dbPath);
    const queue = new InjectedTaskStore(dbPath);
    try {
      const context = { plans, queue, dbPath };
      for (const plan of plans.list("active", 200)) {
        try {
          this.passPlan(context, plan);
        } catch (error) {
          this.log(`⚠️  [plans] supervising ${plan.id} failed: ${(error as Error).message}`);
        }
      }
      for (const planId of queue.completeSettledPlans()) this.completed(context, planId);
    } catch (error) {
      this.log(`⚠️  [plans] supervisor pass failed: ${(error as Error).message}`);
    } finally {
      plans.close();
      queue.close();
      this.passing = false;
    }
  }

  private passPlan(context: PassContext, plan: Plan): void {
    const supervision = context.plans.supervision();
    // A paused plan is left alone: no rules, no turns. Its events wait.
    if (supervision.state(plan.id).paused) return;
    this.processEvents(context, plan);
    if (!this.turns.has(plan.id)) this.maybeStartTurn(context, plan);
  }

  private completed(context: PassContext, planId: string): void {
    this.log(`✅ [plans] plan ${planId} completed`);
    context.queue.immediateTransactionOn((db) => resolvePlanBlockedNotification(db, planId));
    try {
      publishPlanReport(this.options.workspaceDir, planId, { now: () => this.now() });
    } catch (error) {
      this.log(`⚠️  [plans] ${planId}: writing the report failed: ${(error as Error).message}`);
    }
    try {
      this.options.onPlanCompleted?.(planId);
    } catch (error) {
      this.log(`⚠️  [plans] completion hook failed: ${(error as Error).message}`);
    }
  }

  // ---- rules layer -------------------------------------------------------

  private processEvents(context: PassContext, plan: Plan): void {
    const { plans } = context;
    const supervision = plans.supervision();
    const events = plans.eventsAfter(plan.id, supervision.state(plan.id).eventCursor);
    if (events.length === 0) return;
    const tasks = plans.tasks(plan.id);
    for (const event of events) {
      if (isPlanTaskEventKind(event.kind)) {
        try {
          this.handleTaskEvent(context, plan, tasks, event);
        } catch (error) {
          this.log(
            `⚠️  [plans] ${plan.id}: handling ${event.kind} failed: ${(error as Error).message}`,
          );
        }
      }
      supervision.setEventCursor(plan.id, event.id);
    }
  }

  /** Epoch ms until which `harness` (or, unpinned, the whole chain) is usage-limited. */
  private limitedUntil(harness?: string): number | null {
    const names = harness
      ? [harness]
      : (this.options.harnessChain ?? (() => workerHarnessChain(this.options.workspaceDir)))();
    if (names.length === 0) return null;
    const untils = names.map((name) => this.usageLimits.limitedUntil(name));
    if (untils.some((until) => until === null)) return null;
    return Math.min(...(untils as number[]));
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

  private handleTaskEvent(
    context: PassContext,
    plan: Plan,
    tasks: readonly PlanTask[],
    event: PlanEvent,
  ): void {
    const { plans, queue, dbPath } = context;
    const taskKey = typeof event.detail.taskKey === "string" ? event.detail.taskKey : undefined;
    const task = tasks.find((entry) => entry.taskKey === taskKey);
    const row = taskKey ? queue.getByTaskKey(taskKey) : null;
    if (!task || !taskKey || !row) return;
    if (event.kind === "task_started") {
      this.closeRuleQuestions(context, plan, taskKey);
      return;
    }
    // The event may be stale: a person already resumed the task, or it moved on.
    if (event.kind === "task_failed" && row.status !== "failed") return;
    const run =
      event.kind === "task_failed" || event.kind === "task_succeeded"
        ? readTaskRunFacts(dbPath, row)
        : undefined;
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
      },
      {
        settings: this.options.settings(),
        now: this.now(),
        limitedUntil: (harness) => this.limitedUntil(harness),
      },
    );
    const prUrl = event.kind === "task_succeeded" ? run?.prUrl : undefined;
    this.applyDecision(context, plan, { task, taskKey, dependents, prUrl }, decision);
  }

  /** Ask for a conformance review of a finished task's pull request (when the setting is on). */
  private requestConformance(
    context: PassContext,
    plan: Plan,
    task: PlanTask,
    taskKey: string,
    prUrl: string,
  ): void {
    if (!this.options.settings().conformanceReview) return;
    context.plans.supervision().addTrigger(
      {
        planId: plan.id,
        kind: CONFORMANCE_REVIEW_TRIGGER,
        taskKey,
        detail: `Review ${task.localId} against its brief: ${prUrl}`,
      },
      this.now(),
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
      plans.appendEvent(plan.id, "task_pr_opened", RULES_ACTOR, { ...base, prUrl }, this.now());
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
        this.now(),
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
          this.now(),
        );
        this.log(`🔁 [plans] ${plan.id}: retrying ${task.localId}: ${decision.retry.reason}`);
      }
    }
    if (decision.blockDependents) {
      this.blockDependents(context, plan, task, dependents, decision.blockDependents.cause);
    }
    if (decision.trigger) {
      plans.supervision().addTrigger(
        {
          planId: plan.id,
          kind: decision.trigger.kind,
          taskKey,
          detail: decision.trigger.detail,
        },
        this.now(),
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
        this.now(),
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
    cause: "failed" | "cancelled",
  ): void {
    if (dependents.length === 0) return;
    const { plans, queue } = context;
    const names = dependents.map((dependent) => dependent.localId);
    const verb = cause === "failed" ? "did not finish" : "was cancelled";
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
      this.now(),
    );
    const question = `Task "${task.title}" (${task.localId}) ${verb}, so ${names.length} dependent task${
      names.length === 1 ? "" : "s"
    } (${names.join(", ")}) cannot start. What should happen?`;
    const options = [`Retry ${task.localId}`, "Run the dependents without it", "Cancel the plan"];
    this.askQuestion(context, plan, {
      question,
      options,
      taskKey: task.taskKey,
      askedBy: RULES_ACTOR,
    });
    queue.immediateTransactionOn((db) =>
      notifyPlanBlocked(db, this.notified(plan), question, this.options.now),
    );
  }

  private closeRuleQuestions(context: PassContext, plan: Plan, taskKey: string): void {
    const closed = context.plans
      .supervision()
      .closeRuleQuestions(plan.id, taskKey, "The task started again.", this.now());
    if (closed.length === 0) return;
    context.queue.immediateTransactionOn((db) => {
      for (const question of closed) resolvePlanQuestionNotification(db, question.id);
    });
  }

  // ---- questions ---------------------------------------------------------

  private notified(plan: Pick<Plan, "id" | "title">) {
    const base = dashboardUrlFor(this.options.workspaceDir);
    return {
      id: plan.id,
      title: plan.title,
      ...(base
        ? { url: `${base.replace(/\/+$/, "")}/#/plans/${encodeURIComponent(plan.id)}` }
        : {}),
    };
  }

  /** Record a question (no duplicate of an open one) and notify. */
  private askQuestion(
    context: PassContext,
    plan: Plan,
    input: { question: string; options?: string[]; taskKey?: string; askedBy: string },
  ): void {
    const { plans, queue } = context;
    const added = plans.supervision().addQuestion({ planId: plan.id, ...input }, this.now());
    if (!added.created) return;
    plans.appendEvent(
      plan.id,
      "question_asked",
      input.askedBy,
      {
        questionId: added.question.id,
        question: input.question,
      },
      this.now(),
    );
    queue.immediateTransactionOn((db) =>
      notifyPlanQuestion(db, this.notified(plan), added.question, this.options.now),
    );
  }

  /** The toolbox's questions arrive without a pass context: notify on a fresh connection. */
  private notifyToolboxQuestion(plan: Plan, question: PlanQuestion): void {
    const queue = new InjectedTaskStore(workspaceDbPath(this.options.workspaceDir));
    try {
      queue.immediateTransactionOn((db) =>
        notifyPlanQuestion(db, this.notified(plan), question, this.options.now),
      );
    } finally {
      queue.close();
    }
  }

  // ---- supervisor turns --------------------------------------------------

  private selection(): SupervisorHarnessSelection {
    const view = this.assistantView();
    return selectSupervisorHarness(
      this.options.settings(),
      view.settings,
      (this.options.harnessChain ?? (() => workerHarnessChain(this.options.workspaceDir)))(),
      this.options.supportedHarnesses?.(),
    );
  }

  private maybeStartTurn(context: PassContext, plan: Plan): void {
    const { plans } = context;
    const supervision = plans.supervision();
    const pending = supervision.pendingTriggers(plan.id);
    const settings = this.options.settings();
    let reviews = pending.filter((trigger) => trigger.kind === CONFORMANCE_REVIEW_TRIGGER);
    if (reviews.length > 0 && !settings.conformanceReview) {
      // Turned off since the task finished: nothing to review.
      supervision.markTriggersHandled(
        reviews.map((trigger) => trigger.id),
        this.now(),
      );
      reviews = [];
    }
    const triggers = pending.filter((trigger) => trigger.kind !== CONFORMANCE_REVIEW_TRIGGER);
    if (triggers.length === 0 && reviews.length === 0) return;
    const selection = this.selection();
    if (!selection.enabled) {
      this.askQuestion(context, plan, {
        question: `The supervisor cannot run a turn: ${selection.reason}`,
        askedBy: RULES_ACTOR,
      });
      supervision.markTriggersHandled(
        [...reviews, ...triggers].map((trigger) => trigger.id),
        this.now(),
      );
      return;
    }
    // Wait out a usage limit: the triggers stay pending and nothing is spent.
    const limited = this.usageLimits.limitedUntil(selection.harness.name);
    if (limited !== null) {
      if (!this.limitLogged.has(plan.id)) {
        this.limitLogged.add(plan.id);
        plans.appendEvent(
          plan.id,
          "supervisor_waiting",
          "supervisor",
          {
            reason: `${selection.harness.displayName} is usage-limited until ${new Date(limited).toISOString()}`,
            until: limited,
          },
          this.now(),
        );
      }
      return;
    }
    this.limitLogged.delete(plan.id);
    // Reviews go first: their verdicts may add triggers the next turn handles.
    const runnable = reviews.length > 0 ? [] : this.applyCaps(context, plan, triggers, settings);
    if (reviews.length === 0 && runnable.length === 0) return;
    const turn = (async () => {
      try {
        if (reviews.length > 0) await this.executeReviews(plan, reviews, selection);
        else await this.executeTurn(plan, runnable, selection);
      } catch (error) {
        this.log(`⚠️  [plans] ${plan.id}: supervisor turn failed: ${(error as Error).message}`);
      } finally {
        this.turns.delete(plan.id);
      }
    })();
    this.turns.set(plan.id, turn);
  }

  /**
   * Triggers a turn may handle. A trigger past the plan's or its task's turn
   * cap is dropped and becomes a question instead.
   */
  private applyCaps(
    context: PassContext,
    plan: Plan,
    triggers: readonly PlanTrigger[],
    settings: OrchestratorSettings,
  ): PlanTrigger[] {
    const { plans } = context;
    const supervision = plans.supervision();
    const used = supervision.state(plan.id).turnCount;
    const keep: PlanTrigger[] = [];
    for (const trigger of triggers) {
      const taskTurns = trigger.taskKey
        ? plans.countEvents(plan.id, "supervisor_turn", trigger.taskKey)
        : 0;
      const planCapped = used >= settings.maxSupervisorTurns;
      const taskCapped = trigger.taskKey !== undefined && taskTurns >= settings.maxTurnsPerTask;
      if (!planCapped && !taskCapped) {
        keep.push(trigger);
        continue;
      }
      const limit = planCapped
        ? `the plan's limit of ${settings.maxSupervisorTurns} supervisor turns`
        : `the task's limit of ${settings.maxTurnsPerTask} supervisor turns`;
      this.askQuestion(context, plan, {
        question:
          `The supervisor reached ${limit} (set in [orchestrator]) and will not act again on its ` +
          `own. ${trigger.detail}\nWhat should happen?`,
        ...(trigger.taskKey ? { taskKey: trigger.taskKey } : {}),
        askedBy: RULES_ACTOR,
      });
      plans.appendEvent(
        plan.id,
        "supervisor_capped",
        RULES_ACTOR,
        {
          ...(trigger.taskKey ? { taskKey: trigger.taskKey } : {}),
          reason: `reached ${limit}; asked a question instead`,
        },
        this.now(),
      );
      supervision.markTriggersHandled([trigger.id], this.now());
    }
    return keep;
  }

  private async executeReviews(
    plan: Plan,
    reviews: readonly PlanTrigger[],
    selection: Extract<SupervisorHarnessSelection, { enabled: true }>,
  ): Promise<void> {
    const view = this.assistantView();
    await runConformanceReviews({
      workspaceDir: this.options.workspaceDir,
      plan,
      triggers: reviews,
      harness: selection.harness,
      ownHarness: selection.ownHarness,
      assistant: view,
      fetchDiff: this.options.fetchDiff ?? fetchPrDiffWithGh,
      ...(this.options.launcher ? { launcher: this.options.launcher } : {}),
      ...(this.options.startBridge ? { startBridge: this.options.startBridge } : {}),
      signal: this.abort.signal,
      now: () => this.now(),
      onUsageLimit: (error) => this.recordLimit(selection.harness.name, error),
      log: (message) => this.log(message),
    });
  }

  private async executeTurn(
    plan: Plan,
    triggers: readonly PlanTrigger[],
    selection: Extract<SupervisorHarnessSelection, { enabled: true }>,
  ): Promise<void> {
    const dbPath = workspaceDbPath(this.options.workspaceDir);
    const plans = new PlanStore(dbPath);
    const queue = new InjectedTaskStore(dbPath);
    try {
      const supervision = plans.supervision();
      const settings = this.options.settings();
      const number = supervision.incrementTurns(plan.id);
      const toolbox = new SupervisorToolbox({
        workspaceDir: this.options.workspaceDir,
        planId: plan.id,
        onQuestion: (question) => this.notifyToolboxQuestion(plan, question),
        ...(this.options.now ? { now: this.options.now } : {}),
      });
      const tasks = plans.tasks(plan.id);
      const view = this.assistantView();
      const prompt = buildSupervisorPrompt(
        gatherBriefing({
          workspaceDir: this.options.workspaceDir,
          plan: plans.get(plan.id) ?? plan,
          tasks,
          queue,
          triggers,
          questions: supervision.questions(plan.id).slice(-10),
          turn: { number, max: settings.maxSupervisorTurns },
        }),
      );
      const result = await runSupervisorTurn({
        workspaceDir: this.options.workspaceDir,
        planId: plan.id,
        harness: selection.harness,
        prompt,
        toolbox,
        checkoutPaths: view.checkoutPaths,
        ...inheritedAssistantFields(view.settings, selection.ownHarness),
        ...(this.options.launcher ? { launcher: this.options.launcher } : {}),
        ...(this.options.startBridge ? { startBridge: this.options.startBridge } : {}),
        signal: this.abort.signal,
      });
      const context = { plans, queue, dbPath };
      if (!result.ok && "usageLimit" in result) {
        this.recordLimit(selection.harness.name, result.usageLimit);
        supervision.incrementTurns(plan.id, -1);
        plans.appendEvent(
          plan.id,
          "supervisor_waiting",
          "supervisor",
          {
            reason:
              "the harness hit its usage limit during the turn; it will run again after the window",
          },
          this.now(),
        );
        return;
      }
      if (this.abort.signal.aborted) {
        // The worker is stopping and killed the turn: it did not finish, so it
        // costs nothing and its triggers stay pending for the next worker.
        supervision.incrementTurns(plan.id, -1);
        return;
      }
      const taskKeys = [...new Set(triggers.flatMap((t) => (t.taskKey ? [t.taskKey] : [])))];
      for (const taskKey of taskKeys) {
        const localId = tasks.find((task) => task.taskKey === taskKey)?.localId;
        plans.appendEvent(
          plan.id,
          "supervisor_turn",
          "supervisor",
          {
            turn: number,
            taskKey,
            ...(localId ? { localId } : {}),
            triggers: triggers.filter((t) => t.taskKey === taskKey).map((t) => t.kind),
          },
          this.now(),
        );
      }
      if (taskKeys.length === 0) {
        plans.appendEvent(
          plan.id,
          "supervisor_turn",
          "supervisor",
          {
            turn: number,
            triggers: triggers.map((t) => t.kind),
          },
          this.now(),
        );
      }
      supervision.markTriggersHandled(
        triggers.map((t) => t.id),
        this.now(),
      );
      if (!result.ok) {
        plans.appendEvent(
          plan.id,
          "supervisor_turn_failed",
          "supervisor",
          { reason: result.error },
          this.now(),
        );
        this.askQuestion(context, plan, {
          question: `A supervisor turn failed: ${result.error}\nWhat should happen?`,
          askedBy: RULES_ACTOR,
        });
        return;
      }
      plans.appendEvent(
        plan.id,
        "supervisor_turn_done",
        "supervisor",
        {
          turn: number,
          applied: toolbox.applied,
          asked: toolbox.asked,
          refused: toolbox.refused,
          ...(result.summary ? { reason: result.summary } : {}),
        },
        this.now(),
      );
      this.guardSilentTurn(context, plan, triggers, toolbox, result.summary);
    } finally {
      plans.close();
      queue.close();
    }
  }

  /** A turn that did nothing about a failure must not leave the plan silently stuck. */
  private guardSilentTurn(
    context: PassContext,
    plan: Plan,
    triggers: readonly PlanTrigger[],
    toolbox: SupervisorToolbox,
    summary: string,
  ): void {
    if (toolbox.applied + toolbox.asked + toolbox.refused > 0) return;
    for (const trigger of triggers) {
      if (!ACTIONABLE.has(trigger.kind)) continue;
      this.askQuestion(context, plan, {
        question:
          `The supervisor looked at this and changed nothing${summary ? ` ("${summary}")` : ""}. ` +
          `${trigger.detail}\nWhat should happen?`,
        ...(trigger.taskKey ? { taskKey: trigger.taskKey } : {}),
        askedBy: RULES_ACTOR,
      });
    }
  }

  private recordLimit(harness: string, error: UsageLimitError): void {
    try {
      this.usageLimits.record(harness, error);
    } catch (recordError) {
      this.log(`⚠️  [plans] could not record the usage limit: ${(recordError as Error).message}`);
    }
  }
}
