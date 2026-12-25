/**
 * `devintern worker task <update|show>` — adjust a pending ad-hoc task or read
 * its complete brief after delegation.
 *
 * `update` is the supported replacement for cancelling a pending task and
 * re-queueing it under a new key: the existing row keeps its key (and therefore
 * its branch identity), and the edit is audited in `injected_task_edits`.
 * `show` is the full-detail read (`--json` serves `GET /api/tasks/:key`).
 */

import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import type { AgentSelection } from "../agent/selection";
import { rawWorkspaceFlag, reportCommandFailure, stepContextFor } from "../cli/command-failure";
import type { CommandFailure, FailureSinks } from "../cli/command-failure";
import { dependencyErrorCode } from "../cli/error-codes";
import type { StepContext } from "../cli/error-codes";
import type { DependencyMode } from "../dependencies/gate";
import { InjectedTaskStore } from "../state/injected-tasks";
import { collectInjectedTaskDetails } from "./task-show";
import type { InjectedTaskDetails } from "./task-show";
import { formatTaskResultLines } from "./task-result";
import {
  InjectedTaskEditError,
  parseAgentEdit,
  updateFailureDetails,
  updateInjectedTask,
} from "./task-update";
import { loadWorkspaceConfig } from "./config";
import { injectedDependenciesUnsupported } from "./worker-mode";
import { mergeUnobservableRepos } from "./dependency-hosts";
import type { InjectedTaskEditOptions } from "./task-update";
import { workspaceDbPath } from "./paths";

export interface WorkerTaskCommandOptions {
  log?: (message: string) => void;
  error?: (message: string) => void;
  /** Reads stdin for `--body-file -` (tests). */
  readStdin?: () => string;
}

export function workerTaskUsage(): string {
  return [
    "Usage: devintern worker task update <taskKey> [options]",
    "       devintern worker task show <taskKey> [--json]",
    "",
    "update  Change a pending ad-hoc task (from `worker add`) in place.",
    "show    Print the full brief, edit history, dependencies, pinned agent,",
    "        recent runs, whether the task can be resumed, and the result",
    "        (outcome, PR, verification caveats) once it settled.",
    "",
    "Only pending ad-hoc tasks can be edited. A running task is cancelled with",
    "`devintern worker cancel <taskKey>`; tracker tasks, reviews, and automations",
    "are out of scope.",
    "",
    "update options:",
    "  --title <text>         New title",
    "  --body <text>          New description",
    "  --body-file <path>     Read the description from a file ('-' for stdin)",
    "  --after <taskKey>      Add a dependency (any repo in the workspace); repeatable",
    "  --remove-after <key>   Remove a dependency; repeatable",
    "  --clear-after          Remove every dependency",
    "  --stack                Stack on an unmerged same-repo dependency's branch",
    "  --wait-merge           Wait until every dependency's PR merged",
    "  --harness <name>       Pin the task (and later resumes) to this agent",
    "  --model <model>        Model for the pinned harness",
    "  --effort <effort>      Reasoning effort (low, medium, high)",
    "  --json                 Print {taskKey, outcome, message, ...} on stdout",
    "  --workspace <path>     Use this workspace.toml (default: ~/.devintern/)",
    "  -h, --help             Show this help",
    "",
    "Exit status: 0 when the edit was saved (or the task printed), 1 otherwise.",
  ].join("\n");
}

type ParsedTaskArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "update"; taskKey: string; fields: UpdateFields; json: boolean; workspacePath?: string }
  | { kind: "show"; taskKey: string; json: boolean; workspacePath?: string };

interface UpdateFields {
  title?: string;
  body?: string;
  bodyFile?: string;
  addAfter: string[];
  removeAfter: string[];
  clearAfter: boolean;
  dependencyMode?: DependencyMode;
  harness?: string;
  model?: string;
  effort?: string;
}

function parseFlagArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      after: { type: "string", multiple: true },
      "remove-after": { type: "string", multiple: true },
      "clear-after": { type: "boolean" },
      stack: { type: "boolean" },
      "wait-merge": { type: "boolean" },
      harness: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      json: { type: "boolean" },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

/** Parse `worker task update|show` arguments (kept pure for tests). */
export function parseWorkerTaskArgs(args: string[]): ParsedTaskArgs {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    return { kind: "help" };
  }
  if (subcommand !== "update" && subcommand !== "show") {
    return { kind: "error", message: `unknown task command: ${subcommand}` };
  }
  let parsed: ReturnType<typeof parseFlagArgs>;
  try {
    parsed = parseFlagArgs(rest);
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    return { kind: "error", message: `worker task ${subcommand} takes exactly one task key.` };
  }
  const taskKey = positionals[0].trim();
  return subcommand === "show"
    ? parseShowTaskArgs(values, taskKey)
    : parseUpdateTaskArgs(values, taskKey);
}

type FlagValues = ReturnType<typeof parseFlagArgs>["values"];

function parseShowTaskArgs(values: FlagValues, taskKey: string): ParsedTaskArgs {
  if (values.title !== undefined || values["body-file"] !== undefined) {
    return { kind: "error", message: "worker task show takes no edit options." };
  }
  return {
    kind: "show",
    taskKey,
    json: values.json ?? false,
    ...(values.workspace ? { workspacePath: values.workspace } : {}),
  };
}

function parseUpdateTaskArgs(values: FlagValues, taskKey: string): ParsedTaskArgs {
  if (values.stack && values["wait-merge"]) {
    return { kind: "error", message: "--stack and --wait-merge are mutually exclusive." };
  }
  if (values.body !== undefined && values["body-file"] !== undefined) {
    return { kind: "error", message: "--body and --body-file are mutually exclusive." };
  }
  return {
    kind: "update",
    taskKey,
    json: values.json ?? false,
    ...(values.workspace ? { workspacePath: values.workspace } : {}),
    fields: {
      ...(values.title !== undefined ? { title: values.title } : {}),
      ...(values.body !== undefined ? { body: values.body } : {}),
      ...(values["body-file"] !== undefined ? { bodyFile: values["body-file"] } : {}),
      addAfter: values.after ?? [],
      removeAfter: values["remove-after"] ?? [],
      clearAfter: values["clear-after"] ?? false,
      ...(values.stack ? { dependencyMode: "stacked" as const } : {}),
      ...(values["wait-merge"] ? { dependencyMode: "merged" as const } : {}),
      ...(values.harness !== undefined ? { harness: values.harness } : {}),
      ...(values.model !== undefined ? { model: values.model } : {}),
      ...(values.effort !== undefined ? { effort: values.effort } : {}),
    },
  };
}

function resolveBodyFile(path: string, options: WorkerTaskCommandOptions): string {
  return path === "-"
    ? (options.readStdin ?? (() => readFileSync(0, "utf8")))()
    : readFileSync(path, "utf8");
}

/** Workspace facts that refuse some dependencies (automations-only mode, unobservable merges). */
function dependencyPolicyFor(configPath: string): InjectedTaskEditOptions {
  try {
    const config = loadWorkspaceConfig(configPath);
    const unsupported = injectedDependenciesUnsupported(config);
    return {
      ...(unsupported !== undefined ? { dependenciesUnsupported: unsupported } : {}),
      mergeUnobservable: mergeUnobservableRepos(config),
    };
  } catch {
    // The row can still be edited; an unreadable config is reported elsewhere.
    return {};
  }
}

/** Run `worker task <subcommand>`. Returns the process exit code. */
export async function runWorkerTaskCommand(
  args: string[],
  options: WorkerTaskCommandOptions = {},
): Promise<number> {
  const log = options.log ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));
  const parsed = parseWorkerTaskArgs(args);
  if (parsed.kind === "help") {
    log(workerTaskUsage());
    return 0;
  }
  if (parsed.kind === "error") {
    return reportCommandFailure(
      {
        code: "invalid_arguments",
        message: parsed.message,
        hints: ["   Run `devintern worker task --help` for usage."],
        subject: { command: "worker task" },
      },
      { json: args.includes("--json"), log, error },
      stepContextFor(rawWorkspaceFlag(args)),
    );
  }
  const steps = stepContextFor(parsed.workspacePath);
  const sinks: FailureSinks = { json: parsed.json, log, error };
  if (!existsSync(steps.configPath)) {
    return reportCommandFailure(
      { code: "no_workspace", message: `No workspace.toml at ${steps.configPath}.` },
      sinks,
      steps,
    );
  }
  const fail = (failure: CommandFailure) => reportCommandFailure(failure, sinks, steps);
  const store = new InjectedTaskStore(workspaceDbPath(steps.workspaceDir));
  try {
    return parsed.kind === "show"
      ? await runTaskShow(store, parsed, { log, fail, steps })
      : runTaskUpdate(parsed, options, {
          store,
          log,
          error,
          fail,
          steps,
          dependencyPolicy: dependencyPolicyFor(steps.configPath),
        });
  } finally {
    store.close();
  }
}

async function runTaskShow(
  store: InjectedTaskStore,
  parsed: Extract<ParsedTaskArgs, { kind: "show" }>,
  io: {
    log: (message: string) => void;
    fail: (failure: CommandFailure) => number;
    steps: StepContext;
  },
): Promise<number> {
  try {
    const details = await collectInjectedTaskDetails(store, io.steps.workspaceDir, parsed.taskKey);
    if (!details) {
      return io.fail({
        code: "not_found",
        message: `No ad-hoc task "${parsed.taskKey}" in this workspace.`,
      });
    }
    io.log(parsed.json ? JSON.stringify(details) : formatTaskDetails(details));
    return 0;
  } catch (cause) {
    return io.fail({
      code: "unexpected_error",
      message: `Could not read ${parsed.taskKey}: ${(cause as Error).message}`,
    });
  }
}

function resolveUpdateBody(
  fields: UpdateFields,
  options: WorkerTaskCommandOptions,
): { ok: true; body?: string } | { ok: false; failure: CommandFailure } {
  if (fields.bodyFile === undefined) {
    return fields.body !== undefined ? { ok: true, body: fields.body } : { ok: true };
  }
  try {
    return { ok: true, body: resolveBodyFile(fields.bodyFile, options) };
  } catch (cause) {
    return {
      ok: false,
      failure: {
        code: "invalid_arguments",
        message: `Could not read --body-file ${fields.bodyFile}: ${(cause as Error).message}`,
        nextSteps: [],
      },
    };
  }
}

function readAgentSelection(
  fields: UpdateFields,
  fail: (failure: CommandFailure) => number,
): AgentSelection | undefined | number {
  const agentErrors: string[] = [];
  const agent = parseAgentEdit(
    {
      ...(fields.harness !== undefined ? { harness: fields.harness } : {}),
      ...(fields.model !== undefined ? { model: fields.model } : {}),
      ...(fields.effort !== undefined ? { effort: fields.effort } : {}),
    },
    (message) => agentErrors.push(message),
  );
  if (agent === false) {
    return fail({
      code: "invalid_arguments",
      message: agentErrors[0] ?? "invalid agent options",
      subject: { command: "worker task update" },
    });
  }
  return agent;
}

function reportPayload(report: ReturnType<typeof updateInjectedTask>, steps: StepContext) {
  return {
    taskKey: report.taskKey,
    outcome: report.outcome,
    message: report.message,
    ...(report.outcome !== "updated"
      ? updateFailureDetails(report.outcome, report.taskKey, steps)
      : {}),
    ...(report.warning ? { warning: report.warning } : {}),
    ...(report.task
      ? {
          editCount: report.task.editCount,
          editor: report.task.lastEditedBy,
          ...(report.task.dependsOn.length > 0
            ? {
                dependsOn: report.task.dependsOn,
                dependencyMode: report.task.dependencyMode,
                dependencyState: report.task.dependencyState,
                dependencyReason: report.task.dependencyReason,
              }
            : {}),
          ...(report.task.agent ? { agent: report.task.agent } : {}),
        }
      : {}),
  };
}

function runTaskUpdate(
  parsed: Extract<ParsedTaskArgs, { kind: "update" }>,
  options: WorkerTaskCommandOptions,
  context: {
    store: InjectedTaskStore;
    log: (message: string) => void;
    error: (message: string) => void;
    fail: (failure: CommandFailure) => number;
    steps: StepContext;
    dependencyPolicy: InjectedTaskEditOptions;
  },
): number {
  const { store, log, error, fail, dependencyPolicy } = context;
  const fields = parsed.fields;
  const body = resolveUpdateBody(fields, options);
  if (!body.ok) return fail(body.failure);
  const agent = readAgentSelection(fields, fail);
  if (typeof agent === "number") return agent;
  try {
    const report = updateInjectedTask(
      store,
      parsed.taskKey,
      {
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(body.body !== undefined ? { body: body.body } : {}),
        addAfter: fields.addAfter,
        removeAfter: fields.removeAfter,
        clearAfter: fields.clearAfter,
        ...(fields.dependencyMode ? { dependencyMode: fields.dependencyMode } : {}),
        ...(agent ? { agent } : {}),
      },
      {
        actor: "cli",
        ...dependencyPolicy,
      },
    );
    const payload = reportPayload(report, context.steps);
    if (report.warning) {
      (parsed.json ? error : log)(`⚠️  ${report.warning}`);
    }
    if (report.outcome === "updated") {
      log(parsed.json ? JSON.stringify(payload) : `✅ ${report.message}`);
      return 0;
    }
    if (parsed.json) log(JSON.stringify(payload));
    error(`❌ ${report.message}`);
    return 1;
  } catch (cause) {
    return fail(
      cause instanceof InjectedTaskEditError
        ? { code: dependencyErrorCode(cause.message), message: cause.message }
        : {
            code: "unexpected_error",
            message: `Could not update ${parsed.taskKey}: ${(cause as Error).message}`,
          },
    );
  }
}

function formatAgent(agent: AgentSelection | undefined): string {
  if (!agent) return "workspace default";
  return [agent.harness, agent.model, agent.effort].filter(Boolean).join(" / ");
}

/** The replies sent when the task was re-queued, oldest first. */
function formatMessages(messages: InjectedTaskDetails["messages"]): string[] {
  if (messages.length === 0) return [];
  return [
    "Messages:",
    ...messages.flatMap((reply) => [
      `  ${new Date(reply.createdAt).toISOString()} by ${reply.actor}`,
      ...(reply.stopReason ? [`    In reply to: ${reply.stopReason.replace(/\s+/g, " ")}`] : []),
      ...reply.message.split(/\r?\n/).map((line) => `    ${line}`),
    ]),
  ];
}

/** Human detail view; `--json` is the machine-readable contract. */
export function formatTaskDetails(details: InjectedTaskDetails): string {
  const lines: string[] = [
    `${details.taskKey}  ${details.status}  ${details.repo}${details.team ? ` (team ${details.team})` : ""}`,
    `Title: ${details.title}`,
    `Created: ${new Date(details.createdAt).toISOString()} by ${details.actor}`,
    `Agent: ${formatAgent(details.agent)}`,
    `Edits: ${details.editCount}`,
  ];
  if (details.parentRunId !== undefined) lines.push(`From run: #${details.parentRunId}`);
  if (details.message) lines.push(`Message: ${details.message}`);
  if (details.result) {
    lines.push("Result:", ...formatTaskResultLines(details.result));
  }
  if (details.cancelledBy) {
    lines.push(
      `Cancelled by ${details.cancelledBy} at ${
        details.finishedAt ? new Date(details.finishedAt).toISOString() : "unknown"
      }${details.cancelReason ? ` (reason: ${details.cancelReason})` : ""}`,
    );
  }
  if (details.dependsOn.length > 0) {
    lines.push(
      `Depends on (${details.dependencyMode ?? "merged"}): ` +
        details.dependsOn
          .map((dep) =>
            dep.crossRepo
              ? `${dep.crossRepo}:${dep.key} (${dep.state}, waits for merge)`
              : `${dep.key} (${dep.state})`,
          )
          .join(", "),
    );
  }
  if (details.edits.length > 0) {
    lines.push("Edit history:");
    for (const edit of details.edits) {
      lines.push(`  ${new Date(edit.editedAt).toISOString()} by ${edit.actor}`);
    }
  }
  lines.push(...formatMessages(details.messages));
  if (details.runs.length > 0) {
    lines.push("Runs:");
    for (const run of details.runs.slice(0, 10)) {
      lines.push(
        `  #${run.id} ${run.status}${run.branch ? ` ${run.branch}` : ""}` +
          `${run.prUrl ? ` ${run.prUrl}` : ""}${run.outcomeReason ? ` — ${run.outcomeReason}` : ""}`,
      );
    }
  }
  lines.push(
    `Resumable: ${details.resumable ? "yes" : "no"} (${details.resumableReason})`,
    "",
    "Brief:",
    details.body,
  );
  return lines.join("\n");
}
