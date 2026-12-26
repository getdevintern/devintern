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
import { registerPageProposalTools, registerProposalTools } from "./proposal-tools";
import { registerReadTools } from "./read-tools";
import { registerTaskReadTools, registerTaskTools } from "./task-tools";
import type { McpContext } from "./tool-result";
import { registerConfigReadTools, registerWorkspaceTools } from "./workspace-tools";

const PAGE_INSTRUCTIONS = [
  "Tools for discussing one DevIntern run, pull request or automation from the dashboard.",
  "Read state with the list_/get_/read_ tools (get_run, read_run_log, read_run_artifact,",
  "list_agent_prs, get_automation_prompt, get_task). Propose follow-up work with propose_task, and",
  "ask DevIntern to change one of its open PRs with propose_pr_feedback. To change the workspace",
  "config, read it with get_workspace_config, check the edited text with validate_workspace_config,",
  "and submit it with propose_workspace_change. A person reviews and applies every proposal.",
].join(" ");

/**
 * Build the server with the tools of `ctx.profile` ("page" for page chats)
 * or, otherwise, of the MCP `profile` registered (every tool by default);
 * not yet connected to a transport.
 */
export function createDevinternMcpServer(
  ctx: McpContext,
  profile: McpProfile = DEFAULT_MCP_PROFILE,
): McpServer {
  const page = ctx.profile === "page";
  const server = new McpServer(
    { name: "devintern", version: VERSION },
    { instructions: page ? PAGE_INSTRUCTIONS : profileInstructions(profile) },
  );
  if (page) {
    registerReadTools(server, ctx);
    registerTaskReadTools(server, ctx);
    registerConfigReadTools(server, ctx);
    registerPageProposalTools(server, ctx);
    return server;
  }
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
