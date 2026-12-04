/**
 * The DevIntern MCP server: read tools over the worker's state, workspace
 * config/env/usage tools, validation + proposal tools, queue-control tools,
 * and delegation tools. Config changes and automation runs are proposals that
 * wait for a person to apply them; the queue-control tools (edit a pending
 * task, cancel a task, clear a harness limit) and `delegate_task` act
 * directly, like the CLI (`delegate_task` unless `[mcp]
 * allow_direct_delegation = false`; `propose_task` is the reviewed path).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { VERSION } from "../cli/bootstrap";
import { DEFAULT_MCP_PROFILE, profileInstructions, profileRegistrar } from "./profiles";
import type { McpProfile } from "./profiles";
import { registerDelegationTools } from "./delegation-tools";
import { registerPlanQuestionTools } from "./plan-question-tools";
import { registerPlanTools } from "./plan-tools";
import { registerProposalTools } from "./proposal-tools";
import { registerReadTools } from "./read-tools";
import { registerTaskTools } from "./task-tools";
import type { McpContext } from "./tool-result";
import { registerWorkspaceTools } from "./workspace-tools";

/**
 * Build the server with the profile's tools registered (every tool by default;
 * not yet connected to a transport).
 */
export function createDevinternMcpServer(
  ctx: McpContext,
  profile: McpProfile = DEFAULT_MCP_PROFILE,
): McpServer {
  const server = new McpServer(
    { name: "devintern", version: VERSION },
    { instructions: profileInstructions(profile) },
  );
  const target = profileRegistrar(server, profile);
  registerReadTools(target, ctx);
  registerWorkspaceTools(target, ctx);
  registerProposalTools(target, ctx);
  registerTaskTools(target, ctx);
  registerDelegationTools(target, ctx);
  registerPlanTools(target, ctx);
  registerPlanQuestionTools(target, ctx);
  return server;
}
