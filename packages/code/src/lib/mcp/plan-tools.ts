/**
 * Orchestrator plan MCP tools: `propose_plan`, `enqueue_plan`, `get_plan`,
 * `list_plans`, `cancel_plan`, `pause_plan` and `resume_plan`. They are
 * generated from the definitions in `plans/plan-operations.ts`; this module
 * holds the adapter from a plan operation to an MCP tool.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { PlanOperationError, planStepSubject } from "../plans/plan-operation";
import type { PlanOperation } from "../plans/plan-operation";
import { PLAN_CONTROL_OPERATIONS } from "../plans/plan-operations";
import { startWaitProgress } from "./delegation-tools";
import { codedError, jsonResult, withToolError } from "./tool-result";
import type { McpContext } from "./tool-result";

/** Who answers and instructions are recorded as when they arrive through MCP. */
const MCP_ANSWERER = "mcp";

/** Register one plan operation as the MCP tool of the same name. */
export function registerPlanOperation(
  server: McpServer,
  ctx: McpContext,
  operation: PlanOperation,
): void {
  server.registerTool(
    operation.name,
    {
      title: operation.title,
      description: operation.description,
      inputSchema: operation.inputShape,
      outputSchema: withToolError(operation.output),
      annotations: {
        readOnlyHint: operation.hints.readOnly,
        destructiveHint: operation.hints.destructive,
        idempotentHint: operation.hints.idempotent,
        openWorldHint: false,
      },
    },
    async (input, extra) => {
      try {
        const document = await operation.handler(input, {
          workspaceDir: ctx.workspaceDir,
          env: ctx.env ?? process.env,
          answerActor: MCP_ANSWERER,
          enforcesDelegationPolicy: true,
          signal: extra.signal,
          ...(ctx.waitPollIntervalMs !== undefined
            ? { waitPollIntervalMs: ctx.waitPollIntervalMs }
            : {}),
          startProgress: (totalSeconds) => startWaitProgress(extra, totalSeconds),
        });
        return jsonResult(document);
      } catch (error) {
        if (error instanceof PlanOperationError) {
          return codedError(ctx, error.code, error.message, planStepSubject(input, error));
        }
        throw error;
      }
    },
  );
}

/** Register the plan tools. */
export function registerPlanTools(server: McpServer, ctx: McpContext): void {
  for (const operation of PLAN_CONTROL_OPERATIONS) registerPlanOperation(server, ctx, operation);
}
