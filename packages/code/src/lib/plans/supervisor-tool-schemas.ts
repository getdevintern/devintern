/**
 * Input schemas of the supervisor's plan tools. One definition serves the
 * in-process toolbox, the supervisor-scoped MCP server and its tests.
 */

import { z } from "zod";

import { MAX_PLAN_TASKS } from "./plan-input";
import { MAX_RECOMMENDATION_REASON_CHARS } from "./question-recommendation";

const Reason = z
  .string()
  .min(1)
  .max(500)
  .describe("Why you are doing this; it is recorded on the plan timeline for the person");

const TaskRef = z
  .string()
  .min(1)
  .max(200)
  .describe("A plan task: its localId (or its task key). Tasks outside the plan are refused.");

const Fixes = z
  .array(z.string())
  .max(MAX_PLAN_TASKS)
  .optional()
  .describe(
    "Reviewed tasks whose conformance findings this addresses, also when a person's answer led " +
      "to it. The plan page shows it next to those findings",
  );

export const RetryTaskInput = z.object({ task: TaskRef, reason: Reason });

export const UpdatePlanTaskInput = z.object({
  task: TaskRef,
  brief: z
    .string()
    .min(1)
    .describe("The task's new own brief (without the contract, which is appended again)"),
  reason: Reason,
});

export const AddPlanDependencyInput = z.object({
  task: TaskRef.describe("The pending task that gains the dependency"),
  dependsOn: TaskRef.describe("The plan task it must wait for"),
  reason: Reason,
});

export const AddPlanTaskInput = z.object({
  localId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/)
    .optional()
    .describe("Plan-local id; generated as fix-<n> when omitted"),
  title: z.string().min(1).max(200),
  brief: z.string().min(1).describe("Self-contained brief for one small fix-up task"),
  repo: z.string().min(1).max(200).optional().describe("Defaults to the repo of `after`"),
  dependsOn: z
    .array(z.string())
    .max(MAX_PLAN_TASKS)
    .optional()
    .describe(
      "Plan tasks to wait for. Name the task whose pull request this fixes or re-checks, so the " +
        "fix-up builds on that PR's branch; a task whose PR URL the brief names is added anyway",
    ),
  fixes: Fixes,
  reason: Reason,
});

export const AmendContractInput = z.object({
  contract: z.string().describe("The complete new contract (it replaces the old one)"),
  fixes: Fixes,
  reason: Reason,
});

export const AcceptVerdictInput = z.object({
  task: TaskRef.describe(
    "The task whose conformance gaps, or partial result with a pull request, need no change",
  ),
  with: TaskRef.optional().describe(
    "To accept an interface mismatch instead: the other task of the pair",
  ),
  reason: Reason,
});

export const AskQuestionInput = z.object({
  planId: z.string().min(1).max(100),
  question: z.string().min(1).max(1000),
  options: z.array(z.string().min(1).max(200)).max(6).optional(),
  acceptOption: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The option that only accepts a review gap as it is, with nothing left to do"),
  // Lenient on purpose: a bad recommendation is dropped by the toolbox, it never rejects the question.
  recommendedOption: z
    .string()
    .optional()
    .catch(undefined)
    .describe("The option you recommend, word for word; set it whenever you give options"),
  recommendationReason: z
    .string()
    .optional()
    .catch(undefined)
    .describe(
      `Why you recommend it, in one short sentence (at most ${MAX_RECOMMENDATION_REASON_CHARS} characters)`,
    ),
  task: TaskRef.optional().describe("The plan task the question is about"),
});

/** Plan tools the supervisor may call, with their schemas. */
export const SUPERVISOR_TOOL_SCHEMAS = {
  retry_task: RetryTaskInput,
  update_task: UpdatePlanTaskInput,
  add_plan_dependency: AddPlanDependencyInput,
  add_plan_task: AddPlanTaskInput,
  amend_contract: AmendContractInput,
  accept_verdict: AcceptVerdictInput,
  ask_question: AskQuestionInput,
} as const;

export type SupervisorToolName = keyof typeof SUPERVISOR_TOOL_SCHEMAS;

/** Whether a tool name is one the supervisor may apply directly (or ask with). */
export function isSupervisorTool(name: string): name is SupervisorToolName {
  return Object.hasOwn(SUPERVISOR_TOOL_SCHEMAS, name);
}
