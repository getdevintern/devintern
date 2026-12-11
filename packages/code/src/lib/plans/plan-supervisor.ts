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
 * Limits: at most `max_supervisor_turns` turns per plan (by default sized to
 * the plan) and `max_turns_per_task` per task (past a cap it asks instead of
 * acting); turns a person started are charged to neither (`turn-charges.ts`)
 * and have their own ceiling; no turn while the plan is paused or the supervisor's harness is usage-limited;
 * turns are serialized per plan.
 */

import { UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";

import { workerHarnessChain, workspaceFileView } from "../assistant/selection";
import type { AssistantWorkspaceView } from "../assistant/selection";
import { workerUsageLimits } from "../assistant/usage-limits";
import type { AssistantUsageLimits } from "../assistant/usage-limits";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { PlanInstruction, PlanQuestion, PlanTrigger } from "../state/plan-supervision";
import { PlanStore } from "../state/plans";
import type { Plan } from "../state/plans";
import {
  effectiveMaxSupervisorTurns,
  MAX_PERSON_SUPERVISOR_TURNS,
} from "../workspace/config-orchestrator";
import type { OrchestratorSettings } from "../workspace/config-types";
import { dashboardUrlFor } from "../worker/service-report";
import { workspaceDbPath } from "../workspace/paths";
import { CONFORMANCE_GAPS_TRIGGER, createGhDiffFetcher, createGhHeadFetcher } from "./conformance";
import type { DiffFetcher, HeadFetcher } from "./conformance";
import { INTERFACE_MISMATCH_TRIGGER, pairKey } from "./interface-check";
import { pendingPlanWork, runPlanReviews } from "./review-batch";
import { publishPlanReport } from "./plan-report";
import { gatherBriefing } from "./supervisor-briefing";
import { PlanEventRules, RULES_ACTOR } from "./plan-event-rules";
import type { PassContext } from "./plan-event-rules";
import { notifyPlanQuestion, resolvePlanBlockedNotification } from "./plan-notifications";
import { replyText, settleInstructions } from "./supervisor-instructions";
import { describeTurn } from "./supervisor-state";
import { selectSupervisorHarness } from "./supervisor-harness";
import type { SupervisorHarnessSelection } from "./supervisor-harness";
import { buildSupervisorPrompt } from "./supervisor-prompt";
import { SupervisorToolbox } from "./supervisor-toolbox";
import { inheritedAssistantFields, runSupervisorTurn } from "./supervisor-turn";
import { isChargedTurn, isPersonTrigger } from "./turn-charges";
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
  /** Reads a pull request's head commit for paired reviews (default: `gh pr view`). */
  fetchHead?: HeadFetcher;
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
  INTERFACE_MISMATCH_TRIGGER,
]);

/** What makes a question about an interface mismatch one a person can accept. */
function mismatchAcceptance({ kind, pair }: PlanTrigger) {
  return kind === INTERFACE_MISMATCH_TRIGGER && pair ? { acceptance: {}, pair } : {};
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
  private readonly rules: PlanEventRules;

  constructor(private readonly options: PlanSupervisorOptions) {
    this.rules = new PlanEventRules({
      settings: () => this.options.settings(),
      now: () => this.now(),
      log: (message) => this.log(message),
      limitedUntil: (harness) => this.limitedUntil(harness),
      askQuestion: (context, plan, input) => this.askQuestion(context, plan, input),
      notified: (plan) => this.notified(plan),
    });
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
    this.clearLeftoverTurns();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  /** A turn marker left by a worker that died mid-turn would show a turn that is not running. */
  private clearLeftoverTurns(): void {
    const plans = new PlanStore(workspaceDbPath(this.options.workspaceDir));
    try {
      plans.supervision().clearTurnRunning();
    } catch (error) {
      this.log(`⚠️  [plans] could not clear turn markers: ${(error as Error).message}`);
    } finally {
      plans.close();
    }
  }

  /** Show or hide the "a turn is running" state of a plan (a fresh connection: turns outlive a pass). */
  private setTurnRunning(planId: string, label: string | null): void {
    const plans = new PlanStore(workspaceDbPath(this.options.workspaceDir));
    try {
      const supervision = plans.supervision();
      if (label === null) supervision.clearTurnRunning(planId);
      else supervision.markTurnRunning(planId, label, this.now());
    } catch (error) {
      this.log(`⚠️  [plans] could not record the running turn: ${(error as Error).message}`);
    } finally {
      plans.close();
    }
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
    this.rules.processEvents(context, plan);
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
    input: {
      question: string;
      options?: string[];
      taskKey?: string;
      askedBy: string;
      acceptance?: PlanQuestion["acceptance"];
      /** The tasks whose interface mismatch the question is about. */
      pair?: [string, string];
    },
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
        ...(input.pair ? { pair: input.pair } : {}),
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
    const supervision = context.plans.supervision();
    const settings = this.options.settings();
    const { reviews, triggers } = pendingPlanWork(context.plans, plan.id, {
      reviewsEnabled: settings.conformanceReview,
      now: this.now(),
    });
    const instructions = supervision.pendingInstructions(plan.id);
    if (triggers.length + reviews.length + instructions.length === 0) return;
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
      settleInstructions(context.plans, plan.id, instructions, `no turn ran: ${selection.reason}`, {
        now: this.now(),
      });
      return;
    }
    if (this.waitingOutLimit(context, plan, selection.harness)) return;
    // Reviews go first: their verdicts may add triggers the next turn handles.
    const { runnable, heard } =
      reviews.length > 0
        ? { runnable: [], heard: [] }
        : this.capPersonTurns(context, plan, {
            runnable: this.applyCaps(context, plan, triggers, settings),
            heard: this.capInstructions(context, plan, instructions),
          });
    if (reviews.length === 0 && runnable.length === 0 && heard.length === 0) return;
    const label =
      reviews.length > 0
        ? `${reviews.length} review(s)`
        : describeTurn({
            triggers: runnable,
            instructions: heard,
            tasks: context.plans.tasks(plan.id),
          });
    this.setTurnRunning(plan.id, label);
    const turn = (async () => {
      try {
        if (reviews.length > 0) await this.executeReviews(plan, reviews, selection);
        else await this.executeTurn(plan, { triggers: runnable, instructions: heard }, selection);
      } catch (error) {
        this.log(`⚠️  [plans] ${plan.id}: supervisor turn failed: ${(error as Error).message}`);
        this.settleAfterCrash(plan.id, heard, (error as Error).message);
      } finally {
        this.turns.delete(plan.id);
        this.setTurnRunning(plan.id, null);
      }
    })();
    this.turns.set(plan.id, turn);
  }

  /**
   * A turn that threw never reached its own settle: close out the instructions
   * it was handling (still unhandled, and the worker not stopping) so the next
   * pass does not rerun a turn for each of them until the turn cap.
   */
  private settleAfterCrash(
    planId: string,
    instructions: readonly PlanInstruction[],
    message: string,
  ): void {
    if (instructions.length === 0 || this.abort.signal.aborted) return;
    let plans: PlanStore | undefined;
    try {
      plans = new PlanStore(workspaceDbPath(this.options.workspaceDir));
      const open = new Set(
        plans
          .supervision()
          .pendingInstructions(planId)
          .map((instruction) => instruction.id),
      );
      settleInstructions(
        plans,
        planId,
        instructions.filter((instruction) => open.has(instruction.id)),
        `The turn failed: ${message}`,
        { now: this.now() },
      );
    } catch (settleError) {
      this.log(
        `⚠️  [plans] ${planId}: could not settle instructions: ${(settleError as Error).message}`,
      );
    } finally {
      plans?.close();
    }
  }

  /** Wait out a usage limit: the work stays pending and nothing is spent. */
  private waitingOutLimit(context: PassContext, plan: Plan, harness: AgentHarness): boolean {
    const limited = this.usageLimits.limitedUntil(harness.name);
    if (limited === null) {
      this.limitLogged.delete(plan.id);
      return false;
    }
    if (!this.limitLogged.has(plan.id)) {
      this.limitLogged.add(plan.id);
      context.plans.appendEvent(
        plan.id,
        "supervisor_waiting",
        "supervisor",
        {
          reason: `${harness.displayName} is usage-limited until ${new Date(limited).toISOString()}`,
          until: limited,
        },
        this.now(),
      );
    }
    return true;
  }

  /** The turn cap in force for the plan, which grows with its tasks. */
  private planCap(plans: PlanStore, planId: string): number {
    return effectiveMaxSupervisorTurns(this.options.settings(), plans.tasks(planId).length);
  }

  /**
   * Instructions a turn may handle. They are the person's own, so only
   * `max_supervisor_turns = 0` ("always ask") turns one into a question.
   */
  private capInstructions(
    context: PassContext,
    plan: Plan,
    instructions: readonly PlanInstruction[],
  ): PlanInstruction[] {
    if (instructions.length === 0 || this.planCap(context.plans, plan.id) > 0) {
      return [...instructions];
    }
    const reason = "the plan's limit of 0 supervisor turns (set in [orchestrator]) is used up";
    for (const instruction of instructions) {
      this.askQuestion(context, plan, {
        question:
          `${instruction.actor} instructed the supervisor, but ${reason}, so it will not act on its ` +
          `own.\nInstruction: ${instruction.message}\nWhat should happen?`,
        askedBy: RULES_ACTOR,
      });
    }
    settleInstructions(
      context.plans,
      plan.id,
      instructions,
      `not run: ${reason}; asked a question`,
      {
        now: this.now(),
        event: "supervisor_capped",
      },
    );
    return [];
  }

  /**
   * Triggers a turn may handle. A trigger past the plan's or its task's turn
   * cap is dropped and becomes a question instead. A person's answer is only
   * held back by a plan cap of 0.
   */
  private applyCaps(
    context: PassContext,
    plan: Plan,
    triggers: readonly PlanTrigger[],
    settings: OrchestratorSettings,
  ): PlanTrigger[] {
    const { plans } = context;
    const supervision = plans.supervision();
    const state = supervision.state(plan.id);
    const used = state.turnCount - state.personTurnCount;
    const max = this.planCap(plans, plan.id);
    const turns = plans.eventsOfKind(plan.id, "supervisor_turn").filter(isChargedTurn);
    const keep: PlanTrigger[] = [];
    for (const trigger of triggers) {
      const person = isPersonTrigger(trigger);
      const taskTurns = turns.filter((turn) => turn.detail.taskKey === trigger.taskKey).length;
      const planCapped = max === 0 || (!person && used >= max);
      const taskCapped =
        !person && trigger.taskKey !== undefined && taskTurns >= settings.maxTurnsPerTask;
      if (!planCapped && !taskCapped) {
        keep.push(trigger);
        continue;
      }
      const limit = planCapped
        ? `the plan's limit of ${max} supervisor turns`
        : `the task's limit of ${settings.maxTurnsPerTask} supervisor turns`;
      this.askQuestion(context, plan, {
        question:
          `The supervisor reached ${limit} (set in [orchestrator]) and will not act again on its ` +
          `own. ${trigger.detail}\nWhat should happen?`,
        ...(trigger.taskKey ? { taskKey: trigger.taskKey } : {}),
        ...(trigger.kind === CONFORMANCE_GAPS_TRIGGER ? { acceptance: {} } : {}),
        ...mismatchAcceptance(trigger),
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

  /**
   * The ceiling on turns a person starts, against abuse (an agent answering or
   * instructing in a loop). Past it their input is closed with the reason on
   * the timeline; asking another question would only invite the next round.
   */
  private capPersonTurns(
    context: PassContext,
    plan: Plan,
    work: { runnable: PlanTrigger[]; heard: PlanInstruction[] },
  ): { runnable: PlanTrigger[]; heard: PlanInstruction[] } {
    const { runnable, heard } = work;
    const supervision = context.plans.supervision();
    if (
      runnable.length + heard.length === 0 ||
      !runnable.every(isPersonTrigger) ||
      supervision.state(plan.id).personTurnCount < MAX_PERSON_SUPERVISOR_TURNS
    ) {
      return work;
    }
    const reason = `the plan's limit of ${MAX_PERSON_SUPERVISOR_TURNS} person-initiated turns is used up`;
    context.plans.appendEvent(plan.id, "supervisor_capped", RULES_ACTOR, { reason }, this.now());
    supervision.markTriggersHandled(
      runnable.map((trigger) => trigger.id),
      this.now(),
    );
    settleInstructions(context.plans, plan.id, heard, `not run: ${reason}`, { now: this.now() });
    return { runnable: [], heard: [] };
  }

  private async executeReviews(
    plan: Plan,
    reviews: readonly PlanTrigger[],
    selection: Extract<SupervisorHarnessSelection, { enabled: true }>,
  ): Promise<void> {
    const view = this.assistantView();
    const { workspaceDir } = this.options;
    await runPlanReviews({
      workspaceDir: this.options.workspaceDir,
      plan,
      triggers: reviews,
      harness: selection.harness,
      ownHarness: selection.ownHarness,
      assistant: view,
      fetchDiff: this.options.fetchDiff ?? createGhDiffFetcher(workspaceDir),
      fetchHead: this.options.fetchHead ?? createGhHeadFetcher(workspaceDir),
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
    work: { triggers: readonly PlanTrigger[]; instructions: readonly PlanInstruction[] },
    selection: Extract<SupervisorHarnessSelection, { enabled: true }>,
  ): Promise<void> {
    const { triggers, instructions } = work;
    const dbPath = workspaceDbPath(this.options.workspaceDir);
    const plans = new PlanStore(dbPath);
    const queue = new InjectedTaskStore(dbPath);
    try {
      const supervision = plans.supervision();
      const charged = !triggers.every(isPersonTrigger);
      const number = supervision.incrementTurns(plan.id, 1, !charged);
      const gaps = triggers.filter((trigger) => trigger.kind === CONFORMANCE_GAPS_TRIGGER);
      const toolbox = new SupervisorToolbox({
        workspaceDir: this.options.workspaceDir,
        planId: plan.id,
        settings: this.options.settings(),
        personRequested: triggers.length === 0 && instructions.length > 0,
        gaps: {
          taskKeys: new Set(gaps.flatMap((t) => (t.taskKey ? [t.taskKey] : []))),
          only: gaps.length > 0 && gaps.length === triggers.length && instructions.length === 0,
        },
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
          instructions,
          questions: supervision.questions(plan.id).slice(-10),
          turn: {
            used: number - supervision.state(plan.id).personTurnCount,
            max: this.planCap(plans, plan.id),
          },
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
        const until = this.recordLimit(selection.harness.name, result.usageLimit);
        supervision.incrementTurns(plan.id, -1, !charged);
        plans.appendEvent(
          plan.id,
          "supervisor_waiting",
          "supervisor",
          {
            reason:
              "the harness hit its usage limit during the turn; it will run again after the window",
            ...(until !== undefined ? { until } : {}),
          },
          this.now(),
        );
        return;
      }
      if (this.abort.signal.aborted) {
        // The worker is stopping and killed the turn: it did not finish, so it
        // costs nothing and its triggers stay pending for the next worker.
        supervision.incrementTurns(plan.id, -1, !charged);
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
            charged,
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
            charged,
            triggers: [...triggers.map((t) => t.kind), ...instructions.map(() => "instruction")],
          },
          this.now(),
        );
      }
      supervision.markTriggersHandled(
        triggers.map((t) => t.id),
        this.now(),
      );
      if (!result.ok) {
        settleInstructions(plans, plan.id, instructions, `The turn failed: ${result.error}`, {
          now: this.now(),
        });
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
      const counts = { applied: toolbox.applied, asked: toolbox.asked, refused: toolbox.refused };
      settleInstructions(plans, plan.id, instructions, replyText(result.summary, counts), {
        now: this.now(),
        counts,
      });
      this.guardSilentTurn(context, plan, work, toolbox, result.summary);
    } finally {
      plans.close();
      queue.close();
    }
  }

  /** A turn that did nothing about a failure must not leave the plan silently stuck. */
  private guardSilentTurn(
    context: PassContext,
    plan: Plan,
    work: { triggers: readonly PlanTrigger[]; instructions: readonly PlanInstruction[] },
    toolbox: SupervisorToolbox,
    summary: string,
  ): void {
    if (toolbox.applied + toolbox.asked + toolbox.refused > 0) return;
    const { triggers, instructions } = work;
    const { accepted } = toolbox;
    // Accepting a verdict answers an instruction and that task's gaps, nothing else.
    for (const instruction of accepted.size > 0 ? [] : instructions) {
      this.askQuestion(context, plan, {
        question:
          `The supervisor did not act on ${instruction.actor}'s instruction${summary ? ` ("${summary}")` : ""}.\n` +
          `Instruction: ${instruction.message}\nWhat should happen?`,
        acceptance: {},
        askedBy: RULES_ACTOR,
      });
    }
    for (const trigger of triggers) {
      if (!ACTIONABLE.has(trigger.kind)) continue;
      const gapsAccepted =
        trigger.kind === CONFORMANCE_GAPS_TRIGGER && accepted.has(trigger.taskKey ?? "");
      const mismatchAccepted =
        trigger.kind === INTERFACE_MISMATCH_TRIGGER &&
        trigger.pair !== undefined &&
        accepted.has(pairKey(trigger.pair));
      if (gapsAccepted || mismatchAccepted) continue;
      this.askQuestion(context, plan, {
        question:
          `The supervisor looked at this and changed nothing${summary ? ` ("${summary}")` : ""}. ` +
          `${trigger.detail}\nWhat should happen?`,
        ...(trigger.taskKey ? { taskKey: trigger.taskKey } : {}),
        acceptance: {},
        ...mismatchAcceptance(trigger),
        askedBy: RULES_ACTOR,
      });
    }
  }

  /** Record a usage limit a turn hit; returns when the harness is usable again. */
  private recordLimit(harness: string, error: UsageLimitError): number | undefined {
    try {
      return this.usageLimits.record(harness, error);
    } catch (recordError) {
      this.log(`⚠️  [plans] could not record the usage limit: ${(recordError as Error).message}`);
      return undefined;
    }
  }
}
