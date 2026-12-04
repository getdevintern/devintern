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
import { registerProposalTools } from "./proposal-tools";
import { registerReadTools } from "./read-tools";
import { registerTaskTools } from "./task-tools";
import type { McpContext } from "./tool-result";
import { registerWorkspaceTools } from "./workspace-tools";

const INSTRUCTIONS = [
  "Tools for inspecting and configuring a DevIntern worker workspace.",
  'Start with get_overview for "how is the worker doing?", then go narrower: get_queue (queue contents),',
  "get_worker_status (daemon health), get_stats (throughput and cost over time), get_env_status (missing",
  "credentials), get_usage_status (agent rate limits). Read other state with the list_/get_/read_ tools.",
  "Never edit files: to change workspace.toml, call",
  "get_workspace_config, edit the full text (keep __DEVINTERN_SECRET_<n>__ placeholders as they are),",
  "check it with validate_workspace_config, then call propose_workspace_change with the baseHash.",
  "Automation runs are proposed the same way. To queue a task, one rule: a coding agent handing off agreed",
  "work calls delegate_task, which enqueues directly when [mcp].allow_direct_delegation allows it;",
  "when a person must approve, call propose_task (or propose_plan for several tasks) and they apply it.",
  "Give delegate_task a self-contained brief, then follow up",
  "with wait_for_tasks (bounded waits), get_task, and list_my_tasks.",
  "Existing ad-hoc tasks are controlled directly: get_task for the full brief, update_task to adjust",
  "a pending task (pass expectedEditCount from get_task), cancel_task to stop one, and",
  "clear_harness_limit when a harness is wrongly marked usage-limited.",
  "For multi-task work with dependencies, propose_plan stores a draft plan (goal, shared contract,",
  "tasks with briefs and dependsOn); a person enqueues it from the dashboard, or enqueue_plan does",
  "once they agree. Track it with get_plan, list_plans, and cancel_plan.",
  "Call get_usage_status before long work: when allPaused is true the agent subscription is rate-limited.",
].join(" ");

/** Build the server with every tool registered (not yet connected to a transport). */
export function createDevinternMcpServer(ctx: McpContext): McpServer {
  const server = new McpServer(
    { name: "devintern", version: VERSION },
    { instructions: INSTRUCTIONS },
  );
  registerReadTools(server, ctx);
  registerWorkspaceTools(server, ctx);
  registerProposalTools(server, ctx);
  registerTaskTools(server, ctx);
  registerDelegationTools(server, ctx);
  registerPlanTools(server, ctx);
  return server;
}
