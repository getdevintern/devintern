/**
 * MCP tools that keep a terminal agent attached to a plan: `list_plan_questions`,
 * `answer_plan_question`, `dismiss_plan_question`, `instruct_plan_supervisor` and
 * `wait_for_plan`,
 * generated from the definitions in `plans/plan-question-operations.ts`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { PLAN_QUESTION_OPERATIONS } from "../plans/plan-question-operations";
import { registerPlanOperation } from "./plan-tools";
import type { McpContext } from "./tool-result";

/** Register the question-routing and wait tools. */
export function registerPlanQuestionTools(server: McpServer, ctx: McpContext): void {
  for (const operation of PLAN_QUESTION_OPERATIONS) registerPlanOperation(server, ctx, operation);
}
