/**
 * Every orchestrator plan operation, defined once. The ones here create,
 * read and control plans; `plan-question-operations.ts` holds the ones that
 * keep an agent attached to a running plan.
 *
 * `propose_plan` only stores a draft. `enqueue_plan` is the confirmation step:
 * it enqueues every task atomically behind the caller's own approval (like
 * `delegate_task`). Over MCP it respects `[mcp] allow_direct_delegation`, so a
 * person can apply plans from the dashboard card instead; the operator's own
 * `worker plans enqueue` is not gated. The same library functions back the
 * dashboard's plan routes.
 */

import { z } from "zod";
import { isTrialRun, TRIAL_DELEGATION_REFUSAL } from "../automation/trial-env";

import { PLAN_STATUSES } from "../state/plans";
import { parseRunId, RUN_ID_ENV } from "../state/run-outputs";
import { directDelegationRefusal } from "../workspace/mcp-settings";
import { cancelPlan } from "./cancel-plan";
import { enqueuePlan } from "./enqueue-plan";
import { setPlanPaused } from "./plan-controls";
import { ProposePlanInput } from "./plan-input";
import { definePlanOperation, READS, WRITES } from "./plan-operation";
import type { PlanOperation } from "./plan-operation";
import { PLAN_TASK_DESCRIPTION, readPlanForAgent, SHORTENED_PLAN_DESCRIPTION } from "./plan-digest";
import { PLAN_QUESTION_OPERATIONS } from "./plan-question-operations";
import { capturePlanThread, PLAN_THREAD_INPUT } from "./plan-thread";
import { listPlanSummaries } from "./plan-view";
import { proposePlan } from "./propose-plan";

/** Audit identity of plan actions taken by the operator's own host or shell. */
export const OPERATOR_ACTOR = "cli";

const PlanId = z.string().min(1).max(100).describe("Plan id (`plan_…`) from propose_plan");

const PROPOSE_DESCRIPTION = [
  "Propose an orchestrated plan: a goal, a shared contract, and tasks with dependencies, as a draft.",
  "Nothing runs yet. Each task needs a self-contained brief (goal, files, scope limits, an",
  "Acceptance section, verification commands) because the worker does not see this chat; the",
  "contract is appended to every brief at enqueue under 'Shared contract for plan <title>'.",
  "dependsOn names other tasks' localIds; the default dependency mode is stacked (the dependent",
  "starts once its dependency's PR is open), or pass merged to wait for the merge.",
  "Cross-repo or parallel tasks that talk over an interface need an `## Interfaces` section in the",
  "contract with literal fenced JSON or HTTP examples (field names, units, optional fields, error",
  "codes), and the serving task should commit them as fixtures that the other side's tests parse.",
  "Errors (unknown repo, unknown dependency, cycle, brief over the size limit once the contract is",
  "appended) reject the plan; warnings (thin briefs, no acceptance section, tasks that name the",
  "same files without a dependency, unlinked tasks in different repos without an interface",
  "example) do not, but fix them when you can. Show the warnings to the",
  "person. A person confirms in the dashboard (Enqueue), or you call enqueue_plan once they agree.",
  "Use it for several tasks with dependencies; for a single task use delegate_task (a coding agent",
  "handing off agreed work, when `[mcp].allow_direct_delegation` is on) or propose_task (a human approves).",
  "When T3CODE_THREAD_ID is set in your shell (you are inside a T3 Code thread), pass thread_id",
  "with that value so the plan's questions and its final result are reported back to this thread;",
  "pass notify_thread: false to opt out.",
].join(" ");

const ENQUEUE_DESCRIPTION = [
  "Enqueue a drafted plan: every task is inserted atomically (all or none) with the plan's",
  "contract appended to its brief, dependencies mapped to task keys, and the plan becomes active.",
  "Retrying is safe: an already enqueued plan returns its task keys unchanged.",
  "The plan keeps the T3 Code thread its proposer recorded; only a plan without one records yours",
  "(thread_id, or T3CODE_THREAD_ID). notify_thread: false stops reporting the plan, including",
  "to the proposer's thread.",
  "Call it only after the person agreed to the plan. When direct delegation is off, the person",
  "enqueues it from the dashboard instead. Track progress with get_plan.",
].join(" ");

const proposeOperation = definePlanOperation({
  name: "propose_plan",
  title: "Propose plan",
  description: PROPOSE_DESCRIPTION,
  inputShape: { ...ProposePlanInput.shape, ...PLAN_THREAD_INPUT },
  output: z.looseObject({
    ok: z.boolean(),
    planId: z.string(),
    status: z.string(),
    warnings: z.array(z.string()),
  }),
  hints: WRITES,
  errorCodes: ["invalid_arguments"],
  run: (input, { workspaceDir, env }, fail) => {
    const thread = capturePlanThread(input, env);
    const outcome = proposePlan(workspaceDir, input, OPERATOR_ACTOR, thread.choice);
    if (!outcome.ok) {
      return fail(
        "invalid_arguments",
        `The plan was not stored:\n- ${outcome.errors.join("\n- ")}`,
      );
    }
    return {
      ok: true,
      planId: outcome.plan.id,
      status: outcome.plan.status,
      warnings: [...outcome.warnings, ...thread.warnings],
    };
  },
});

const enqueueOperation = definePlanOperation({
  name: "enqueue_plan",
  title: "Enqueue plan",
  description: ENQUEUE_DESCRIPTION,
  inputShape: { planId: PlanId, ...PLAN_THREAD_INPUT },
  output: z.looseObject({
    planId: z.string(),
    status: z.string(),
    alreadyEnqueued: z.boolean(),
    tasks: z.array(z.looseObject({ localId: z.string(), taskKey: z.string() })),
  }),
  hints: { ...WRITES, idempotent: true },
  errorCodes: [
    "workspace_invalid",
    "delegation_disabled",
    "not_found",
    "invalid_arguments",
    "unexpected_error",
  ],
  run: ({ planId, ...input }, { workspaceDir, env, enforcesDelegationPolicy }, fail) => {
    const refusal = enforcesDelegationPolicy ? directDelegationRefusal(workspaceDir) : undefined;
    if (refusal) return fail(refusal.code, refusal.message);
    if (isTrialRun(env)) return fail("delegation_disabled", TRIAL_DELEGATION_REFUSAL);
    const runId = parseRunId(env[RUN_ID_ENV]);
    const thread = capturePlanThread(input, env);
    const outcome = enqueuePlan({
      workspaceDir,
      planId,
      actor: OPERATOR_ACTOR,
      ...(thread.target ? { threadTarget: thread.target } : {}),
      ...(thread.choice.optOut ? { threadOptOut: true } : {}),
      ...(runId !== undefined ? { parentRunId: runId } : {}),
    });
    if (!outcome.ok) {
      return fail(
        outcome.code === "not_found"
          ? "not_found"
          : outcome.code === "invalid"
            ? "invalid_arguments"
            : "unexpected_error",
        outcome.error,
        outcome.code === "invalid" ? { refusedBy: "plan_state" } : {},
      );
    }
    return {
      planId: outcome.plan.id,
      status: outcome.plan.status,
      alreadyEnqueued: outcome.alreadyEnqueued,
      tasks: outcome.tasks,
      ...(thread.warnings.length > 0 ? { warnings: thread.warnings } : {}),
    };
  },
});

const getOperation = definePlanOperation({
  name: "get_plan",
  title: "Get plan",
  description:
    "A plan with its goal, contract, and tasks with live status (pending/running/done/failed/" +
    "cancelled), waiting reason, result, PR, and dependency state, plus recent events (the " +
    "supervisor's actions carry their reasons), open questions for the person, each task's latest " +
    "conformance verdict, the final report once the plan ended, and whether the supervisor is paused. A plan completes once every task settled and nothing awaits " +
    `an answer. ${SHORTENED_PLAN_DESCRIPTION}`,
  inputShape: {
    planId: PlanId,
    task: z.string().min(1).max(200).optional().describe(PLAN_TASK_DESCRIPTION),
  },
  output: z.looseObject({
    id: z.string(),
    status: z.string(),
    tasks: z.array(z.looseObject({})),
  }),
  hints: READS,
  errorCodes: ["not_found", "invalid_arguments"],
  run: ({ planId, task }, { workspaceDir }, fail) => {
    const read = readPlanForAgent(workspaceDir, planId, task);
    if (read.ok) return read.document;
    return fail(read.missing === "plan" ? "not_found" : "invalid_arguments", read.error);
  },
});

const listOperation = definePlanOperation({
  name: "list_plans",
  title: "List plans",
  description: "Plans, newest first, with status and progress. Optionally only one status.",
  inputShape: {
    status: z.enum(PLAN_STATUSES).optional().describe("Only plans in this status (default: any)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe("Maximum plans to return (default 20)"),
  },
  output: z.looseObject({ plans: z.array(z.looseObject({})) }),
  hints: READS,
  errorCodes: [],
  run: ({ status, limit }, { workspaceDir }) => ({
    plans: listPlanSummaries(workspaceDir, status, limit),
  }),
});

const cancelOperation = definePlanOperation({
  name: "cancel_plan",
  title: "Cancel plan",
  description:
    "Cancel a plan: its pending tasks are withdrawn, running tasks are left alone (stop one " +
    "with cancel_task), and the plan is marked cancelled.",
  inputShape: {
    planId: PlanId,
    reason: z.string().max(500).optional().describe("Why it was cancelled, recorded on the plan"),
  },
  output: z.looseObject({
    planId: z.string(),
    status: z.string(),
    cancelled: z.array(z.string()),
    running: z.array(z.string()),
  }),
  hints: { ...WRITES, destructive: true, idempotent: true },
  errorCodes: ["not_found", "invalid_arguments"],
  run: ({ planId, reason }, { workspaceDir }, fail) => {
    const outcome = cancelPlan(workspaceDir, planId, OPERATOR_ACTOR, reason?.trim() || undefined);
    if (!outcome.ok) {
      return fail(
        outcome.code === "not_found" ? "not_found" : "invalid_arguments",
        outcome.error,
        outcome.code === "not_cancellable" ? { refusedBy: "plan_state" } : {},
      );
    }
    return {
      planId: outcome.plan.id,
      status: outcome.plan.status,
      cancelled: outcome.cancelled,
      running: outcome.running,
    };
  },
});

/** `pause_plan` and `resume_plan`: the same control, in each direction. */
function pauseOperation(paused: boolean): PlanOperation {
  return definePlanOperation({
    name: paused ? "pause_plan" : "resume_plan",
    title: paused ? "Pause plan" : "Resume plan",
    description: paused
      ? "Pause an active plan's supervisor: no automatic retries and no supervisor turns until " +
        "resumed. Tasks already queued keep running; pending ones still start."
      : "Resume a paused plan's supervisor; it handles what happened while paused.",
    inputShape: { planId: PlanId },
    output: z.looseObject({ planId: z.string(), paused: z.boolean(), changed: z.boolean() }),
    hints: { ...WRITES, idempotent: true },
    errorCodes: ["not_found", "invalid_arguments"],
    run: ({ planId }, { workspaceDir }, fail) => {
      const outcome = setPlanPaused(workspaceDir, planId, paused, OPERATOR_ACTOR);
      if (!outcome.ok) {
        return fail(
          outcome.code === "not_found" ? "not_found" : "invalid_arguments",
          outcome.error,
          outcome.code === "not_active"
            ? { refusedBy: outcome.status === "draft" ? "draft_plan" : "plan_state" }
            : {},
        );
      }
      return { planId, paused, changed: outcome.changed };
    },
  });
}

/** The operations that create, read and control plans. */
export const PLAN_CONTROL_OPERATIONS: readonly PlanOperation[] = [
  proposeOperation,
  enqueueOperation,
  getOperation,
  listOperation,
  cancelOperation,
  pauseOperation(true),
  pauseOperation(false),
];

/** Every plan operation. */
export const PLAN_OPERATIONS: readonly PlanOperation[] = [
  ...PLAN_CONTROL_OPERATIONS,
  ...PLAN_QUESTION_OPERATIONS,
];
