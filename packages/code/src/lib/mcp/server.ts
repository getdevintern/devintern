/**
 * The DevIntern MCP server: read tools over the worker's state, workspace
 * config/env/usage tools, validation + proposal tools, and queue-control
 * tools. Config changes, new tasks, and automation runs are proposals that
 * wait for a person to apply them; the queue-control tools (edit a pending
 * task, cancel a task, clear a harness limit) act directly, like the CLI.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { VERSION } from "../cli/bootstrap";
import { registerProposalTools } from "./proposal-tools";
import { registerReadTools } from "./read-tools";
import { registerTaskTools } from "./task-tools";
import type { McpContext } from "./tool-result";
import { registerWorkspaceTools } from "./workspace-tools";

const INSTRUCTIONS = [
  "Tools for inspecting and configuring a DevIntern worker workspace.",
  "Read state with the list_/get_/read_ tools. Never edit files: to change workspace.toml, call",
  "get_workspace_config, edit the full text (keep __DEVINTERN_SECRET_<n>__ placeholders as they are),",
  "check it with validate_workspace_config, then call propose_workspace_change with the baseHash.",
  "New tasks and automation runs are proposed the same way. A person applies proposals.",
  "Existing ad-hoc tasks are controlled directly: get_task for the full brief, update_task to adjust",
  "a pending task (pass expectedEditCount from get_task), cancel_task to stop one, and",
  "clear_harness_limit when a harness is wrongly marked usage-limited.",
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
  return server;
}
