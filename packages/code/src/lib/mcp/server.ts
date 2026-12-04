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
import { registerDelegationTools } from "./delegation-tools";
import { registerPlanTools } from "./plan-tools";
import { registerPageProposalTools, registerProposalTools } from "./proposal-tools";
import { registerReadTools } from "./read-tools";
import { registerTaskReadTools, registerTaskTools } from "./task-tools";
import type { McpContext } from "./tool-result";
import { registerWorkspaceTools } from "./workspace-tools";

const INSTRUCTIONS = [
  "Tools for inspecting and configuring a DevIntern worker workspace.",
  "Read state with the list_/get_/read_ tools. Never edit files: to change workspace.toml, call",
  "get_workspace_config, edit the full text (keep __DEVINTERN_SECRET_<n>__ placeholders as they are),",
  "check it with validate_workspace_config, then call propose_workspace_change with the baseHash.",
  "Automation runs are proposed the same way, and so are tasks with propose_task. A person applies",
  "proposals. A coding agent handing agreed work to the worker calls delegate_task instead, which",
  "enqueues directly (when the workspace allows it) with a self-contained brief, then follows up",
  "with wait_for_tasks (bounded waits), get_task, and list_my_tasks.",
  "Existing ad-hoc tasks are controlled directly: get_task for the full brief, update_task to adjust",
  "a pending task (pass expectedEditCount from get_task), cancel_task to stop one, and",
  "clear_harness_limit when a harness is wrongly marked usage-limited.",
  "For multi-task work with dependencies, propose_plan stores a draft plan (goal, shared contract,",
  "tasks with briefs and dependsOn); a person enqueues it from the dashboard, or enqueue_plan does",
  "once they agree. Track it with get_plan, list_plans, and cancel_plan.",
  "Call get_usage_status before long work: when allPaused is true the agent subscription is rate-limited.",
].join(" ");

const PAGE_INSTRUCTIONS = [
  "Tools for discussing one DevIntern run, pull request or automation from the dashboard.",
  "Read state with the list_/get_/read_ tools (get_run, read_run_log, read_run_artifact,",
  "list_agent_prs, get_task). Propose follow-up work with propose_task, and ask DevIntern to change",
  "one of its open PRs with propose_pr_feedback. A person reviews and applies every proposal.",
  "Workspace configuration is not available here: the Workspace assistant changes it.",
].join(" ");

/**
 * Build the server for `ctx.profile` (default: every tool), not yet
 * connected to a transport.
 */
export function createDevinternMcpServer(ctx: McpContext): McpServer {
  const page = ctx.profile === "page";
  const server = new McpServer(
    { name: "devintern", version: VERSION },
    { instructions: page ? PAGE_INSTRUCTIONS : INSTRUCTIONS },
  );
  registerReadTools(server, ctx);
  if (page) {
    registerTaskReadTools(server, ctx);
    registerPageProposalTools(server, ctx);
    return server;
  }
  registerWorkspaceTools(server, ctx);
  registerProposalTools(server, ctx);
  registerTaskTools(server, ctx);
  registerDelegationTools(server, ctx);
  registerPlanTools(server, ctx);
  return server;
}
