/**
 * Read-only MCP tools over the worker's dashboard data.
 *
 * Every tool runs {@link readWorkerDocument}, the function behind
 * `devintern worker <runs|stats|...> --json`, so a tool's result is exactly
 * that command's JSON (and the matching dashboard `GET /api/...` body). The one
 * exception is `list_automations`: it returns a preview and the length of each
 * prompt instead of its text, so the result fits in one tool result.
 * Output schemas type the fields an assistant relies on and allow the rest.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { ADVISOR_STATUSES, OPPORTUNITY_STATUSES } from "../advisor/types";
import { RUN_ORIGINS, RUN_STATUSES } from "../observability/dashboard-run-filters";
import { readWorkerDocument } from "../worker/dashboard-read-cli";
import type { WorkerReadKey, WorkerReadValues } from "../worker/dashboard-read-cli";
import { PROMPT_PREVIEW_FIELDS, withPromptPreview } from "./prompt-preview";
import { overviewDescription } from "./shared-descriptions";
import { codedError, jsonResult, READ_ONLY, withToolError } from "./tool-result";
import type { McpContext } from "./tool-result";

const RunSchema = z.looseObject({
  id: z.number(),
  status: z.string(),
  origin: z.string(),
  startedAt: z.number(),
});

const RunId = z.number().int().positive().describe("Run id, as listed by list_runs");

/** The part of the `worker automations --json` document `list_automations` rewrites. */
const AutomationsDocument = z.looseObject({
  automations: z.array(z.looseObject({ prompt: z.string() })),
});

const ENVELOPE = { schema: z.string(), version: z.number(), result: z.string() };

interface ReadQuery {
  key: WorkerReadKey;
  values?: WorkerReadValues;
  positionals?: string[];
}

/** A read tool: its input, output, and how the input maps onto the CLI command. */
interface ReadToolSpec<Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: Shape;
  output: z.ZodObject;
  query: (args: z.infer<z.ZodObject<Shape>>) => ReadQuery;
  /** Rewrite the CLI document before it is returned (default: unchanged). */
  shape?: (document: unknown) => unknown;
}

/** A read tool with its argument parsing bound in, so tools of any shape share one list. */
interface ReadTool {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  output: z.ZodObject;
  /** Parse raw tool arguments and map them onto the CLI command. */
  toQuery: (args: unknown) => ReadQuery;
  shape?: (document: unknown) => unknown;
}

function readTool<Shape extends z.ZodRawShape>(spec: ReadToolSpec<Shape>): ReadTool {
  const parser = z.object(spec.input);
  return { ...spec, toQuery: (args) => spec.query(parser.parse(args ?? {})) };
}

/** Flag values from optional tool arguments (unset ones are omitted, numbers stringified). */
function flags(entries: Record<string, string | number | undefined>): WorkerReadValues {
  const values: WorkerReadValues = {};
  for (const [flag, value] of Object.entries(entries)) {
    if (value !== undefined) values[flag] = String(value);
  }
  return values;
}

const READ_TOOLS: ReadTool[] = [
  readTool({
    name: "list_runs",
    title: "List runs",
    description: [
      "List recorded worker runs, newest first, as `devintern worker runs --json`, with total for paging.",
      "Filters combine with AND; with none it lists every run. Use get_run for one run's stages,",
      "logs, and artifacts, and list_my_tasks for tasks you delegated.",
    ].join(" "),
    input: {
      automation: z.string().optional().describe("Only runs of this automation id"),
      origin: z
        .enum(RUN_ORIGINS)
        .optional()
        .describe("Only runs started from this source, e.g. task, scheduled, ci_fix, manual"),
      status: z
        .enum(RUN_STATUSES)
        .optional()
        .describe("Only runs in this state; in_progress runs are still executing"),
      taskKey: z.string().optional().describe("Only runs of this task key"),
      limit: z.number().int().min(1).max(200).optional().describe("Page size (default 50)"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Runs to skip for paging (default 0); compare with total"),
    },
    output: z.looseObject({ runs: z.array(RunSchema), total: z.number() }),
    query: (args) => ({
      key: "runs",
      values: flags({
        automation: args.automation,
        origin: args.origin,
        status: args.status,
        "task-key": args.taskKey,
        limit: args.limit,
        offset: args.offset,
      }),
    }),
  }),
  readTool({
    name: "get_run",
    title: "Get run",
    description: [
      "Get one run with its stages, retry eligibility, harness log names, artifact ids, and the follow-up",
      "`suggestions` it reported",
      "(`devintern worker runs show <id> --json`). Use it after list_runs; its harnessLogs feed",
      "read_run_log and its artifacts feed read_run_artifact.",
    ].join(" "),
    input: { runId: RunId },
    output: z.looseObject({
      run: RunSchema,
      stages: z.array(z.looseObject({ stage: z.string(), status: z.string() })),
      retry: z.looseObject({ eligible: z.boolean() }),
      harnessLogs: z.array(z.looseObject({ name: z.string(), size: z.number() })),
      artifacts: z.array(z.looseObject({ id: z.string(), name: z.string() })),
    }),
    query: (args) => ({ key: "runs show", positionals: [String(args.runId)] }),
  }),
  readTool({
    name: "get_run_suggestions",
    title: "Get run suggestions",
    description:
      "The follow-up suggestions an automation run reported in its final report (kind task, config or note), with their ids and status (open, delegated, dismissed). " +
      "Turn a task suggestion into work with propose_task, passing parentRunId and suggestionId so applying it marks the suggestion delegated. " +
      "Runs without a suggestions block return none: read the report (get_run) and propose candidates yourself.",
    input: { runId: RunId },
    output: z.looseObject({
      suggestions: z.array(
        z.looseObject({
          id: z.string(),
          kind: z.enum(["task", "config", "note"]),
          title: z.string(),
          body: z.string(),
          status: z.enum(["open", "delegated", "dismissed"]),
        }),
      ),
    }),
    query: (args) => ({ key: "runs suggestions", positionals: [String(args.runId)] }),
  }),
  readTool({
    name: "read_run_log",
    title: "Read run log",
    description: [
      "Read the redacted tail of one harness (agent transcript) log of a run; names come from",
      "get_run's harnessLogs. Use it to see what the agent did in that run; use read_worker_logs",
      "for the worker process itself. truncated: true means earlier output was cut.",
    ].join(" "),
    input: { runId: RunId, name: z.string().min(1).describe("Log name from get_run") },
    output: z.looseObject({
      name: z.string(),
      content: z.string(),
      truncated: z.boolean(),
      totalBytes: z.number(),
    }),
    query: (args) => ({ key: "runs logs", positionals: [String(args.runId), args.name] }),
  }),
  readTool({
    name: "read_run_artifact",
    title: "Read run artifact",
    description: [
      "Read the redacted content of one run artifact; ids come from get_run's artifacts.",
      "Binary content comes back as null, and truncated: true means the text was cut.",
    ].join(" "),
    input: { runId: RunId, artifactId: z.string().min(1).describe("Artifact id from get_run") },
    output: z.looseObject({
      name: z.string(),
      content: z.string().nullable(),
      truncated: z.boolean(),
      totalBytes: z.number(),
    }),
    query: (args) => ({
      key: "runs artifacts",
      positionals: [String(args.runId), args.artifactId],
    }),
  }),
  readTool({
    name: "list_automations",
    title: "List automations",
    description: [
      "List the configured automations and estimations with schedule, enabled flag, next due time,",
      "and last run. Use it to find an automation id for list_runs or propose_run_automation",
      "(which asks a person to run one now); it does not run anything. Prompts are cut to",
      "promptPreview, with the full length in promptChars: read the full text of one, from a prompt",
      "file or inline, with get_automation_prompt (inline prompts are also in the workspace.toml",
      "text of get_workspace_config, where that tool is available).",
    ].join(" "),
    input: {},
    output: z.looseObject({
      automations: z.array(
        z.looseObject({
          id: z.string(),
          kind: z.string(),
          enabled: z.boolean(),
          ...PROMPT_PREVIEW_FIELDS,
        }),
      ),
    }),
    query: () => ({ key: "automations" }),
    shape: (document) => {
      const parsed = AutomationsDocument.parse(document);
      return { ...parsed, automations: parsed.automations.map(withPromptPreview) };
    },
  }),
  readTool({
    name: "get_stats",
    title: "Get stats",
    description: [
      "How did runs go over a time window? Summarizes run counts and outcomes, as `devintern worker stats --json`.",
      "`prOutcomes` compares the PRs opened in the window by the harness and model that implemented them.",
      "`splitComparisons` compares the models of each routing split over the tasks it assigned, failed ones included; absent without any. When `tooFewTasks` is true, do not draw a conclusion from it.",
      "`automations` lists what each automation did: runs, PRs opened and merged, tasks it delegated, and run time (`runMs`). One that opens no PRs may deliver tasks or reports instead.",
      "`agentUsage` breaks agent time and tokens down by step, harness, and model.",
      "Use it for throughput and trends; use list_runs for individual runs, get_overview for current",
      "health, and get_usage_status for agent rate limits.",
    ].join(" "),
    input: {
      window: z
        .enum(["7d", "30d", "90d", "all"])
        .optional()
        .describe("Look-back window: last 7, 30, or 90 days, or all recorded runs (default 30d)"),
    },
    output: z.looseObject({ window: z.string(), stats: z.looseObject({}).nullable() }),
    query: (args) => ({ key: "stats", values: flags({ window: args.window }) }),
  }),
  readTool({
    name: "get_advisor_findings",
    title: "Get advisor findings",
    description: [
      "What keeps going wrong in this workspace? Lists recurring problems found from recorded runs and",
      "schedules, each with its numbers and example runs, as `devintern worker advise --json`.",
      "status fixed means marked as fixed (fixedAt) with too few later runs (laterRuns) to tell.",
      "skipped names the checks, or single automations (key), that had too little data. It changes nothing: use get_run on the",
      "evidence to find the cause, and get_stats for plain totals.",
      "opportunities are not problems: automations, connections and worker features a repository could gain from, with the evidence;",
      "moreOpportunities counts those over the limit. Only a person decides to act on one.",
      "results counts what recently added automations delivered since addedAt; a quiet one can be healthy.",
    ].join(" "),
    input: {
      all: z
        .boolean()
        .optional()
        .describe("Also return dismissed, fixed and resolved ones (default: open only)"),
    },
    output: z.looseObject({
      evaluatedAt: z.number(),
      windowDays: z.number(),
      findings: z.array(
        z.looseObject({
          key: z.string(),
          severity: z.enum(["info", "warning"]),
          status: z.enum(ADVISOR_STATUSES),
          title: z.string(),
          detail: z.string(),
        }),
      ),
      skipped: z.array(
        z.looseObject({ check: z.string(), key: z.string().optional(), reason: z.string() }),
      ),
      opportunities: z
        .array(
          z.looseObject({
            key: z.string(),
            status: z.enum(OPPORTUNITY_STATUSES),
            repo: z.string(),
            title: z.string(),
            detail: z.string(),
            action: z.looseObject({ kind: z.string() }),
          }),
        )
        .optional(),
      moreOpportunities: z.number().optional(),
      results: z
        .array(
          z.looseObject({
            key: z.string(),
            status: z.enum(["open", "dismissed"]),
            automationId: z.string(),
            title: z.string(),
            detail: z.string(),
            addedAt: z.number(),
          }),
        )
        .optional(),
    }),
    query: (args) => ({ key: "advise", values: { all: args.all } }),
  }),
  readTool({
    name: "list_agent_prs",
    title: "List agent PRs",
    description: [
      "List the pull/merge requests the agent opened, either still open or recently merged, with repo,",
      "number, and URL. Use list_my_tasks for the PRs of tasks you delegated, and get_worker_status",
      "for PR counts only.",
    ].join(" "),
    input: {
      state: z
        .enum(["open", "merged"])
        .optional()
        .describe(
          "open lists PRs awaiting merge; merged lists recently merged ones (default open)",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Maximum merged PRs to return; ignored when state is open"),
    },
    output: z.looseObject({
      prs: z.array(z.looseObject({ repo: z.string(), prNumber: z.number(), prUrl: z.string() })),
    }),
    query: (args) => ({ key: "prs", values: flags({ state: args.state, limit: args.limit }) }),
  }),
  readTool({
    name: "get_queue",
    title: "Get queue",
    description: [
      "What is waiting to run? Lists work queued but not started: ad-hoc tasks, retries, webhooks,",
      "and due automations. Use get_worker_status for queue counts only, list_runs for work already",
      "started, and get_task for one delegated task.",
    ].join(" "),
    input: {},
    output: z.looseObject({
      items: z.array(z.looseObject({ kind: z.string(), title: z.string() })),
      total: z.number(),
    }),
    query: () => ({ key: "queue" }),
  }),
  readTool({
    name: "get_worker_status",
    title: "Get worker status",
    description: [
      "Is the worker process alive? Returns whether it is running, with durable queue counts, agent PR",
      "counts, poll cursors, and daily caps. Use get_overview for harness and config health,",
      "get_queue for the queued items, and read_worker_logs when the worker misbehaves.",
    ].join(" "),
    input: {},
    output: z.looseObject({ ...ENVELOPE, worker: z.looseObject({ status: z.string() }) }),
    query: () => ({ key: "status" }),
  }),
  readTool({
    name: "get_overview",
    title: "Get overview",
    description: overviewDescription(
      [
        "Then call a narrower tool for detail: get_queue for",
        "queue contents, get_worker_status for daemon and process health, get_stats for throughput and",
        "cost over time, get_env_status for missing credentials or tools, get_usage_status for agent",
        "rate limits.",
      ].join(" "),
    ),
    input: {},
    output: z.looseObject({
      ...ENVELOPE,
      worker: z.looseObject({ status: z.string() }),
      config: z.looseObject({ path: z.string(), status: z.string() }),
    }),
    query: () => ({ key: "overview" }),
  }),
  readTool({
    name: "read_worker_logs",
    title: "Read worker logs",
    description: [
      "Read the most recent worker process log entries, oldest first, to diagnose why the worker",
      "is not picking up or finishing work. Use read_run_log for one run's agent transcript and",
      "get_worker_status for liveness. lines selects the newest entries first and level filters",
      "within them, so a level can return fewer than lines.",
    ].join(" "),
    input: {
      lines: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe(
          "How many of the newest entries to consider, before level filtering (default 500)",
        ),
      level: z
        .enum(["all", "info", "warn", "error"])
        .optional()
        .describe("Keep only entries of exactly this level (all keeps every level; default all)"),
    },
    output: z.looseObject({
      available: z.boolean(),
      entries: z.array(z.looseObject({ level: z.string(), message: z.string() })),
      truncated: z.boolean(),
    }),
    query: (args) => ({ key: "logs", values: flags({ lines: args.lines, level: args.level }) }),
  }),
];

/** Register every read tool on `server`. */
export function registerReadTools(server: McpServer, ctx: McpContext): void {
  for (const tool of READ_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        outputSchema: withToolError(tool.output),
        annotations: READ_ONLY,
      },
      (args: unknown) => {
        const query = tool.toQuery(args);
        const outcome = readWorkerDocument(
          ctx.workspaceDir,
          query.key,
          query.values,
          query.positionals,
        );
        return outcome.ok
          ? jsonResult(tool.shape ? tool.shape(outcome.document) : outcome.document)
          : codedError(ctx, outcome.code, outcome.error, { missing: "run" });
      },
    );
  }
}
