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
import { registerPlanQuestionTools } from "./plan-question-tools";
import { registerPlanTools } from "./plan-tools";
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
  "Automation runs are proposed the same way, and so are tasks with propose_task. A person applies",
  "proposals. A coding agent handing agreed work to the worker calls delegate_task instead, which",
  "enqueues directly (when the workspace allows it) with a self-contained brief, then follows up",
  "with wait_for_tasks (bounded waits), get_task, and list_my_tasks.",
  "Existing ad-hoc tasks are controlled directly: get_task for the full brief, update_task to adjust",
  "a pending task (pass expectedEditCount from get_task), cancel_task to stop one, and",
  "clear_harness_limit when a harness is wrongly marked usage-limited.",
  "For multi-task work with dependencies, propose_plan stores a draft plan (goal, shared contract,",
  "tasks with briefs and dependsOn); a person enqueues it from the dashboard, or enqueue_plan does",
  "once they agree. Track it with get_plan, list_plans, and cancel_plan. A supervisor keeps an",
  "enqueued plan moving (retries, blocked dependents, judgment calls) and asks the person when",
  "unsure; pause_plan and resume_plan stop and restart it. Each finished task is checked against its",
  "brief (conformance review) and a final report closes the plan; get_plan returns both. Stay attached",
  "with wait_for_plan (bounded waits): it returns on completion, on a new question, or on timeout;",
  "relay open questions to the person (list_plan_questions) and pass their answer to",
  "answer_plan_question.",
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
  registerPlanQuestionTools(server, ctx);
  return server;
}
