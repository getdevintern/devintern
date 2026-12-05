/** The `propose_plan` input, parsed at the MCP boundary into domain types. */

import { z } from "zod";

import type { NewPlanTask } from "../state/plans";

/** Most tasks one plan can carry. */
export const MAX_PLAN_TASKS = 50;

/** Plan-local ids are short slugs so briefs and `dependsOn` stay readable. */
const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export const PlanTaskInput = z.object({
  localId: z
    .string()
    .regex(LOCAL_ID, "localId must be 1-40 letters, digits, `_` or `-`")
    .describe("Plan-local id that other tasks name in dependsOn"),
  title: z
    .string()
    .min(1)
    .max(200)
    .refine((v) => !v.startsWith("-"), 'title must not start with "-"')
    .describe("Short task title; also names the branch"),
  brief: z
    .string()
    .min(1)
    .describe(
      "Self-contained Markdown brief: goal, files, scope limits, an Acceptance section, and " +
        "verification commands. The plan's contract is appended at enqueue.",
    ),
  repo: z
    .string()
    .min(1)
    .max(200)
    .refine((v) => !v.startsWith("-"), 'repo must not start with "-"')
    .optional()
    .describe("[[repos]] name; may be omitted when the workspace has one repo"),
  dependsOn: z
    .array(z.string())
    .max(MAX_PLAN_TASKS)
    .optional()
    .describe("localIds of tasks in this plan that must finish first"),
  dependencyMode: z
    .enum(["merged", "stacked"])
    .optional()
    .describe("stacked (default): start once the dependency's PR is open. merged: wait for merge"),
  harness: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  reviewPolicy: z.string().max(500).optional().describe("Optional review policy note"),
});

export const ProposePlanInput = z.object({
  title: z
    .string()
    .min(1)
    .max(120)
    .describe("Plan title; it names the shared contract section in every brief"),
  goal: z.string().min(1).describe("What the plan achieves, in a few sentences"),
  contract: z
    .string()
    .describe("Markdown every task must honor: interfaces, naming, decisions, constraints"),
  tasks: z
    .array(PlanTaskInput)
    .min(1)
    .max(MAX_PLAN_TASKS)
    .describe("Tasks to run; each has a localId, repo, title, brief, and optional dependsOn"),
});

/** A parsed `propose_plan` input. */
export type ProposePlanInput = z.infer<typeof ProposePlanInput>;

/** A task as the agent wrote it, before validation fills defaults. */
export type ProposedTask = z.infer<typeof PlanTaskInput>;

/** The stored task shape for a validated {@link ProposedTask}. */
export function toNewPlanTask(task: ProposedTask, repo: string): NewPlanTask {
  return {
    localId: task.localId,
    title: task.title.trim(),
    brief: task.brief,
    repo,
    dependsOn: [...new Set(task.dependsOn ?? [])],
    ...(task.dependencyMode ? { dependencyMode: task.dependencyMode } : {}),
    ...(task.harness?.trim() ? { harness: task.harness.trim() } : {}),
    ...(task.model?.trim() ? { model: task.model.trim() } : {}),
    ...(task.effort?.trim() ? { effort: task.effort.trim() } : {}),
    ...(task.reviewPolicy?.trim() ? { reviewPolicy: task.reviewPolicy.trim() } : {}),
  };
}
