/**
 * Queue-control MCP tools for ad-hoc tasks and harness limits: `get_task`,
 * `update_task`, `cancel_task`, and `clear_harness_limit`.
 *
 * Each wraps the same library function as its CLI command and dashboard route
 * (`worker task show|update`, `worker cancel`, `worker harness clear-limit`),
 * so validation, outcomes, and messages match on every surface. Unlike the
 * proposal tools these act directly, exactly like the operator running the
 * CLI on this host: the MCP server is a local process started by that
 * operator, so its actions are audited as `cli`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { InjectedTaskStore } from "../state/injected-tasks";
import { clearHarnessLimitAction, clearLimitFailureDetails } from "../worker/harness-limit";
import {
  cancelFailureDetails,
  cancelOutcomeSucceeded,
  cancelTaskAction,
} from "../workspace/cancel-task";
import { loadWorkspaceConfig } from "../workspace/config";
import { MAX_INJECTED_BODY_CHARS } from "../workspace/injected-enqueue";
import { workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import { collectInjectedTaskDetails } from "../workspace/task-show";
import {
  InjectedTaskEditError,
  parseDashboardTaskPatch,
  updateFailureDetails,
  updateInjectedTask,
} from "../workspace/task-update";
import { injectedDependenciesUnsupported } from "../workspace/worker-mode";
import { mergeUnobservableRepos } from "../workspace/dependency-hosts";
import type { InjectedTaskEditOptions } from "../workspace/task-update";
import { dependencyErrorCode } from "../cli/error-codes";
import {
  codedError,
  errorResult,
  jsonResult,
  mcpSteps,
  READ_ONLY,
  withToolError,
} from "./tool-result";
import { DependencyMode } from "./delegation-tools";
import type { McpContext } from "./tool-result";

/** Tools that change queue or worker state directly. */
const ACTS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const TaskKey = z.string().min(1).max(200).describe("Ad-hoc task key (`local-…`), from get_queue");

/** How long `cancel_task` waits for a running child to stop before answering. */
const CANCEL_WAIT_MS = 15_000;

function withTaskStore<T>(ctx: McpContext, fn: (store: InjectedTaskStore) => T): T {
  const store = new InjectedTaskStore(workspaceDbPath(ctx.workspaceDir));
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** Why dependencies are refused in this workspace, or undefined when allowed. */
function dependencyPolicy(ctx: McpContext): InjectedTaskEditOptions {
  try {
    const config = loadWorkspaceConfig(workspaceConfigPath(ctx.workspaceDir));
    const unsupported = injectedDependenciesUnsupported(config);
    return {
      ...(unsupported !== undefined ? { dependenciesUnsupported: unsupported } : {}),
      mergeUnobservable: mergeUnobservableRepos(config),
    };
  } catch {
    return {};
  }
}

function registerGetTask(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "get_task",
    {
      title: "Get task",
      description:
        "Full details of one ad-hoc task: the complete brief, edit history, dependency states, " +
        "pinned agent, recent runs, and whether its branch can be resumed. Same data as " +
        "`devintern worker task show <key> --json`.",
      inputSchema: { taskKey: TaskKey },
      outputSchema: withToolError(z.looseObject({ taskKey: z.string(), status: z.string() })),
      annotations: READ_ONLY,
    },
    async ({ taskKey }) => {
      const store = new InjectedTaskStore(workspaceDbPath(ctx.workspaceDir), { readonly: true });
      try {
        const details = await collectInjectedTaskDetails(store, ctx.workspaceDir, taskKey);
        return details ? jsonResult(details) : codedError(ctx, "not_found", `${taskKey} not found`);
      } finally {
        store.close();
      }
    },
  );
}

function registerUpdateTask(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "update_task",
    {
      title: "Update pending task",
      description:
        "Edit an ad-hoc task that is still pending (including one waiting on dependencies): its " +
        "title, brief, dependencies, dependency mode, or pinned harness/model/effort. Refused once " +
        "the worker has claimed it. Pass expectedEditCount (editCount from get_task) so an edit " +
        "made meanwhile is not overwritten. Same as `devintern worker task update`.",
      inputSchema: {
        taskKey: TaskKey,
        title: z.string().max(200).optional().describe("New task title (at most 200 characters)"),
        body: z
          .string()
          .optional()
          .describe(`Replacement brief (at most ${MAX_INJECTED_BODY_CHARS} characters)`),
        after: z.array(z.string()).optional().describe("Task keys to add as dependencies"),
        removeAfter: z.array(z.string()).optional().describe("Dependencies to remove"),
        clearAfter: z.boolean().optional().describe("Drop every dependency first"),
        dependencyMode: DependencyMode,
        harness: z.string().optional().describe("Pin the task to this agent harness"),
        model: z.string().optional().describe("Pin the task to this model"),
        effort: z.string().optional().describe("Reasoning effort: low, medium, or high"),
        expectedEditCount: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("editCount from get_task; the edit is refused if the task changed since"),
      },
      outputSchema: withToolError(z.looseObject({ taskKey: z.string(), outcome: z.string() })),
      annotations: ACTS,
    },
    ({ taskKey, expectedEditCount, ...patch }) => {
      const parsed = parseDashboardTaskPatch(patch);
      if (!parsed.ok) return codedError(ctx, "invalid_arguments", parsed.error);
      const policy = dependencyPolicy(ctx);
      try {
        return withTaskStore(ctx, (store) => {
          const report = updateInjectedTask(store, taskKey, parsed.fields, {
            actor: "cli",
            ...policy,
            ...(expectedEditCount !== undefined ? { expectedEditCount } : {}),
          });
          if (report.outcome !== "updated") {
            return errorResult(
              report.message,
              updateFailureDetails(report.outcome, taskKey, mcpSteps(ctx)),
            );
          }
          return jsonResult({
            taskKey: report.taskKey,
            outcome: report.outcome,
            message: report.message,
            ...(report.warning ? { warning: report.warning } : {}),
            ...(report.task
              ? {
                  editCount: report.task.editCount,
                  dependsOn: report.task.dependsOn,
                  ...(report.task.dependencyState
                    ? { dependencyState: report.task.dependencyState }
                    : {}),
                  ...(report.task.agent ? { agent: report.task.agent } : {}),
                }
              : {}),
          });
        });
      } catch (error) {
        if (error instanceof InjectedTaskEditError) {
          return codedError(ctx, dependencyErrorCode(error.message), error.message);
        }
        throw error;
      }
    },
  );
}

function registerCancelTask(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "cancel_task",
    {
      title: "Cancel task",
      description:
        "Cancel an ad-hoc task. A pending task is withdrawn. A running task's agent is stopped by " +
        "the worker (SIGTERM, then SIGKILL after a grace period) and its branch is kept, so it " +
        "can be resumed later. Returns `cancelling` when the stop is still in progress. Same as " +
        "`devintern worker cancel`.",
      inputSchema: {
        taskKey: TaskKey,
        reason: z.string().max(500).optional().describe("Why, recorded on the task"),
      },
      outputSchema: withToolError(
        z.looseObject({
          taskKey: z.string(),
          outcome: z.string(),
          message: z.string(),
        }),
      ),
      annotations: { ...ACTS, destructiveHint: true },
    },
    async ({ taskKey, reason }) => {
      const store = new InjectedTaskStore(workspaceDbPath(ctx.workspaceDir));
      try {
        const report = await cancelTaskAction({
          store,
          workspaceDir: ctx.workspaceDir,
          taskKey,
          actor: "cli",
          ...(reason?.trim() ? { reason: reason.trim() } : {}),
          waitMs: CANCEL_WAIT_MS,
        });
        return cancelOutcomeSucceeded(report.outcome)
          ? jsonResult(report)
          : errorResult(report.message, cancelFailureDetails(report, mcpSteps(ctx)));
      } finally {
        store.close();
      }
    },
  );
}

function registerClearHarnessLimit(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "clear_harness_limit",
    {
      title: "Clear harness usage limit",
      description:
        "Clear a falsely recorded usage-limit window for one agent harness (or set one with " +
        "until), so the worker switches back to its highest-priority harness without a restart. " +
        "A real limit is simply hit again. Same as `devintern worker harness clear-limit`.",
      inputSchema: {
        harness: z.string().min(1).describe("Harness name, as in get_usage_status"),
        until: z.iso
          .datetime({ offset: true })
          .optional()
          .describe("Set a window ending at this ISO-8601 time instead of clearing"),
      },
      outputSchema: withToolError(
        z.looseObject({
          harness: z.string(),
          cleared: z.boolean(),
          workerRunning: z.boolean(),
          message: z.string(),
        }),
      ),
      annotations: ACTS,
    },
    async ({ harness, until }) => {
      const outcome = await clearHarnessLimitAction({
        workspaceDir: ctx.workspaceDir,
        dbPath: workspaceDbPath(ctx.workspaceDir),
        harness,
        actor: "cli",
        ...(until !== undefined ? { untilMs: Date.parse(until) } : {}),
      });
      return outcome.ok
        ? jsonResult(outcome.result)
        : errorResult(outcome.error, clearLimitFailureDetails(outcome, harness, mcpSteps(ctx)));
    },
  );
}

/** Register only `get_task` (the page-chat tool set reads tasks but never changes them). */
export function registerTaskReadTools(server: McpServer, ctx: McpContext): void {
  registerGetTask(server, ctx);
}

/** Register the queue-control tools. */
export function registerTaskTools(server: McpServer, ctx: McpContext): void {
  registerGetTask(server, ctx);
  registerUpdateTask(server, ctx);
  registerCancelTask(server, ctx);
  registerClearHarnessLimit(server, ctx);
}
