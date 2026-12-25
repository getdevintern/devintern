/**
 * What a supervisor turn may do to its plan, applied directly and recorded as
 * plan events with the reason: retry a failed task, amend a pending task's
 * brief, add a dependency, append a small fix-up task, amend the contract, or
 * accept a conformance verdict or a delivered partial result as needing no change.
 *
 * Everything else is refused and becomes an open question for a person: a
 * tool outside this set (cancelling a running task, changing config, closing
 * or merging PRs) and any task outside the plan. `ask_question` is the one
 * tool that always works, and the answer to "whenever unsure".
 */

import { latestInterfaceVerdicts, pairKey } from "./interface-check";
import { unlinkSync } from "fs";

import { resolveDependencyMode } from "../dependencies/gate";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import { PlanStore } from "../state/plans";
import type { Plan, PlanTask } from "../state/plans";
import type { PlanQuestion } from "../state/plan-supervision";
import type { OrchestratorSettings } from "../workspace/config-types";
import { interruptedChildStillRunning } from "../workspace/injected-recovery";
import { enqueueInjectedTask, InjectedTaskDependencyError } from "../workspace/injected-enqueue";
import { workspaceDbPath } from "../workspace/paths";
import { InjectedTaskEditError, updateInjectedTask } from "../workspace/task-update";
import { planTaskIdempotencyKey } from "./enqueue-plan";
import { CONFORMANCE_VERDICT_EVENT, parseStoredVerdict } from "./conformance";
import { queueRechecks } from "./conformance-recheck";
import { composeTaskBody } from "./plan-brief";
import { deliveredPartial, namesPullRequest, readTaskRunFacts } from "./supervisor-facts";
import { loadPlanPolicy } from "./plan-policy";
import type { PlanPolicy } from "./plan-policy";
import { checkRecommendation } from "./question-recommendation";
import type { RecommendationInput } from "./question-recommendation";
import { findPlanCycle, planTaskAgent } from "./plan-validation";
import { isSupervisorTool, SUPERVISOR_TOOL_SCHEMAS } from "./supervisor-tool-schemas";
import type { SupervisorToolName } from "./supervisor-tool-schemas";
import { addedTaskUsage } from "./turn-charges";

/** Result of one tool call. */
export type ToolOutcome =
  | { ok: true; message: string; data?: Record<string, unknown> }
  | { ok: false; error: string; refused?: boolean };

/** Collaborators of a toolbox. */
export interface ToolboxOptions {
  workspaceDir: string;
  planId: string;
  /** Called when a question is recorded (the supervisor notifies the person). */
  onQuestion?: (question: PlanQuestion) => void;
  /** Workspace policy override (tests); read from the workspace config otherwise. */
  policy?: PlanPolicy;
  now?: () => number;
  /** A review turn: it only reads the plan, every tool call is declined (no question is raised). */
  readOnly?: boolean;
  /**
   * The added-task cap (unset means the plan-sized default) and whether a
   * contract change queues re-reviews (unset means it does).
   */
  settings?: Partial<Pick<OrchestratorSettings, "maxAddedTasks" | "conformanceReview">>;
  /** The turn is for a person's instructions alone: tasks it adds are theirs, not capped. */
  personRequested?: boolean;
  /** Review gaps this turn is about: a question on one of them can simply be accepted. */
  gaps?: {
    taskKeys: ReadonlySet<string>;
    /** The turn is about nothing else, so a question naming no task is about them too. */
    only: boolean;
  };
  /** Keys of the tasks whose `partial` result this turn is about. */
  partials?: ReadonlySet<string>;
}

/** What {@link SupervisorToolbox.accepted} holds for an accepted partial result. */
export function partialKey(taskKey: string): string {
  return `partial:${taskKey}`;
}

/** Why a tool outside the safe set is not applied. */
export const REFUSAL_REASONS: Record<string, string> = {
  cancel_task: "stopping or withdrawing a task is a decision for a person",
  cancel_plan: "cancelling the plan is a decision for a person",
  change_config: "changing config is a decision for a person",
  update_workspace_config: "changing config is a decision for a person",
  propose_workspace_change: "changing config is a decision for a person",
  propose_automation_prompt_change: "changing an automation's prompt is a decision for a person",
  close_pr: "closing a pull request is a decision for a person",
  merge_pr: "merging a pull request is a decision for a person",
};

class ToolError extends Error {
  constructor(
    message: string,
    readonly refused = false,
  ) {
    super(message);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One plan's supervisor tools. Create one per turn: it counts what the turn did. */
export class SupervisorToolbox {
  /** Actions applied by this toolbox. */
  applied = 0;
  /** Questions it recorded (asked or from refusals). */
  asked = 0;
  /** Calls it refused. */
  refused = 0;
  /**
   * Task keys whose conformance gaps it accepted, pair keys whose interface
   * mismatch it did, and {@link partialKey}s of accepted partial results: a
   * decision, but not a change.
   */
  readonly accepted = new Set<string>();
  private readonly actor: string;

  constructor(private readonly options: ToolboxOptions) {
    this.actor = `supervisor:${options.planId}`;
  }

  /** Whether the turn may only read. */
  get readOnly(): boolean {
    return this.options.readOnly === true;
  }

  /** The plan this toolbox acts on. */
  get planId(): string {
    return this.options.planId;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * Apply one tool call. Unknown or forbidden tools, malformed arguments and
   * tasks outside the plan never throw: they come back as `ok: false`, and the
   * first two kinds of refusal also become a question.
   */
  call(name: string, args: unknown): ToolOutcome {
    if (this.options.readOnly) {
      return { ok: false, error: "this turn only reviews: it has no tools that change the plan" };
    }
    if (!isSupervisorTool(name)) {
      return this.refuse(name, args, REFUSAL_REASONS[name] ?? "it is not one of the plan tools");
    }
    const parsed = SUPERVISOR_TOOL_SCHEMAS[name].safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: `invalid arguments for ${name}: ${parsed.error.message}` };
    }
    try {
      const outcome = this.dispatch(name, parsed.data as never);
      if (outcome.ok && name !== "ask_question" && name !== "accept_verdict") this.applied += 1;
      return outcome;
    } catch (error) {
      if (error instanceof ToolError && error.refused)
        return this.refuse(name, args, error.message);
      return { ok: false, error: errorMessage(error) };
    }
  }

  private dispatch(name: SupervisorToolName, input: never): ToolOutcome {
    switch (name) {
      case "retry_task":
        return this.retryTask(input);
      case "update_task":
        return this.updateTask(input);
      case "add_plan_dependency":
        return this.addDependency(input);
      case "add_plan_task":
        return this.addTask(input);
      case "amend_contract":
        return this.amendContract(input);
      case "accept_verdict":
        return this.acceptVerdict(input);
      case "ask_question":
        return this.askQuestion(input);
    }
  }

  /** Refuse a call and turn it into a question for a person. */
  private refuse(name: string, args: unknown, why: string): ToolOutcome {
    this.refused += 1;
    const subject = summarizeArgs(args);
    const { question } = this.recordQuestion({
      question:
        `The supervisor wanted to call \`${name}\`${subject ? ` (${subject})` : ""}, which it may not do ` +
        `on its own: ${why}. What should happen?`,
      options: ["Go ahead, I will do it", "Leave it as it is"],
    });
    this.withPlans((plans) =>
      plans.appendEvent(
        this.options.planId,
        "action_refused",
        this.actor,
        { tool: name, reason: why, questionId: question.id },
        this.now(),
      ),
    );
    return {
      ok: false,
      refused: true,
      error: `${name} was refused (${why}); a question was raised for a person instead.`,
    };
  }

  private withPlans<T>(fn: (plans: PlanStore) => T): T {
    const plans = new PlanStore(workspaceDbPath(this.options.workspaceDir));
    try {
      return fn(plans);
    } finally {
      plans.close();
    }
  }

  private recordQuestion(input: {
    question: string;
    options?: readonly string[];
    taskKey?: string;
    acceptance?: PlanQuestion["acceptance"];
    recommendation?: PlanQuestion["recommendation"];
  }): { question: PlanQuestion; created: boolean } {
    const result = this.withPlans((plans) => {
      const added = plans
        .supervision()
        .addQuestion({ planId: this.options.planId, askedBy: this.actor, ...input }, this.now());
      if (added.created) {
        plans.appendEvent(
          this.options.planId,
          "question_asked",
          this.actor,
          { questionId: added.question.id, question: input.question },
          this.now(),
        );
      }
      return added;
    });
    if (result.created) {
      this.asked += 1;
      this.options.onQuestion?.(result.question);
    }
    return result;
  }

  /** The active plan and its tasks. */
  private loadPlan(plans: PlanStore): { plan: Plan; tasks: PlanTask[] } {
    const plan = plans.get(this.options.planId);
    if (!plan) throw new ToolError(`plan ${this.options.planId} not found`);
    if (plan.status !== "active") {
      throw new ToolError(`plan ${plan.id} is ${plan.status}, so it cannot be changed`);
    }
    return { plan, tasks: plans.tasks(plan.id) };
  }

  /** A plan task by localId or task key; a task outside the plan is a refusal. */
  private resolveTask(tasks: readonly PlanTask[], ref: string): PlanTask & { taskKey: string } {
    const found = tasks.find((task) => task.localId === ref || task.taskKey === ref);
    if (!found?.taskKey) {
      throw new ToolError(`"${ref}" is not a task of plan ${this.options.planId}`, true);
    }
    return found as PlanTask & { taskKey: string };
  }

  private event(plans: PlanStore, kind: string, detail: Record<string, unknown>): void {
    plans.appendEvent(this.options.planId, kind, this.actor, detail, this.now());
  }

  private retryTask(input: { task: string; reason: string }): ToolOutcome {
    const queue = new InjectedTaskStore(workspaceDbPath(this.options.workspaceDir));
    try {
      return this.withPlans((plans) => {
        const { tasks } = this.loadPlan(plans);
        const task = this.resolveTask(tasks, input.task);
        const row = queue.getByTaskKey(task.taskKey);
        if (row?.status !== "failed") {
          throw new ToolError(
            `${task.localId} is ${row?.status ?? "gone"}; only a failed task can be retried ` +
              "(add_plan_task appends a fix-up for finished work)",
          );
        }
        if (interruptedChildStillRunning(row)) {
          throw new ToolError(`${task.localId}'s earlier attempt is still running; try later`);
        }
        if (!queue.requeueSettled(task.taskKey)) {
          throw new ToolError(`${task.localId} moved on; reload the plan`);
        }
        this.event(plans, "supervisor_retry", {
          taskKey: task.taskKey,
          localId: task.localId,
          reason: input.reason,
        });
        return { ok: true as const, message: `${task.localId} was re-queued` };
      });
    } finally {
      queue.close();
    }
  }

  private editPending(
    queue: InjectedTaskStore,
    row: InjectedTask | null,
    fields: { body?: string; addAfter?: string[] },
    policy: PlanPolicy,
  ): void {
    if (row?.status !== "pending") {
      throw new ToolError(`the task is ${row?.status ?? "gone"}; only a pending task can change`);
    }
    try {
      const report = updateInjectedTask(queue, row.taskKey, fields, {
        actor: this.actor,
        now: this.now(),
        ...(policy.dependenciesUnsupported
          ? { dependenciesUnsupported: policy.dependenciesUnsupported }
          : {}),
        mergeUnobservable: policy.mergeUnobservable,
      });
      if (report.outcome !== "updated") throw new ToolError(report.message);
    } catch (error) {
      if (error instanceof InjectedTaskEditError) throw new ToolError(error.message);
      throw error;
    }
  }

  private policy(): PlanPolicy {
    return this.options.policy ?? loadPlanPolicy(this.options.workspaceDir);
  }

  private updateTask(input: { task: string; brief: string; reason: string }): ToolOutcome {
    const queue = new InjectedTaskStore(workspaceDbPath(this.options.workspaceDir));
    try {
      return this.withPlans((plans) => {
        const { plan, tasks } = this.loadPlan(plans);
        const task = this.resolveTask(tasks, input.task);
        this.editPending(
          queue,
          queue.getByTaskKey(task.taskKey),
          { body: composeTaskBody(plan.title, input.brief, plan.contract) },
          this.policy(),
        );
        plans.setBrief(plan.id, task.localId, input.brief);
        this.event(plans, "supervisor_update_task", {
          taskKey: task.taskKey,
          localId: task.localId,
          reason: input.reason,
        });
        return { ok: true as const, message: `${task.localId}'s brief was updated` };
      });
    } finally {
      queue.close();
    }
  }

  private addDependency(input: { task: string; dependsOn: string; reason: string }): ToolOutcome {
    const queue = new InjectedTaskStore(workspaceDbPath(this.options.workspaceDir));
    try {
      return this.withPlans((plans) => {
        const { tasks } = this.loadPlan(plans);
        const task = this.resolveTask(tasks, input.task);
        const dependency = this.resolveTask(tasks, input.dependsOn);
        if (task.localId === dependency.localId)
          throw new ToolError("a task cannot wait on itself");
        if (task.dependsOn.includes(dependency.localId)) {
          return {
            ok: true as const,
            message: `${task.localId} already waits for ${dependency.localId}`,
          };
        }
        const next = tasks.map((entry) =>
          entry.localId === task.localId
            ? { ...entry, dependsOn: [...entry.dependsOn, dependency.localId] }
            : entry,
        );
        const cycle = findPlanCycle(next);
        if (cycle) throw new ToolError(`that would make a cycle: ${cycle.join(" → ")}`);
        this.editPending(
          queue,
          queue.getByTaskKey(task.taskKey),
          { addAfter: [dependency.taskKey] },
          this.policy(),
        );
        plans.setDependsOn(this.options.planId, task.localId, [
          ...task.dependsOn,
          dependency.localId,
        ]);
        this.event(plans, "supervisor_add_dependency", {
          taskKey: task.taskKey,
          localId: task.localId,
          dependsOn: dependency.localId,
          reason: input.reason,
        });
        return {
          ok: true as const,
          message: `${task.localId} now waits for ${dependency.localId}`,
        };
      });
    } finally {
      queue.close();
    }
  }

  private nextFixUpId(tasks: readonly PlanTask[]): string {
    let n = tasks.filter((task) => task.localId.startsWith("fix-")).length + 1;
    while (tasks.some((task) => task.localId === `fix-${n}`)) n += 1;
    return `fix-${n}`;
  }

  /**
   * Plan tasks whose pull request the brief names. A fix-up for a task's PR
   * depends on that task, so with stacked dependencies it starts from the PR's
   * branch and its own PR targets it. Without the dependency it would start
   * from the default branch, and a PR built on the other task's commits would
   * carry that whole PR into a second one against the default branch.
   */
  private tasksWhosePrIsNamed(
    queue: InjectedTaskStore,
    tasks: readonly PlanTask[],
    brief: string,
  ): string[] {
    const dbPath = workspaceDbPath(this.options.workspaceDir);
    return tasks
      .filter((task) => {
        const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
        const prUrl = row ? readTaskRunFacts(dbPath, row)?.prUrl : undefined;
        return prUrl !== undefined && namesPullRequest(brief, prUrl);
      })
      .map((task) => task.localId);
  }

  /**
   * localIds of the reviewed tasks a change addresses: those the call names,
   * else the ones the turn's review gaps tie it to.
   */
  private fixedTasks(
    tasks: readonly PlanTask[],
    named: readonly string[] | undefined,
    implied: readonly PlanTask[],
  ): { fixes?: string[] } {
    const fixed = named
      ? named.map((ref) => this.resolveTask(tasks, ref))
      : implied.filter((task) => task.taskKey && this.options.gaps?.taskKeys.has(task.taskKey));
    const fixes = [...new Set(fixed.map((task) => task.localId))];
    return fixes.length > 0 ? { fixes } : {};
  }

  /** Refuse an addition past the cap; a cap of 0 asks even for a person's instruction. */
  private checkAddedTaskCap(
    plans: PlanStore,
    tasks: readonly PlanTask[],
    personRequested: boolean,
  ): void {
    const { added, max } = addedTaskUsage(
      this.options.settings ?? {},
      plans.eventsOfKind(this.options.planId, "supervisor_add_task"),
      tasks.length,
    );
    if (max === 0) {
      throw new ToolError("[orchestrator] max_added_tasks is 0, so it always asks", true);
    }
    if (!personRequested && added >= max) {
      throw new ToolError(
        `the supervisor already added ${added} tasks to this plan on its own, the most it adds ` +
          "alone ([orchestrator] max_added_tasks)",
        true,
      );
    }
  }

  private addTask(input: {
    localId?: string;
    title: string;
    brief: string;
    repo?: string;
    dependsOn?: string[];
    fixes?: string[];
    reason: string;
  }): ToolOutcome {
    const policy = this.policy();
    const queue = new InjectedTaskStore(workspaceDbPath(this.options.workspaceDir));
    const createdFiles: string[] = [];
    try {
      return queue.immediateTransactionOn((db) => {
        const plans = PlanStore.attach(db);
        const { plan, tasks } = this.loadPlan(plans);
        const personRequested = this.options.personRequested === true;
        this.checkAddedTaskCap(plans, tasks, personRequested);
        const localId = input.localId ?? this.nextFixUpId(tasks);
        if (tasks.some((task) => task.localId === localId)) {
          throw new ToolError(`the plan already has a task "${localId}"`);
        }
        const named = (input.dependsOn ?? []).map((ref) => this.resolveTask(tasks, ref));
        const explicit = named.map((task) => task.localId);
        const reviewed = this.tasksWhosePrIsNamed(queue, tasks, input.brief);
        const dependsOn = [...new Set([...explicit, ...reviewed])].map((ref) =>
          this.resolveTask(tasks, ref),
        );
        const fixes = this.fixedTasks(tasks, input.fixes, dependsOn);
        const repo = input.repo ?? dependsOn[0]?.repo ?? tasks.at(-1)?.repo;
        if (!repo || !policy.repos.includes(repo)) {
          throw new ToolError(`repo "${repo ?? ""}" is not registered; pass a registered repo`);
        }
        const draft = {
          localId,
          title: input.title.trim(),
          brief: input.brief,
          repo,
          dependsOn: dependsOn.map((dep) => dep.localId),
        };
        if (findPlanCycle([...tasks, draft])) throw new ToolError("that would make a cycle");
        const agent = planTaskAgent(draft);
        let enqueued;
        try {
          enqueued = enqueueInjectedTask(queue, this.options.workspaceDir, {
            repo,
            title: draft.title,
            body: composeTaskBody(plan.title, draft.brief, plan.contract),
            idempotencyKey: planTaskIdempotencyKey(plan.id, localId),
            actor: this.actor,
            after: dependsOn.map((dep) => dep.taskKey),
            ...(agent && !("error" in agent) ? { agent } : {}),
            dependencyMode: resolveDependencyMode({
              override: undefined,
              stackMaintained: policy.stackMaintained.has(repo),
            }),
            ...(policy.dependenciesUnsupported
              ? { dependenciesUnsupported: policy.dependenciesUnsupported }
              : {}),
            mergeUnobservable: policy.mergeUnobservable,
          });
        } catch (error) {
          if (error instanceof InjectedTaskDependencyError) throw new ToolError(error.message);
          throw error;
        }
        if (!enqueued.deduplicated) createdFiles.push(enqueued.task.taskFile);
        plans.addTask(plan.id, { ...draft, taskKey: enqueued.task.taskKey });
        this.event(plans, "supervisor_add_task", {
          taskKey: enqueued.task.taskKey,
          localId,
          title: draft.title,
          dependsOn: draft.dependsOn,
          ...fixes,
          reason: input.reason,
          personRequested,
        });
        return {
          ok: true as const,
          message: `task ${localId} was added to the plan`,
          data: { localId, taskKey: enqueued.task.taskKey },
        };
      });
    } catch (error) {
      for (const file of createdFiles) unlinkQuietly(file);
      throw error;
    } finally {
      queue.close();
    }
  }

  private amendContract(input: {
    contract: string;
    fixes?: string[];
    reason: string;
  }): ToolOutcome {
    const queue = new InjectedTaskStore(workspaceDbPath(this.options.workspaceDir));
    try {
      return this.withPlans((plans) => {
        const { plan, tasks } = this.loadPlan(plans);
        // Unnamed, it is only tied to a review when the turn is about that one review alone.
        const { gaps } = this.options;
        const sole = gaps?.only && gaps.taskKeys.size === 1 ? tasks : [];
        const fixes = this.fixedTasks(tasks, input.fixes, sole);
        const updated: string[] = [];
        const skipped: string[] = [];
        for (const task of tasks) {
          const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
          if (row?.status !== "pending") continue;
          try {
            this.editPending(
              queue,
              row,
              { body: composeTaskBody(plan.title, task.brief, input.contract) },
              this.policy(),
            );
            updated.push(task.localId);
          } catch {
            skipped.push(task.localId);
          }
        }
        plans.setContract(plan.id, input.contract, this.now());
        this.event(plans, "supervisor_amend_contract", {
          ...fixes,
          reason: input.reason,
          updated,
          skipped,
        });
        const rechecked =
          this.options.settings?.conformanceReview === false
            ? []
            : queueRechecks(
                { plans, queue, dbPath: workspaceDbPath(this.options.workspaceDir) },
                { planId: plan.id, recheck: { cause: "contract_amended" }, now: this.now() },
              );
        return {
          ok: true as const,
          message:
            `the contract was amended; ${updated.length} pending brief(s) were updated` +
            (skipped.length > 0 ? `, ${skipped.join(", ")} started before the change` : "") +
            (rechecked.length > 0
              ? `; the pull request(s) of ${rechecked.join(", ")} will be reviewed again`
              : ""),
          data: { updated, skipped, rechecked },
        };
      });
    } finally {
      queue.close();
    }
  }

  /** Leave an interface mismatch between two tasks as it is. */
  private acceptMismatch(input: { task: string; with: string; reason: string }): ToolOutcome {
    return this.withPlans((plans) => {
      const { tasks } = this.loadPlan(plans);
      const named = [input.task, input.with].map((ref) => this.resolveTask(tasks, ref).localId);
      const found = latestInterfaceVerdicts(plans, this.options.planId).find(
        ({ verdict, accepted, pair }) =>
          verdict === "mismatch" && !accepted && named.every((id) => pair.includes(id)),
      );
      if (!found || named[0] === named[1]) {
        throw new ToolError(`${named.join(" and ")} have no interface mismatch to accept`);
      }
      this.event(plans, "supervisor_accept_verdict", {
        pair: found.pair,
        verdict: found.verdict,
        reason: input.reason,
      });
      this.accepted.add(pairKey(found.pair));
      return {
        ok: true as const,
        message: `the interface mismatch of ${found.pair.join(" and ")} was accepted`,
      };
    });
  }

  private acceptVerdict(input: { task: string; with?: string; reason: string }): ToolOutcome {
    const { with: other } = input;
    if (other !== undefined) return this.acceptMismatch({ ...input, with: other });
    return this.withPlans((plans) => {
      const { tasks } = this.loadPlan(plans);
      const task = this.resolveTask(tasks, input.task);
      const latest = plans
        .eventsOfKind(this.options.planId, CONFORMANCE_VERDICT_EVENT)
        .filter((event) => event.detail.taskKey === task.taskKey)
        .at(-1);
      const verdict = latest ? parseStoredVerdict(latest)?.verdict : undefined;
      const hasGaps = verdict !== undefined && verdict !== "conforms";
      const { partials, gaps } = this.options;
      const { taskKey, localId } = task;
      // With both on record, accept what this turn was called for.
      const caveat = !hasGaps || partials?.has(taskKey) ? this.partialCaveat(taskKey) : undefined;
      const acceptsGaps = hasGaps && (caveat === undefined || gaps?.taskKeys.has(taskKey) === true);
      if (!acceptsGaps && caveat === undefined) {
        throw new ToolError(
          `${localId} has no conformance gaps to accept, and no partial result with an open or ` +
            "merged pull request",
        );
      }
      const base = { taskKey, localId, reason: input.reason };
      if (acceptsGaps) {
        this.event(plans, "supervisor_accept_verdict", { ...base, verdict });
        this.accepted.add(taskKey);
      }
      if (caveat !== undefined) {
        this.event(plans, "supervisor_accept_partial", { ...base, caveat });
        this.accepted.add(partialKey(taskKey));
      }
      const what = [
        ...(acceptsGaps ? ["review gaps"] : []),
        ...(caveat !== undefined ? ["partial result"] : []),
      ].join(" and ");
      return {
        ok: true as const,
        message: `${localId}'s ${what} ${acceptsGaps ? "were" : "was"} accepted`,
      };
    });
  }

  /** The caveat of a task that delivered a partial result, or undefined. */
  private partialCaveat(taskKey: string): string | undefined {
    const dbPath = workspaceDbPath(this.options.workspaceDir);
    const queue = new InjectedTaskStore(dbPath);
    try {
      const row = queue.getByTaskKey(taskKey);
      return row ? deliveredPartial(queue, dbPath, row) : undefined;
    } finally {
      queue.close();
    }
  }

  private askQuestion(
    input: RecommendationInput & {
      planId: string;
      question: string;
      acceptOption?: string;
      task?: string;
    },
  ): ToolOutcome {
    if (input.planId !== this.options.planId) {
      throw new ToolError(
        `this turn supervises plan ${this.options.planId}, not ${input.planId}`,
        true,
      );
    }
    const taskKey = input.task
      ? this.withPlans((plans) => this.resolveTask(plans.tasks(this.options.planId), input.task!))
          .taskKey
      : undefined;
    const { acceptOption } = input;
    if (acceptOption !== undefined && !input.options?.includes(acceptOption)) {
      throw new ToolError("acceptOption must be one of the options");
    }
    const { recommendation, problem } = checkRecommendation(input);
    const { gaps } = this.options;
    const aboutGaps = taskKey ? gaps?.taskKeys.has(taskKey) : gaps?.only;
    const { question, created } = this.recordQuestion({
      // Without a named option, "accept" may be approving what the supervisor proposed.
      ...(aboutGaps && acceptOption ? { acceptance: { option: acceptOption } } : {}),
      question: input.question,
      ...(input.options ? { options: input.options } : {}),
      ...(recommendation ? { recommendation } : {}),
      ...(taskKey ? { taskKey } : {}),
    });
    const recorded = "the question was recorded for a person";
    return {
      ok: true,
      message: !created
        ? "that question is already open"
        : problem
          ? `${recorded} without your recommendation (${problem}); do not ask it again`
          : recorded,
      data: { questionId: question.id },
    };
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best-effort cleanup of a prompt file of a rolled-back add.
  }
}

/** A short, safe description of a refused call's target. */
function summarizeArgs(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const record = args as Record<string, unknown>;
  const pick = (key: string) => (typeof record[key] === "string" ? `${key}: ${record[key]}` : "");
  return [pick("task"), pick("taskKey"), pick("reason")].filter(Boolean).join(", ").slice(0, 200);
}
