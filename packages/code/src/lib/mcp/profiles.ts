/**
 * MCP tool profiles. `full` registers every tool (the default, and what the
 * dashboard assistant bridge uses); `delegate` registers only the tools a
 * coding agent needs to hand work to the worker and follow it.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";

/** Profile names `devintern mcp --profile` accepts. */
export const MCP_PROFILES = ["full", "delegate"] as const;

export type McpProfile = (typeof MCP_PROFILES)[number];

export const DEFAULT_MCP_PROFILE: McpProfile = "full";

/** Environment variable that picks the profile when `--profile` is not passed. */
export const MCP_PROFILE_ENV = "DEVINTERN_MCP_PROFILE";

/**
 * The `delegate` tool set. The plan tools are included because handing off
 * dependent work (`propose_plan` / `enqueue_plan`, tracked with `get_plan`,
 * `list_plans`, `cancel_plan`) is part of the same hand-off flow as
 * `delegate_task`. `get_proposal` / `list_proposals` follow up on `propose_task`.
 */
const DELEGATE_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "wait_for_tasks",
  "get_task",
  "list_my_tasks",
  "update_task",
  "cancel_task",
  "get_overview",
  "propose_task",
  "get_proposal",
  "list_proposals",
  "propose_plan",
  "enqueue_plan",
  "get_plan",
  "list_plans",
  "cancel_plan",
  "wait_for_plan",
  "list_plan_questions",
  "answer_plan_question",
  "instruct_plan_supervisor",
]);

export function isMcpProfile(value: string): value is McpProfile {
  return (MCP_PROFILES as readonly string[]).includes(value);
}

interface ToolText {
  description?: string;
  /** Input field name to its `.describe()` text. */
  fields?: Record<string, string>;
}

const TASK_KEY_TEXT: ToolText = {
  fields: {
    taskKey:
      "Ad-hoc task key (`local-…`), from delegate_task, list_my_tasks, or " +
      "`devintern worker queue --json`",
  },
};

/**
 * Replaces the shared tool text on `delegate` wherever it names a tool that
 * profile does not register. Update an entry along with the text it replaces.
 */
const DELEGATE_TOOL_TEXT: ReadonlyMap<string, ToolText> = new Map<string, ToolText>([
  [
    "get_overview",
    {
      description: [
        "How is the worker doing? Start here: returns capacity, harness chain health, config status,",
        "and tracker poll freshness in one call. For detail, use the CLI: `devintern worker queue --json`",
        "for queue contents, `devintern worker status --json` for daemon and process health,",
        "`devintern worker stats --json` for throughput and cost over time, and",
        "`devintern worker doctor --json` for missing credentials or tools.",
      ].join(" "),
    },
  ],
  [
    "propose_task",
    {
      fields: {
        suggestionId:
          "id from `devintern worker runs suggestions <parentRunId> --json` when the task delegates " +
          "one of that run's suggestions (needs parentRunId); applying marks it delegated",
      },
    },
  ],
  [
    "get_proposal",
    {
      description:
        "One proposal with its kind, status, timestamps, and outcome: outcome.state is pending, " +
        "applying, applied, discarded, failed (pending after a failed apply; outcome.error says " +
        "why, e.g. a baseHash conflict) or stale (an interrupted apply). Applied task proposals " +
        "carry outcome.taskKey, config changes outcome.configHash and outcome.reload. A started " +
        "automation run is reported as applied with its summary; the run id is not known when " +
        "the run is triggered, so find it with `devintern worker runs --automation <id> --json`. " +
        "Read-only; a person applies or discards.",
    },
  ],
  ["get_task", TASK_KEY_TEXT],
  ["update_task", TASK_KEY_TEXT],
  ["cancel_task", TASK_KEY_TEXT],
  [
    "delegate_task",
    {
      fields: {
        repo: "[[repos]] name; an unknown one fails with unknown_repo, whose nextSteps name the closest repo",
      },
    },
  ],
]);

interface ToolConfig {
  description?: string;
  inputSchema?: Record<string, z.ZodType>;
}

/** `config` with the `delegate` profile's text for `name` applied. */
function delegateConfig(name: string, config: ToolConfig): ToolConfig {
  const text = DELEGATE_TOOL_TEXT.get(name);
  if (!text) return config;
  const inputSchema = { ...config.inputSchema };
  for (const [field, description] of Object.entries(text.fields ?? {})) {
    const schema = inputSchema[field];
    if (!schema) throw new Error(`delegate text for unknown input ${name}.${field}`);
    inputSchema[field] = schema.describe(description);
  }
  return { ...config, description: text.description ?? config.description, inputSchema };
}

/**
 * Wrap `server` so only the tools a profile includes get registered, with that
 * profile's text. `full` returns the server itself.
 */
export function profileRegistrar(server: McpServer, profile: McpProfile): McpServer {
  if (profile === "full") return server;
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (name: string, config: ToolConfig, handler: unknown) => {
          if (!DELEGATE_TOOLS.has(name)) return undefined;
          return (target.registerTool as (...args: unknown[]) => unknown).call(
            target,
            name,
            delegateConfig(name, config),
            handler,
          );
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Server `instructions` text that names only tools the profile registers. */
export function profileInstructions(profile: McpProfile): string {
  if (profile === "delegate") return DELEGATE_INSTRUCTIONS;
  return FULL_INSTRUCTIONS;
}

const DELEGATE_INSTRUCTIONS = [
  "Tools for handing agreed implementation work to a DevIntern worker and following it.",
  "To queue a task, a coding agent handing off agreed work calls delegate_task, which enqueues directly",
  "when [mcp].allow_direct_delegation allows it; when a person must approve, call propose_task (or",
  "propose_plan for several tasks) and they apply it.",
  "Give delegate_task a self-contained brief, then follow up",
  "with wait_for_tasks (bounded waits), get_task, and list_my_tasks.",
  "Existing ad-hoc tasks are controlled directly: get_task for the full brief, update_task to adjust",
  "a pending task (pass expectedEditCount from get_task), and cancel_task to stop one.",
  "For multi-task work with dependencies, propose_plan stores a draft plan (goal, shared contract,",
  "tasks with briefs and dependsOn); a person enqueues it from the dashboard, or enqueue_plan does",
  "once they agree. Track it with get_plan, list_plans, and cancel_plan. Stay attached with",
  "wait_for_plan (bounded waits): it returns on completion, on a new question, or on timeout; relay",
  "open questions to the person (list_plan_questions) and pass their answer to answer_plan_question.",
  'Call get_overview for "how is the worker doing?" (queue, daemon health, and agent rate limits:',
  "when allPaused is true the agent subscription is rate-limited). This profile has no workspace",
  "config, run, log, or stats tools; restart the server with --profile full to inspect or configure the worker.",
].join(" ");

const FULL_INSTRUCTIONS = [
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
  "once they agree. Track it with get_plan, list_plans, and cancel_plan. A supervisor keeps an",
  "enqueued plan moving (retries, blocked dependents, judgment calls) and asks the person when",
  "unsure; pause_plan and resume_plan stop and restart it. Each finished task is checked against its",
  "brief (conformance review) and a final report closes the plan; get_plan returns both. Stay attached",
  "with wait_for_plan (bounded waits): it returns on completion, on a new question, or on timeout;",
  "relay open questions to the person (list_plan_questions) and pass their answer to",
  "answer_plan_question. To change a running plan, relay the person's request with",
  "instruct_plan_supervisor: the supervisor acts within its usual rules and asks when unsure.",
  "Call get_usage_status before long work: when allPaused is true the agent subscription is rate-limited.",
].join(" ");
