/**
 * Orchestrator plan MCP tools: `propose_plan`, `enqueue_plan`, `get_plan`,
 * `list_plans`, `cancel_plan`, `pause_plan` and `resume_plan`.
 *
 * `propose_plan` only stores a draft. `enqueue_plan` is the confirmation step:
 * it enqueues every task atomically behind the host's own tool approval (like
 * `delegate_task`) and respects `[mcp] allow_direct_delegation`, so a person
 * can apply plans from the dashboard card instead. The same library functions
 * back the dashboard's plan routes.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { cancelPlan } from "../plans/cancel-plan";
import { enqueuePlan } from "../plans/enqueue-plan";
import { setPlanPaused } from "../plans/plan-controls";
import { ProposePlanInput } from "../plans/plan-input";
import { listPlanSummaries, readPlanView } from "../plans/plan-view";
import { proposePlan } from "../plans/propose-plan";
import { PLAN_STATUSES } from "../state/plans";
import { parseRunId, RUN_ID_ENV } from "../state/run-outputs";
import { delegationRefusal } from "./delegation-tools";
import { codedError, jsonResult, PROPOSES, READ_ONLY, withToolError } from "./tool-result";
import type { McpContext } from "./tool-result";

/** Audit identity of plan actions taken through MCP (the operator's own host). */
const MCP_ACTOR = "cli";

const PlanId = z.string().min(1).max(100).describe("Plan id (`plan_…`) from propose_plan");

const PROPOSE_DESCRIPTION = [
  "Propose an orchestrated plan: a goal, a shared contract, and tasks with dependencies, as a draft.",
  "Nothing runs yet. Each task needs a self-contained brief (goal, files, scope limits, an",
  "Acceptance section, verification commands) because the worker does not see this chat; the",
  "contract is appended to every brief at enqueue under 'Shared contract for plan <title>'.",
  "dependsOn names other tasks' localIds; the default dependency mode is stacked (the dependent",
  "starts once its dependency's PR is open), or pass merged to wait for the merge.",
  "Errors (unknown repo, unknown dependency, cycle, brief over the size limit once the contract is",
  "appended) reject the plan; warnings (thin briefs, no acceptance section, tasks that name the",
  "same files without a dependency) do not, but fix them when you can. Show the warnings to the",
  "person. A person confirms in the dashboard (Enqueue), or you call enqueue_plan once they agree.",
  "Use it for several tasks with dependencies; for a single task use delegate_task (a coding agent",
  "handing off agreed work, when `[mcp].allow_direct_delegation` is on) or propose_task (a human approves).",
].join(" ");

const ENQUEUE_DESCRIPTION = [
  "Enqueue a drafted plan: every task is inserted atomically (all or none) with the plan's",
  "contract appended to its brief, dependencies mapped to task keys, and the plan becomes active.",
  "Retrying is safe: an already enqueued plan returns its task keys unchanged.",
  "Call it only after the person agreed to the plan. When direct delegation is off, the person",
  "enqueues it from the dashboard instead. Track progress with get_plan.",
].join(" ");

function registerProposePlan(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "propose_plan",
    {
      title: "Propose plan",
      description: PROPOSE_DESCRIPTION,
      inputSchema: ProposePlanInput.shape,
      outputSchema: withToolError(
        z.looseObject({
          ok: z.boolean(),
          planId: z.string(),
          status: z.string(),
          warnings: z.array(z.string()),
        }),
      ),
      annotations: PROPOSES,
    },
    (input) => {
      const outcome = proposePlan(ctx.workspaceDir, input, MCP_ACTOR);
      if (!outcome.ok) {
        return codedError(
          ctx,
          "invalid_arguments",
          `The plan was not stored:\n- ${outcome.errors.join("\n- ")}`,
        );
      }
      return jsonResult({
        ok: true,
        planId: outcome.plan.id,
        status: outcome.plan.status,
        warnings: outcome.warnings,
      });
    },
  );
}

function registerEnqueuePlan(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "enqueue_plan",
    {
      title: "Enqueue plan",
      description: ENQUEUE_DESCRIPTION,
      inputSchema: { planId: PlanId },
      outputSchema: withToolError(
        z.looseObject({
          planId: z.string(),
          status: z.string(),
          alreadyEnqueued: z.boolean(),
          tasks: z.array(z.looseObject({ localId: z.string(), taskKey: z.string() })),
        }),
      ),
      annotations: { ...PROPOSES, idempotentHint: true },
    },
    ({ planId }) => {
      const refusal = delegationRefusal(ctx);
      if (refusal) return refusal;
      const runId = parseRunId((ctx.env ?? process.env)[RUN_ID_ENV]);
      const outcome = enqueuePlan({
        workspaceDir: ctx.workspaceDir,
        planId,
        actor: MCP_ACTOR,
        ...(runId !== undefined ? { parentRunId: runId } : {}),
      });
      if (!outcome.ok) {
        return codedError(
          ctx,
          outcome.code === "not_found"
            ? "not_found"
            : outcome.code === "invalid"
              ? "invalid_arguments"
              : "unexpected_error",
          outcome.error,
        );
      }
      return jsonResult({
        planId: outcome.plan.id,
        status: outcome.plan.status,
        alreadyEnqueued: outcome.alreadyEnqueued,
        tasks: outcome.tasks,
      });
    },
  );
}

function registerGetPlan(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "get_plan",
    {
      title: "Get plan",
      description:
        "A plan with its goal, contract, and tasks with live status (pending/running/done/failed/" +
        "cancelled), waiting reason, result, PR, and dependency state, plus recent events (the " +
        "supervisor's actions carry their reasons), open questions for the person, each task's latest " +
        "conformance verdict, the final report once the plan ended, and whether the supervisor is paused. A plan completes once every task settled and nothing awaits " +
        "an answer.",
      inputSchema: { planId: PlanId },
      outputSchema: withToolError(
        z.looseObject({ id: z.string(), status: z.string(), tasks: z.array(z.looseObject({})) }),
      ),
      annotations: READ_ONLY,
    },
    ({ planId }) => {
      const view = readPlanView(ctx.workspaceDir, planId);
      return view ? jsonResult(view) : codedError(ctx, "not_found", `plan ${planId} not found`);
    },
  );
}

function registerListPlans(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "list_plans",
    {
      title: "List plans",
      description: "Plans, newest first, with status and progress. Optionally only one status.",
      inputSchema: {
        status: z
          .enum(PLAN_STATUSES)
          .optional()
          .describe("Only plans in this status (default: any)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum plans to return (default 20)"),
      },
      outputSchema: withToolError(z.looseObject({ plans: z.array(z.looseObject({})) })),
      annotations: READ_ONLY,
    },
    ({ status, limit }) => {
      return jsonResult({ plans: listPlanSummaries(ctx.workspaceDir, status, limit) });
    },
  );
}

function registerCancelPlan(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "cancel_plan",
    {
      title: "Cancel plan",
      description:
        "Cancel a plan: its pending tasks are withdrawn, running tasks are left alone (stop one " +
        "with cancel_task), and the plan is marked cancelled.",
      inputSchema: {
        planId: PlanId,
        reason: z
          .string()
          .max(500)
          .optional()
          .describe("Why it was cancelled, recorded on the plan"),
      },
      outputSchema: withToolError(
        z.looseObject({
          planId: z.string(),
          status: z.string(),
          cancelled: z.array(z.string()),
          running: z.array(z.string()),
        }),
      ),
      annotations: { ...PROPOSES, destructiveHint: true, idempotentHint: true },
    },
    ({ planId, reason }) => {
      const outcome = cancelPlan(ctx.workspaceDir, planId, MCP_ACTOR, reason?.trim() || undefined);
      if (!outcome.ok) {
        return codedError(
          ctx,
          outcome.code === "not_found" ? "not_found" : "invalid_arguments",
          outcome.error,
        );
      }
      return jsonResult({
        planId: outcome.plan.id,
        status: outcome.plan.status,
        cancelled: outcome.cancelled,
        running: outcome.running,
      });
    },
  );
}

function registerPauseResume(server: McpServer, ctx: McpContext): void {
  for (const paused of [true, false]) {
    server.registerTool(
      paused ? "pause_plan" : "resume_plan",
      {
        title: paused ? "Pause plan" : "Resume plan",
        description: paused
          ? "Pause an active plan's supervisor: no automatic retries and no supervisor turns until " +
            "resumed. Tasks already queued keep running; pending ones still start."
          : "Resume a paused plan's supervisor; it handles what happened while paused.",
        inputSchema: { planId: PlanId },
        outputSchema: withToolError(
          z.looseObject({ planId: z.string(), paused: z.boolean(), changed: z.boolean() }),
        ),
        annotations: { ...PROPOSES, idempotentHint: true },
      },
      ({ planId }) => {
        const outcome = setPlanPaused(ctx.workspaceDir, planId, paused, MCP_ACTOR);
        if (!outcome.ok) {
          return codedError(
            ctx,
            outcome.code === "not_found" ? "not_found" : "invalid_arguments",
            outcome.error,
          );
        }
        return jsonResult({ planId, paused, changed: outcome.changed });
      },
    );
  }
}

/** Register the plan tools. */
export function registerPlanTools(server: McpServer, ctx: McpContext): void {
  registerProposePlan(server, ctx);
  registerEnqueuePlan(server, ctx);
  registerGetPlan(server, ctx);
  registerListPlans(server, ctx);
  registerCancelPlan(server, ctx);
  registerPauseResume(server, ctx);
}
