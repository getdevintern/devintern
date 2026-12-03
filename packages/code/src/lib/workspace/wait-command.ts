/**
 * `devintern worker wait <taskKey>... [--any|--all] [--timeout <s>] [--json]` —
 * wait on ad-hoc tasks that are already queued, typically ones a coding agent
 * delegated with `worker add` and now wants the outcome of.
 *
 * It uses the same wait as `worker add --wait` (`task-wait.ts`), including
 * worker liveness, restart grace, and the sandbox PID-namespace handling.
 *
 * Exit status: 0 when every awaited task succeeded (with `--any`, the first
 * one to settle), 1 when one failed (or the worker went away), 3 when one was
 * cancelled, 4 on timeout, and 2 for invalid usage or unknown task keys. With
 * several outcomes under `--all`, a failure wins over a timeout, which wins
 * over a cancellation.
 */

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceDbPath } from "./paths";
import {
  DEFAULT_TASK_FAILURE_ERROR,
  formatTaskResultLines,
  readDelegatedTaskResult,
  taskResultOptions,
} from "./task-result";
import type { DelegatedTaskResult } from "./task-result";
import { WAIT_CANCELLED_EXIT_CODE, WAIT_TIMEOUT_EXIT_CODE, waitForTasks } from "./task-wait";
import type { TaskWaitEnd } from "./task-wait";

/** Exit code for invalid arguments and unknown task keys. */
export const WAIT_USAGE_EXIT_CODE = 2;

export interface WorkerWaitOptions {
  log?: (message: string) => void;
  error?: (message: string) => void;
  /** Override the restart grace (tests). */
  restartGraceMs?: number;
  /** Override how often rows are re-read (tests). */
  waitPollIntervalMs?: number;
}

interface WaitArgs {
  taskKeys: string[];
  mode: "all" | "any";
  timeoutSeconds?: number;
  json: boolean;
  workspacePath?: string;
}

type ParsedWaitArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "wait"; options: WaitArgs };

export function workerWaitUsage(): string {
  return [
    "Usage: devintern worker wait <taskKey>... [--any|--all] [--timeout <s>] [--json]",
    "",
    "Wait until ad-hoc tasks (from `worker add`) settle and report their results.",
    "",
    "Options:",
    "  --all                  Wait for every task (default)",
    "  --any                  Return as soon as one task settles",
    "  --timeout <seconds>    Give up after this long (default 21600; 0 waits without a limit)",
    "  --json                 Print one {tasks, timedOut} object on stdout; progress goes to stderr",
    "  --workspace <path>     Use this workspace.toml (default: ~/.devintern/)",
    "  -h, --help             Show this help",
    "",
    "Exit status: 0 every awaited task succeeded (--any: the first to settle),",
    "1 failed, 3 cancelled, 4 timed out, 2 invalid usage or unknown task keys.",
  ].join("\n");
}

/** Parse `worker wait` arguments (pure, for tests). */
export function parseWorkerWaitArgs(args: string[]): ParsedWaitArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        any: { type: "boolean" },
        all: { type: "boolean" },
        timeout: { type: "string" },
        json: { type: "boolean" },
        workspace: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (values.any && values.all) {
    return { kind: "error", message: "--any and --all are mutually exclusive." };
  }
  const taskKeys = [...new Set(positionals.map((key) => key.trim()).filter(Boolean))];
  if (taskKeys.length === 0) {
    return { kind: "error", message: "worker wait needs at least one task key." };
  }
  let timeoutSeconds: number | undefined;
  if (values.timeout !== undefined) {
    timeoutSeconds = Number(values.timeout);
    if (!/^\d+$/.test(values.timeout.trim()) || !Number.isSafeInteger(timeoutSeconds)) {
      return {
        kind: "error",
        message: "--timeout must be a whole number of seconds (0 = no limit).",
      };
    }
  }
  return {
    kind: "wait",
    options: {
      taskKeys,
      mode: values.any ? "any" : "all",
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      json: values.json ?? false,
      ...(values.workspace ? { workspacePath: values.workspace } : {}),
    },
  };
}

/** One task in the `--json` output. */
interface WaitedTask {
  taskKey: string;
  status: string;
  result?: DelegatedTaskResult;
  error?: string;
}

/** What the command decided for one task. */
interface TaskReport {
  entry: WaitedTask;
  exitCode: number;
  timedOut: boolean;
  /** Human lines: the status line, then the result block or the failure detail. */
  lines: string[];
}

function settledReport(
  task: Pick<InjectedTask, "taskKey" | "repo" | "status" | "message"> & Partial<InjectedTask>,
  workspaceDir: string,
): TaskReport {
  const result = readDelegatedTaskResult(
    workspaceDbPath(workspaceDir),
    task,
    taskResultOptions(workspaceDir, task.repo),
  );
  const block = formatTaskResultLines(result);
  if (task.status === "cancelled") {
    return {
      entry: { taskKey: task.taskKey, status: task.status, result },
      exitCode: WAIT_CANCELLED_EXIT_CODE,
      timedOut: false,
      lines: [`⛔ ${task.taskKey} was cancelled.`, ...block],
    };
  }
  if (task.status === "failed") {
    const error = task.message ?? DEFAULT_TASK_FAILURE_ERROR;
    return {
      entry: { taskKey: task.taskKey, status: task.status, result, error },
      exitCode: 1,
      timedOut: false,
      lines: [`❌ ${task.taskKey} failed: ${error}`, ...block],
    };
  }
  return {
    entry: { taskKey: task.taskKey, status: task.status, result },
    exitCode: 0,
    timedOut: false,
    lines: [`✅ ${task.taskKey} finished.`, ...block],
  };
}

function endReport(task: InjectedTask, end: TaskWaitEnd, workspaceDir: string): TaskReport {
  if (end.kind === "settled" || end.kind === "pruned") {
    return settledReport({ ...end.task, taskKey: task.taskKey }, workspaceDir);
  }
  if (end.kind === "timeout") {
    return {
      entry: { taskKey: task.taskKey, status: end.status, error: end.error },
      exitCode: WAIT_TIMEOUT_EXIT_CODE,
      timedOut: true,
      lines: end.lines,
    };
  }
  return {
    entry: { taskKey: task.taskKey, status: "failed", error: end.error },
    exitCode: 1,
    timedOut: false,
    lines: end.lines,
  };
}

/** `--all`: a failure wins over a timeout, which wins over a cancellation. */
function combinedExitCode(reports: readonly TaskReport[]): number {
  const codes = new Set(reports.map((report) => report.exitCode));
  for (const code of [1, WAIT_TIMEOUT_EXIT_CODE, WAIT_CANCELLED_EXIT_CODE]) {
    if (codes.has(code)) return code;
  }
  return 0;
}

/** Look every key up; report the unknown ones together before waiting. */
function resolveTasks(
  store: InjectedTaskStore,
  keys: readonly string[],
): { tasks: InjectedTask[]; unknown: string[] } {
  const tasks: InjectedTask[] = [];
  const unknown: string[] = [];
  for (const key of keys) {
    const task = store.getByTaskKey(key);
    if (task) tasks.push(task);
    else unknown.push(key);
  }
  return { tasks, unknown };
}

/** Run `worker wait`. Returns the process exit code. */
export async function runWorkerWait(
  args: string[],
  options: WorkerWaitOptions = {},
): Promise<number> {
  const log = options.log ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));
  const parsed = parseWorkerWaitArgs(args);
  if (parsed.kind === "help") {
    log(workerWaitUsage());
    return 0;
  }
  if (parsed.kind === "error") {
    error(`❌ ${parsed.message}`);
    error("   Run `devintern worker wait --help` for usage.");
    return WAIT_USAGE_EXIT_CODE;
  }
  const wait = parsed.options;
  const status = wait.json ? error : log;
  const workspaceDir = wait.workspacePath
    ? dirname(resolve(wait.workspacePath))
    : resolveWorkspaceDir();
  const configPath = wait.workspacePath
    ? resolve(wait.workspacePath)
    : workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) {
    error(`❌ No workspace.toml at ${configPath}.`);
    return 1;
  }
  const store = new InjectedTaskStore(workspaceDbPath(workspaceDir));
  try {
    const { tasks, unknown } = resolveTasks(store, wait.taskKeys);
    if (unknown.length > 0) {
      const message = `Unknown ad-hoc task key${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`;
      error(`❌ ${message}.`);
      error("   List queued tasks with `devintern worker queue`.");
      if (wait.json) log(JSON.stringify({ tasks: [], timedOut: false, unknown, error: message }));
      return WAIT_USAGE_EXIT_CODE;
    }
    status(
      `⏳ Waiting for ${tasks.length === 1 ? tasks[0].taskKey : `${tasks.length} tasks`}` +
        `${wait.mode === "any" && tasks.length > 1 ? " (any)" : ""} (Ctrl-C to detach)...`,
    );
    const ends = await waitForTasks(
      tasks.map((task) => ({ id: task.id, taskKey: task.taskKey, repo: task.repo })),
      {
        store,
        selectedDir: workspaceDir,
        status,
        timeoutSeconds: wait.timeoutSeconds,
        timeoutFlag: "--timeout",
        mode: wait.mode,
        restartGraceMs: options.restartGraceMs,
        pollIntervalMs: options.waitPollIntervalMs,
      },
    );
    return report(tasks, ends, { wait, workspaceDir, store, log, error });
  } finally {
    store.close();
  }
}

/** Print the outcome of the wait and return its exit code. */
function report(
  tasks: readonly InjectedTask[],
  ends: Map<number, TaskWaitEnd>,
  ctx: {
    wait: WaitArgs;
    workspaceDir: string;
    store: InjectedTaskStore;
    log: (message: string) => void;
    error: (message: string) => void;
  },
): number {
  const reports: TaskReport[] = [];
  const entries: WaitedTask[] = [];
  for (const task of tasks) {
    const end = ends.get(task.id);
    if (end) {
      const taskReport = endReport(task, end, ctx.workspaceDir);
      reports.push(taskReport);
      entries.push(taskReport.entry);
    } else {
      // `--any`: a task still in flight is listed with its current status.
      const current = ctx.store.getById(task.id) ?? task;
      entries.push({ taskKey: task.taskKey, status: current.status });
    }
  }
  const exitCode =
    ctx.wait.mode === "any" ? (reports[0]?.exitCode ?? 1) : combinedExitCode(reports);
  const timedOut = reports.some((taskReport) => taskReport.timedOut);
  if (ctx.wait.json) {
    ctx.log(JSON.stringify({ tasks: entries, timedOut }));
  } else {
    for (const taskReport of reports) {
      const sink = taskReport.exitCode === 0 ? ctx.log : ctx.error;
      for (const line of taskReport.lines) sink(line);
    }
  }
  if (ctx.wait.json) {
    for (const taskReport of reports) {
      if (taskReport.timedOut || taskReport.entry.status === "failed") {
        for (const line of taskReport.lines) ctx.error(line);
      }
    }
  }
  return exitCode;
}
