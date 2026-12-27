/**
 * The MCP server of a supervisor turn: not the full `devintern` server, only
 * `get_plan` and the plan tools the supervisor may use. The tools that are
 * off limits (`cancel_task`, `close_pr`, `merge_pr`, `change_config`) exist
 * only to be refused: calling one records a question for a person, so the
 * request is never lost.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { VERSION } from "../cli/bootstrap";
import {
  PLAN_TASK_DESCRIPTION,
  readPlanForAgent,
  SHORTENED_PLAN_DESCRIPTION,
} from "../plans/plan-digest";
import { SUPERVISOR_TOOL_SCHEMAS } from "../plans/supervisor-tool-schemas";
import type { SupervisorToolName } from "../plans/supervisor-tool-schemas";
import type { SupervisorToolbox, ToolOutcome } from "../plans/supervisor-toolbox";
import { jsonResult, READ_ONLY } from "./tool-result";
import type { McpContext } from "./tool-result";

const DESCRIPTIONS: Record<SupervisorToolName, string> = {
  retry_task: "Re-queue a failed plan task. Applied directly.",
  update_task: "Rewrite a pending plan task's brief. Applied directly.",
  add_plan_dependency: "Make a pending plan task wait for another plan task. Applied directly.",
  add_plan_task: "Append one small fix-up task to the plan. Applied directly.",
  amend_contract:
    "Record a new contract and re-append it to every pending task's brief. Applied directly.",
  accept_verdict:
    "Record that a conformance review's gaps for a task are not real, or are acceptable, and " +
    "need no change. Not for real contract deviations: ask about those. Also records that a task " +
    "that reported `partial` and has a pull request needs no change. With `with`, record " +
    "that a person wants the interface mismatch between the two tasks left as it is.",
  ask_question:
    "Ask the person a question about this plan (with optional answer options and the one you " +
    "recommend). Use it for anything you may not do yourself and whenever you are unsure.",
};

/** Off-limits tools: registered so a request for one becomes a question. */
const REFUSED_TOOLS = ["cancel_task", "close_pr", "merge_pr", "change_config"] as const;

function toResult(outcome: ToolOutcome): CallToolResult {
  if (outcome.ok) return jsonResult({ ok: true, message: outcome.message, ...outcome.data });
  return { content: [{ type: "text", text: outcome.error }], isError: true };
}

/**
 * Build the supervisor-scoped server (not yet connected to a transport).
 *
 * @param ctx - Workspace context
 * @param toolbox - The turn's toolbox: every call goes through it
 */
export function createSupervisorMcpServer(ctx: McpContext, toolbox: SupervisorToolbox): McpServer {
  const server = new McpServer(
    { name: "devintern", version: VERSION },
    {
      instructions:
        "Plan supervisor tools. Act with the plan tools or ask the person with ask_question.",
    },
  );
  const planId = toolbox.planId;
  server.registerTool(
    "get_plan",
    {
      title: "Get plan",
      description:
        "The plan you supervise: tasks with live status, results and recent events. " +
        SHORTENED_PLAN_DESCRIPTION,
      inputSchema: { task: z.string().optional().describe(PLAN_TASK_DESCRIPTION) },
      annotations: READ_ONLY,
    },
    ({ task }) => {
      const read = readPlanForAgent(ctx.workspaceDir, planId, task);
      return read.ok ? jsonResult(read.document) : toResult(read);
    },
  );
  if (toolbox.readOnly) return server;
  for (const name of Object.keys(SUPERVISOR_TOOL_SCHEMAS) as SupervisorToolName[]) {
    server.registerTool(
      name,
      {
        title: name,
        description: DESCRIPTIONS[name],
        inputSchema: SUPERVISOR_TOOL_SCHEMAS[name].shape as z.ZodRawShape,
      },
      (input) => toResult(toolbox.call(name, input)),
    );
  }
  for (const name of REFUSED_TOOLS) {
    server.registerTool(
      name,
      {
        title: name,
        description:
          "Not available to the supervisor: calling it asks the person to decide instead.",
        inputSchema: { task: z.string().optional(), reason: z.string().optional() },
      },
      (input) => toResult(toolbox.call(name, input)),
    );
  }
  return server;
}
