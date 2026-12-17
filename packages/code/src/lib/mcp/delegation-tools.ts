/**
 * Delegation MCP tools for a coding agent working with a person in a terminal:
 * `delegate_task`, `wait_for_tasks`, and `list_my_tasks` (`get_task`,
 * `update_task`, and `cancel_task` live in `task-tools.ts`).
 *
 * `delegate_task` enqueues directly through `devintern worker add`
 * (`runWorkerAdd`, the injected-enqueue path), so validation, the body limit,
 * idempotency, run lineage (`DEVINTERN_RUN_ID`), and the `--json` body are the
 * CLI's. The host's own tool-approval prompt is the confirmation step; an
 * operator who wants a person to apply every task sets
 * `[mcp] allow_direct_delegation = false`, and the agent then uses
 * `propose_task`. `wait_for_tasks` is `devintern worker wait` with a capped
 * deadline, so one tool call cannot hang a session.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { existsSync } from "fs";
import { z } from "zod";

import type { AgentSelection } from "../agent/selection";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTaskFilter } from "../state/injected-tasks";
import { parseRunId, RUN_ID_ENV } from "../state/run-outputs";
import { listDelegatedTasks } from "../workspace/delegated-tasks";
import { MAX_INJECTED_BODY_CHARS } from "../workspace/injected-enqueue";
import { directDelegationRefusal, MAX_MCP_WAIT_SECONDS } from "../workspace/mcp-settings";
import { workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import { parseAgentEdit } from "../workspace/task-update";
import { waitForTaskKeys } from "../workspace/wait-command";
import { ERROR_CODES } from "../cli/error-codes";
import type { ErrorDetails } from "../cli/error-codes";
import { codedError, errorResult, jsonResult, READ_ONLY, withToolError } from "./tool-result";
import type { McpContext } from "./tool-result";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** Most tasks one `list_my_tasks` call returns. */
const MAX_LISTED_TASKS = 50;

/** How far back `list_my_tasks` looks when given no filter and no parent run. */
const DEFAULT_LIST_MINUTES = 24 * 60;

/** How often a long wait reports progress to a client that asked for it. */
const WAIT_PROGRESS_INTERVAL_MS = 15_000;

/** `worker add` rejects a flag value that starts with a dash. */
const flagValue = (label: string) =>
  z
    .string()
    .min(1)
    .max(200)
    .refine((value) => !value.startsWith("-"), `${label} must not start with "-"`);

const TaskKeys = z
  .array(z.string().min(1).max(200))
  .min(1)
  .max(50)
  .describe("Ad-hoc task keys (`local-…`) returned by delegate_task or list_my_tasks");

/** `dependencyMode` input shared by delegate_task and update_task. */
export const DependencyMode = z
  .enum(["merged", "stacked"])
  .optional()
  .describe(
    "stacked: once a same-repo dependency succeeded, branch from its branch and open this PR " +
      "against it; the worker retargets and rebases the PR after the dependency merges. " +
      "merged: wait for the dependency's PR to merge. Default: the workspace's " +
      "[defaults].dependency_mode",
  );

const DELEGATE_DESCRIPTION = [
  "Enqueue an ad-hoc task for a workspace repo, exactly like `devintern worker add --json`:",
  "a DevIntern worker implements it in its own checkout and usually opens a PR.",
  "Choose it over propose_task (and propose_plan) when `[mcp].allow_direct_delegation` is on and",
  "you are a coding agent handing off work the user agreed to; when a human must approve first,",
  "use propose_task instead. Prefer independent pieces that can be",
  "reviewed separately. The brief must be self-contained: the worker does not see this chat,",
  "uncommitted edits, or local-only files, so include the goal, relevant files, acceptance",
  "criteria, scope limits, and verification commands, and push commits it depends on.",
  `The body is limited to ${MAX_INJECTED_BODY_CHARS} characters.`,
  "Pass a stable idempotencyKey so a retry returns the same task (deduplicated: true) instead of",
  "a second one. For dependent work, enqueue each step now with after: [earlier taskKey]",
  "(any repo in the workspace; a step in another repo waits for that PR to merge) instead of",
  "waiting. Each task opens its own PR from its own branch; it cannot push to an existing PR.",
  "To branch from an existing remote branch and open the PR into it, put a",
  "`Target branch: <branch>` line in the body (it overrides stacking).",
  "Success means queued, not implemented: follow up with",
  "wait_for_tasks or get_task. When this is refused because direct delegation is off, use",
  "propose_task.",
  "When T3CODE_THREAD_ID is set in your shell (you are inside a T3 Code thread), pass",
  "thread_id with that value so the worker reports the settled result back to this thread;",
  "pass notify_thread: false to opt out of reporting.",
].join(" ");

const WAIT_DESCRIPTION = [
  "Wait until ad-hoc tasks settle and return each one's status and structured result",
  "(outcome, prUrl, verification caveats, error), like `devintern worker wait --json`.",
  "Only wait when the next step needs the outcome. timeoutSeconds is required and capped at",
  `${MAX_MCP_WAIT_SECONDS}; tasks usually take much longer than one call, so wait in bounded`,
  "slices. On timeout the call still succeeds with timedOut: true and the current states.",
  'mode "any" returns as soon as one task settles. A worker that is not running fails the wait',
  "for pending tasks quickly instead of timing out.",
].join(" ");

const LIST_DESCRIPTION = [
  "List ad-hoc tasks you delegated earlier, newest first, with status and a short result",
  "(outcome, prUrl, prState, error, verification), to recover task keys later in a long session.",
  "Filters combine: parentRunId (the DevIntern run that delegated them), idempotencyKeyPrefix,",
  "sinceMinutes. With none, it lists the tasks of the current DevIntern run when one is set",
  `(DEVINTERN_RUN_ID), else those created in the last ${DEFAULT_LIST_MINUTES / 60} hours.`,
  "Use get_task for one task's full brief and result.",
].join(" ");

/** `worker add` arguments for a delegate_task call (the body goes on stdin). */
function workerAddArgs(
  workspaceDir: string,
  input: {
    repo: string;
    title: string;
    idempotencyKey?: string;
    after?: string[];
    dependencyMode?: "merged" | "stacked";
  },
): string[] {
  const args = [
    "--workspace",
    workspaceConfigPath(workspaceDir),
    "--repo",
    input.repo,
    "--title",
    input.title,
    "--body-file",
    "-",
    "--json",
  ];
  if (input.idempotencyKey) args.push("--idempotency-key", input.idempotencyKey);
  for (const key of input.after ?? []) args.push("--after", key);
  if (input.dependencyMode) {
    args.push(input.dependencyMode === "stacked" ? "--stack" : "--wait-merge");
  }
  return args;
}

/**
 * The `errorCode`/`nextSteps` `worker add --json` printed with its failure
 * object, or undefined when its last stdout line is not one.
 */
function addFailureDetails(stdout: readonly string[]): ErrorDetails | undefined {
  try {
    const document = JSON.parse(stdout.at(-1) ?? "") as Partial<ErrorDetails> | null;
    if (
      typeof document?.errorCode === "string" &&
      Object.hasOwn(ERROR_CODES, document.errorCode) &&
      Array.isArray(document.nextSteps)
    ) {
      return { errorCode: document.errorCode, nextSteps: document.nextSteps };
    }
  } catch {
    // Not JSON: fall through to the generic code.
  }
  return undefined;
}

/** Validated harness/model/effort, or the validation error. */
function agentSelection(raw: {
  harness?: string;
  model?: string;
  effort?: string;
}): { ok: true; agent?: AgentSelection } | { ok: false; error: string } {
  const errors: string[] = [];
  const agent = parseAgentEdit(raw, (message) => errors.push(message));
  if (agent === false) return { ok: false, error: errors[0] ?? "invalid agent fields" };
  return { ok: true, ...(agent ? { agent } : {}) };
}

function registerDelegateTask(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "delegate_task",
    {
      title: "Delegate task",
      description: DELEGATE_DESCRIPTION,
      inputSchema: {
        repo: flagValue("repo").describe("[[repos]] name (see get_workspace_config)"),
        title: flagValue("title").describe("Short task title; also names the branch"),
        body: z
          .string()
          .describe(
            `Self-contained Markdown brief (at most ${MAX_INJECTED_BODY_CHARS} characters)`,
          ),
        idempotencyKey: flagValue("idempotencyKey")
          .optional()
          .describe("Stable key for retries of the same dispatch"),
        after: z
          .array(flagValue("after"))
          .max(20)
          .optional()
          .describe(
            "Task keys (any repo in the workspace) this task starts after; one in another " +
              "repo always waits for its PR to merge",
          ),
        dependencyMode: DependencyMode,
        harness: z.string().optional().describe("Pin the run to this agent harness"),
        model: z.string().optional().describe("Pin the run to this model"),
        effort: z.string().optional().describe("Reasoning effort: low, medium, or high"),
        thread_id: z
          .string()
          .optional()
          .describe(
            "T3 Code thread that delegated this task; pass T3CODE_THREAD_ID when it is set " +
              "in your shell. Wins over T3CODE_THREAD_ID.",
          ),
        notify_thread: z
          .boolean()
          .optional()
          .describe(
            "Set false to skip reporting the settled result back to the T3 Code thread " +
              "(same as `worker add --no-notify-thread`).",
          ),
        no_notify_thread: z
          .boolean()
          .optional()
          .describe("True opts out of reporting the result to the T3 Code thread."),
      },
      outputSchema: withToolError(
        z.looseObject({
          id: z.number(),
          taskKey: z.string(),
          repo: z.string(),
          status: z.string(),
          deduplicated: z.boolean(),
          harnessPausedUntil: z.string().optional(),
          dependsOn: z.array(z.string()).optional(),
          dependencyMode: z.string().optional(),
          dependencyState: z.string().optional(),
          dependencyReason: z.string().optional(),
          warnings: z.array(z.string()).optional(),
        }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      body,
      harness,
      model,
      effort,
      thread_id,
      notify_thread,
      no_notify_thread,
      ...input
    }) => {
      const refusal = directDelegationRefusal(ctx.workspaceDir);
      if (refusal) return codedError(ctx, refusal.code, refusal.message);
      const selection = agentSelection({ harness, model, effort });
      if (!selection.ok) return codedError(ctx, "invalid_arguments", selection.error);
      // Lazy: `worker add` pulls in the license check and harness registry.
      const { runWorkerAdd } = await import("../workspace/add-command");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const notifyThread = notify_thread === false || no_notify_thread === true ? false : undefined;
      const code = await runWorkerAdd(workerAddArgs(ctx.workspaceDir, input), {
        readStdin: () => body,
        log: (message) => stdout.push(message),
        error: (message) => stderr.push(message),
        env: ctx.env ?? process.env,
        ...(selection.agent ? { agent: selection.agent } : {}),
        threadId: thread_id,
        notifyThread,
      });
      if (code !== 0) {
        const message = stderr.join("\n").trim() || `devintern worker add exited ${code}`;
        const details = addFailureDetails(stdout);
        return details
          ? errorResult(message, details)
          : codedError(ctx, "unexpected_error", message);
      }
      const document = JSON.parse(stdout.at(-1) ?? "{}") as Record<string, unknown>;
      const warnings = stderr.filter((line) => line.startsWith("⚠️"));
      return jsonResult(warnings.length > 0 ? { ...document, warnings } : document);
    },
  );
}

/** Report progress every so often when the client sent a progress token. */
export function startWaitProgress(extra: ToolExtra, totalSeconds: number): () => void {
  const token = extra._meta?.progressToken;
  if (token === undefined) return () => {};
  const started = Date.now();
  const timer = setInterval(() => {
    const progress = Math.min(totalSeconds, Math.round((Date.now() - started) / 1_000));
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress, total: totalSeconds },
      })
      .catch(() => {});
  }, WAIT_PROGRESS_INTERVAL_MS);
  return () => clearInterval(timer);
}

function registerWaitForTasks(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "wait_for_tasks",
    {
      title: "Wait for tasks",
      description: WAIT_DESCRIPTION,
      inputSchema: {
        taskKeys: TaskKeys,
        mode: z
          .enum(["all", "any"])
          .default("all")
          .describe("all returns when every task has settled; any as soon as one has"),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .describe(`Seconds to wait; capped at ${MAX_MCP_WAIT_SECONDS}`),
      },
      outputSchema: withToolError(
        z.looseObject({
          tasks: z.array(z.looseObject({ taskKey: z.string(), status: z.string() })),
          timedOut: z.boolean(),
          timeoutSeconds: z.number(),
        }),
      ),
      annotations: READ_ONLY,
    },
    async ({ taskKeys, mode, timeoutSeconds }, extra) => {
      const effective = Math.min(timeoutSeconds, MAX_MCP_WAIT_SECONDS);
      const store = new InjectedTaskStore(workspaceDbPath(ctx.workspaceDir));
      const stopProgress = startWaitProgress(extra, effective);
      try {
        const outcome = await waitForTaskKeys(store, ctx.workspaceDir, [...new Set(taskKeys)], {
          mode,
          timeoutSeconds: effective,
          timeoutFlag: "timeoutSeconds",
          status: () => {},
          signal: extra.signal,
          ...(ctx.waitPollIntervalMs !== undefined
            ? { pollIntervalMs: ctx.waitPollIntervalMs }
            : {}),
        });
        if (outcome.kind === "unknown") {
          return codedError(
            ctx,
            "not_found",
            `${outcome.message}. List your tasks with list_my_tasks.`,
          );
        }
        return jsonResult({ ...outcome.document, timeoutSeconds: effective });
      } finally {
        stopProgress();
        store.close();
      }
    },
  );
}

/** The filter a list_my_tasks call asked for, with its defaults. */
function listFilter(
  input: { parentRunId?: number; idempotencyKeyPrefix?: string; sinceMinutes?: number },
  env: NodeJS.ProcessEnv,
): InjectedTaskFilter {
  const filter: InjectedTaskFilter = {
    ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
    ...(input.idempotencyKeyPrefix ? { idempotencyKeyPrefix: input.idempotencyKeyPrefix } : {}),
    ...(input.sinceMinutes !== undefined
      ? { createdSince: Date.now() - input.sinceMinutes * 60_000 }
      : {}),
  };
  if (Object.keys(filter).length > 0) return filter;
  const runId = parseRunId(env[RUN_ID_ENV]);
  return runId !== undefined
    ? { parentRunId: runId }
    : { createdSince: Date.now() - DEFAULT_LIST_MINUTES * 60_000 };
}

function registerListMyTasks(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "list_my_tasks",
    {
      title: "List my delegated tasks",
      description: LIST_DESCRIPTION,
      inputSchema: {
        parentRunId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Only tasks delegated by this DevIntern run id"),
        idempotencyKeyPrefix: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Only tasks whose idempotencyKey starts with this prefix"),
        sinceMinutes: z
          .number()
          .int()
          .positive()
          .max(60 * 24 * 90)
          .optional()
          .describe("Only tasks created in the last this many minutes (at most 90 days)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LISTED_TASKS)
          .default(20)
          .describe("Maximum tasks to return (default 20)"),
      },
      outputSchema: withToolError(
        z.looseObject({
          tasks: z.array(z.looseObject({ taskKey: z.string(), status: z.string() })),
        }),
      ),
      annotations: READ_ONLY,
    },
    ({ limit, ...input }) => {
      if (!existsSync(workspaceDbPath(ctx.workspaceDir))) return jsonResult({ tasks: [] });
      const store = new InjectedTaskStore(workspaceDbPath(ctx.workspaceDir), { readonly: true });
      try {
        const filter = listFilter(input, ctx.env ?? process.env);
        return jsonResult({ tasks: listDelegatedTasks(store, ctx.workspaceDir, filter, limit) });
      } finally {
        store.close();
      }
    },
  );
}

/** Register the delegation tools. */
export function registerDelegationTools(server: McpServer, ctx: McpContext): void {
  registerDelegateTask(server, ctx);
  registerWaitForTasks(server, ctx);
  registerListMyTasks(server, ctx);
}
